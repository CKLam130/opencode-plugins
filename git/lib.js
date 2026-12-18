"use strict";

// Pure helpers for the Git panel. No host services in here so the parsers can
// be tested with plain Node against real `git` output.

function toNum(v) {
  var n = parseInt(v, 10);
  return isFinite(n) && n > 0 ? n : 0;
}

// git status --porcelain=v1 -z --branch --untracked-files=all
function parseStatus(out) {
  var res = {
    branch: "",
    upstream: "",
    ahead: 0,
    behind: 0,
    gone: false,
    detached: false,
    initial: false,
    files: [],
  };
  var parts = String(out || "").split("\u0000");
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (!part) continue;
    if (part.indexOf("## ") === 0) {
      parseBranchHeader(part.slice(3), res);
      continue;
    }
    if (part.indexOf("# ") === 0) continue;
    if (part.length < 4) continue;
    var x = part.charAt(0);
    var y = part.charAt(1);
    var path = part.slice(3);
    var origPath = "";
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      origPath = parts[i + 1] || "";
      if (origPath) i++;
    }
    res.files.push({ x: x, y: y, path: path, origPath: origPath });
  }
  return res;
}

function parseBranchHeader(header, res) {
  var s = String(header || "").trim();
  var initialOn = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(s);
  if (initialOn) {
    res.initial = true;
    res.branch = initialOn[1].trim();
    return;
  }
  if (s === "HEAD (no branch)") {
    res.detached = true;
    res.branch = "";
    return;
  }
  var bracket = /\s*\[([^\]]*)\]\s*$/.exec(s);
  if (bracket) {
    var inner = bracket[1];
    var ahead = /ahead (\d+)/.exec(inner);
    var behind = /behind (\d+)/.exec(inner);
    res.ahead = ahead ? toNum(ahead[1]) : 0;
    res.behind = behind ? toNum(behind[1]) : 0;
    res.gone = /gone/.test(inner);
    s = s.slice(0, bracket.index);
  }
  var dots = s.indexOf("...");
  if (dots >= 0) {
    res.branch = s.slice(0, dots);
    res.upstream = s.slice(dots + 3);
  } else {
    res.branch = s;
  }
}

// git diff --relative --numstat -z HEAD
function parseNumstat(out) {
  var map = {};
  var parts = String(out || "").split("\u0000");
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (!part) continue;
    var firstTab = part.indexOf("\t");
    if (firstTab < 0) continue;
    var secondTab = part.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    var added = part.slice(0, firstTab);
    var removed = part.slice(firstTab + 1, secondTab);
    var path = part.slice(secondTab + 1);
    if (path === "") {
      // rename or copy: <added>\t<removed>\t\0<old>\0<new>\0
      var oldPath = parts[i + 1] || "";
      var newPath = parts[i + 2] || "";
      i += 2;
      var entry = { added: toNum(added), removed: toNum(removed), binary: added === "-" || removed === "-" };
      if (newPath) map[newPath] = entry;
      if (oldPath) map[oldPath] = entry;
      continue;
    }
    map[path] = { added: toNum(added), removed: toNum(removed), binary: added === "-" || removed === "-" };
  }
  return map;
}

// git log --topo-order --decorate=short
//   --format=%x00%H%x09%h%x09%D%x09%an%x09%ar%x09%p%x09%s
// Every record starts with NUL and ends with a newline; the last field (the
// subject) is never split, so any character inside it is safe. A malformed
// record is padded, never dropped.
function parseLog(out) {
  var raw = "\n" + String(out || "");
  var records = raw.split("\n\u0000");
  var commits = [];
  var SEP = "\t";
  for (var i = 0; i < records.length; i++) {
    var rec = records[i];
    if (!rec || !rec.trim()) continue;
    // The record may carry trailing newlines from the format; trim only the end.
    rec = rec.replace(/\n+$/, "");
    var fields = rec.split(SEP);
    while (fields.length < 7) fields.push("");
    var parents = fields[5].trim() ? fields[5].trim().split(/\s+/) : [];
    var subject = fields.slice(6).join(SEP);
    commits.push({
      sha: fields[0].trim(),
      short: fields[1].trim() || fields[0].trim().slice(0, 7),
      refs: parseRefs(fields[2].trim()),
      author: fields[3].trim(),
      when: fields[4].trim(),
      parents: parents,
      subject: subject,
      isMerge: parents.length > 1,
      isFixup: /^(fixup|squash)! /.test(subject),
    });
  }
  return commits;
}

// A compact SVG-free lane layout computed from parents: lane index per commit
// and the lane positions ("|", "/", "\\") between consecutive rows.
function layoutLanes(commits, maxLanes) {
  var limit = maxLanes || 5;
  var lanes = []; // lane -> sha still waiting
  var rows = [];
  var maxWidth = 1;
  for (var i = 0; i < commits.length; i++) {
    var c = commits[i];
    var sha = c.sha;
    var lane = lanes.indexOf(sha);
    if (lane < 0) {
      if (lanes.length < limit) { lane = lanes.length; lanes.push(null); }
      else lane = limit - 1;
    }
    lanes[lane] = null;
    var parents = c.parents || [];
    for (var p = 0; p < parents.length; p++) {
      var ps = parents[p];
      if (lanes.indexOf(ps) >= 0) continue;
      var target = p === 0 ? lane : lanes.indexOf(null);
      if (target < 0) {
        if (lanes.length < limit) { target = lanes.length; lanes.push(ps); }
        else target = -1;
      }
      if (target >= 0) lanes[target] = ps;
    }
    var width = lanes.length;
    while (width > 1 && lanes[width - 1] === null) width--;
    if (lane + 1 > width) width = lane + 1;
    if (width > maxWidth) maxWidth = width;
    rows.push({ lane: lane, width: width, occupied: lanes.slice(0, width).map(function (x) { return x !== null; }), parents: parents.length });
  }
  for (var r = 0; r < rows.length; r++) rows[r].cols = maxWidth;
  return { rows: rows, cols: maxWidth };
}

function parseRefs(decoration) {
  if (!decoration) return [];
  var out = [];
  var items = String(decoration).split(", ");
  for (var i = 0; i < items.length; i++) {
    var s = items[i].trim();
    if (!s) continue;
    if (s.indexOf("HEAD -> ") === 0) out.push({ name: s.slice(8), kind: "head" });
    else if (s === "HEAD") out.push({ name: "HEAD", kind: "head" });
    else if (s.indexOf("tag: ") === 0) out.push({ name: s.slice(5), kind: "tag" });
    else if (s.indexOf("/") >= 0) out.push({ name: s, kind: "remote" });
    else out.push({ name: s, kind: "branch" });
  }
  return out;
}

// git branch --format=%(refname:short)|%(HEAD)|%(upstream:short)
function parseBranches(out) {
  var out2 = [];
  var lines = String(out || "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (!line) continue;
    var f = line.split("|");
    if (!f[0]) continue;
    out2.push({ name: f[0], current: f[1] === "*", upstream: f[2] || "" });
  }
  return out2;
}

function firstLine(text) {
  var lines = String(text || "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].trim()) return lines[i].trim();
  }
  return "";
}

function gitError(res) {
  if (!res) return "git failed";
  if (res.error) return String(res.error);
  var text = String(res.stderr || "").trim() || String(res.stdout || "").trim();
  if (!text) return res.timedOut ? "git timed out" : "git exited with code " + res.code;
  var lines = text.split("\n");
  var picked = [];
  for (var i = 0; i < lines.length && picked.length < 4; i++) {
    var l = lines[i].trim();
    if (!l) continue;
    if (/^hint:/i.test(l)) continue;
    picked.push(l);
  }
  var joined = picked.join(" ");
  return joined.length > 500 ? joined.slice(0, 500) + "…" : joined;
}

function splitPath(path) {
  var p = String(path || "");
  var i = p.lastIndexOf("/");
  if (i < 0) return { dir: "", base: p };
  return { dir: p.slice(0, i), base: p.slice(i + 1) };
}

function countLines(text) {
  var s = String(text || "");
  if (!s) return 0;
  var n = s.split("\n").length;
  if (s.charAt(s.length - 1) === "\n") n--;
  return n > 0 ? n : 1;
}

function statusOf(entry) {
  if (entry.x === "?" || entry.y === "?") return "untracked";
  if (entry.x === "U" || entry.y === "U" || entry.x === "!" || entry.y === "!" ||
      (entry.x === "A" && entry.y === "A") || (entry.x === "D" && entry.y === "D")) return "conflicted";
  if (entry.x === "A") return "added";
  if (entry.x === "D" || entry.y === "D") return "deleted";
  if (entry.x === "R" || entry.y === "R") return "renamed";
  if (entry.x === "C" || entry.y === "C") return "copied";
  return "modified";
}

function truncateText(text, max) {
  var s = String(text || "");
  if (s.length <= max) return s;
  var cut = s.slice(0, max);
  var nl = cut.lastIndexOf("\n");
  if (nl > max * 0.6) cut = cut.slice(0, nl);
  return cut + "\n… (truncated)";
}

function buildCommitPrompt(diff, recentSubjects) {
  var style = (recentSubjects || []).filter(Boolean).slice(0, 8);
  var lines = [];
  lines.push("Write a git commit message for the changes below.");
  lines.push("");
  lines.push("Rules:");
  lines.push("- First line: a concise imperative summary, 72 characters or fewer.");
  lines.push("- Follow the style of the recent commit subjects when they are consistent (for example Conventional Commits such as feat(scope): summary).");
  lines.push("- Add a short body separated by a blank line only when it helps explain what changed and why.");
  lines.push("- Output only the commit message: no code fences, no quotes, no commentary.");
  if (style.length) {
    lines.push("");
    lines.push("Recent commit subjects:");
    for (var i = 0; i < style.length; i++) lines.push("- " + style[i]);
  }
  lines.push("");
  lines.push("Changes:");
  lines.push(truncateText(diff, 14000));
  return lines.join("\n");
}

function cleanCommitMessage(text) {
  var s = String(text || "").trim();
  if (s.indexOf("```") === 0) {
    s = s.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, "").replace(/\n?```\s*$/, "").trim();
  }
  s = s.replace(/^["'`]+|["'`]+$/g, "").trim();
  var lines = s.split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n").slice(0, 4000);
}

module.exports = {
  parseStatus: parseStatus,
  parseNumstat: parseNumstat,
  parseLog: parseLog,
  parseRefs: parseRefs,
  parseBranches: parseBranches,
  layoutLanes: layoutLanes,
  firstLine: firstLine,
  gitError: gitError,
  splitPath: splitPath,
  countLines: countLines,
  statusOf: statusOf,
  truncateText: truncateText,
  buildCommitPrompt: buildCommitPrompt,
  cleanCommitMessage: cleanCommitMessage,
  toNum: toNum,
};
