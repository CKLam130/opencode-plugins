// Git panel for OpenCode Desktop (Rune GUI plugin, contract 1.22).
// Source control in the session side panel: branch and ahead/behind status,
// changes with staging and diffs, commit with generated messages, push, and a
// commit history with a lane graph. Reads are read-only; only user-initiated
// actions mutate the repository.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const lib = require("./lib.js");

const PANEL_ID = "git";
const MAX_HISTORY = 120;
const LANE_CAP = 5;

const STATUS_META = {
  modified: { letter: "M", variant: "warning" },
  added: { letter: "A", variant: "success" },
  deleted: { letter: "D", variant: "danger" },
  renamed: { letter: "R", variant: "neutral" },
  copied: { letter: "C", variant: "neutral" },
  untracked: { letter: "U", variant: "neutral" },
  conflicted: { letter: "!", variant: "danger" },
};

const LANE_COLORS = ["accent", "status-success", "status-warning", "status-info", "text-weak"];

module.exports = plugin.defineWindow((ctx) => {
  const Process = ctx.GetService("Process");
  const Server = ctx.GetService("Server");
  const Layout = ctx.GetService("Layout");
  const Dialog = ctx.GetService("Dialog");
  const Toast = ctx.GetService("Toast");
  const Composer = ctx.GetService("Composer");
  const Diff = ctx.GetService("Diff");
  const Store = ctx.GetService("Store");

  const changed = ctx.CreateSignal();
  const messageEditor = ctx.CreateEditor("");
  const prefs = Store.Value("prefs", { tab: "changes", diffMode: "unified" });

  let tab = prefs.Get().tab === "history" ? "history" : "changes";
  let diffMode = prefs.Get().diffMode === "split" ? "split" : "unified";

  let current = null; // { sessionId, directory, width, height }
  let lastSession = "";
  let lastDirectory = "";
  let busy = "";
  let activity = "";
  let progressTick = 0;
  let generating = 0;
  let genError = "";
  let error = "";
  let repo = { ok: false, branch: "", upstream: "", ahead: 0, behind: 0, gone: false, detached: false, initial: false, error: "" };
  let files = [];
  let branches = [];
  let commits = [];
  let logError = "";
  let diff = null; // { key, kind, section, path, sha, title, doc, loading, error }
  let refreshSeq = 0;
  let refreshInFlight = false;
  let lastFetchAt = 0;
  let fileDebounce = 0;

  messageEditor.Changed.Connect(() => changed.Fire());

  ctx.Disposing.Connect(() => {
    closeDiff();
  });

  // --------------------------------------------------------------- git runner

  async function git(directory, args, timeout) {
    try {
      const res = await Process.RunAsync({
        program: "git",
        args: ["-c", "core.quotepath=false", "-c", "log.showSignature=false", "-C", directory].concat(args),
        cwd: directory,
        timeout: timeout || 20,
        env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      });
      return res || { ok: false, code: -1, stdout: "", stderr: "", error: "git produced no result" };
    } catch (e) {
      return { ok: false, code: -1, stdout: "", stderr: "", error: String((e && e.message) || e) };
    }
  }

  async function runGitOrThrow(directory, args, timeout) {
    const res = await git(directory, args, timeout);
    if (!res.ok) throw new Error(lib.gitError(res));
    return res;
  }

  function logArgs() {
    return [
      "log", "--max-count=" + (MAX_HISTORY + 1), "--topo-order", "--decorate=short",
      "--format=%x00%H%x09%h%x09%D%x09%an%x09%ar%x09%p%x09%s",
    ];
  }

  // ------------------------------------------------------------------ loading

  async function refresh(opts) {
    const o = opts || {};
    const cur = current;
    if (!cur || !cur.directory || busy) return;
    if (refreshInFlight && !o.force) return;
    refreshInFlight = true;
    const seq = ++refreshSeq;
    try {
      const dir = cur.directory;
      const wantBranches = o.full || branches.length === 0;
      const results = await Promise.all([
        git(dir, ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"]),
        wantBranches ? git(dir, ["branch", "--format=%(refname:short)|%(HEAD)|%(upstream:short)"]) : Promise.resolve(null),
        git(dir, logArgs()),
      ]);
      if (seq !== refreshSeq) return;
      const st = results[0];
      const br = results[1];
      const lg = results[2];

      if (!st.ok) {
        repo = { ok: false, branch: "", upstream: "", ahead: 0, behind: 0, gone: false, detached: false, initial: false, error: lib.gitError(st) || "Not a git repository" };
        files = [];
        branches = [];
        commits = [];
        logError = "";
        closeDiff();
        changed.Fire();
        return;
      }

      const parsed = lib.parseStatus(st.stdout);
      const entries = parsed.files;

      let stats = {};
      if (entries.length) {
        const ns = await git(dir, ["diff", "--relative", "--numstat", "-z", "HEAD"]);
        if (ns.ok) stats = lib.parseNumstat(ns.stdout);
      }
      if (seq !== refreshSeq) return;

      let untrackedChecks = 0;
      const nextFiles = [];
      for (let i = 0; i < entries.length; i++) {
        const f = entries[i];
        const untracked = f.x === "?" || f.y === "?";
        const staged = !untracked && f.x !== " " && f.x !== "?";
        const unstaged = untracked || (f.y !== " " && f.y !== "?");
        const s = stats[f.path] || (f.origPath ? stats[f.origPath] : null) || { added: 0, removed: 0 };
        let added = s.added;
        const removed = s.removed;
        if (untracked && untrackedChecks < 40 && seq === refreshSeq) {
          untrackedChecks++;
          // Count lines of an untracked file with `git diff --no-index`.
          const ns = await git(dir, ["diff", "--no-index", "--numstat", "--", "/dev/null", f.path]);
          const line = String(ns.stdout || "").split("\n")[0] || "";
          const parts = line.split("\t");
          if (parts.length >= 3 && parts[0] !== "-") added = lib.toNum(parts[0]);
        }
        nextFiles.push({
          x: f.x, y: f.y, path: f.path, origPath: f.origPath,
          untracked: untracked, staged: staged, unstaged: unstaged,
          status: lib.statusOf(f), added: added, removed: removed,
        });
      }
      if (seq !== refreshSeq) return;
      files = nextFiles;

      if (br && br.ok) branches = lib.parseBranches(br.stdout);
      if (lg && lg.ok) {
        const all = lib.parseLog(lg.stdout);
        commits = all.slice(0, MAX_HISTORY);
        logError = "";
      } else if (lg) {
        commits = [];
        logError = lib.gitError(lg) || "Unable to read history";
      }
      repo = {
        ok: true,
        branch: parsed.branch,
        upstream: parsed.upstream,
        ahead: parsed.ahead,
        behind: parsed.behind,
        gone: parsed.gone,
        detached: parsed.detached,
        initial: parsed.initial,
        error: "",
      };

      // Drop a selected file diff when the file left that section.
      if (diff && diff.kind === "file") {
        const stillThere = files.some((f) => f.path === diff.path && (diff.section === "staged" ? f.staged : f.unstaged));
        if (!stillThere) closeFileDiff();
      }

      changed.Fire();
    } catch (e) {
      // Never let a surprise keep polling or manual refresh blocked.
    } finally {
      refreshInFlight = false;
    }
  }

  // Silent fetch of the upstream remote (read-only on the working tree).
  async function fetchRemote(quiet) {
    if (!current || busy) return;
    const dir = current.directory;
    lastFetchAt = Date.now();
    const res = await git(dir, ["fetch", "--quiet"], 45);
    if (!current) return;
    if (!res.ok) {
      if (!quiet) {
        const msg = lib.gitError(res);
        error = "Fetch failed: " + msg;
        Toast.Error("Fetch failed", msg);
        changed.Fire();
      }
      return;
    }
    const parsed = lib.parseStatus((await git(dir, ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"])).stdout || "");
    repo.ahead = parsed.ahead;
    repo.behind = parsed.behind;
    repo.upstream = parsed.upstream || repo.upstream;
    repo.gone = parsed.gone;
    await refresh({ force: true });
  }

  // ------------------------------------------------------------------- diffs

  function releaseDiff() {
    if (diff && diff.doc) {
      try { diff.doc.Close(); } catch (e) { /* already released */ }
    }
  }

  function closeFileDiff() {
    if (diff && diff.kind === "file") {
      releaseDiff();
      diff = null;
    }
  }

  function closeCommitDiff() {
    if (diff && diff.kind === "commit") {
      releaseDiff();
      diff = null;
      changed.Fire();
    }
  }

  function closeDiff() {
    releaseDiff();
    diff = null;
  }

  function setDiff(next) {
    if (diff && diff.doc && diff.doc !== next.doc) {
      try { diff.doc.Close(); } catch (e) { /* already released */ }
    }
    diff = next;
    changed.Fire();
  }

  async function selectFile(f, section) {
    if (busy) return;
    const key = "file:" + section + ":" + f.path;
    const cur = current;
    setDiff({ key: key, kind: "file", section: section, path: f.path, title: f.path, doc: null, loading: true, error: "" });
    if (!cur) return;
    const dir = cur.directory;
    let doc = null;
    let err = "";
    if (section === "work" && f.untracked) {
      const res = await git(dir, ["diff", "--no-index", "--no-color", "--", "/dev/null", f.path], 20);
      const patch = res.stdout || "";
      if (!patch.trim()) err = res.error || lib.gitError(res) || "This file can't be previewed (binary or empty).";
      else {
        try { doc = Diff.FromPatch(patch); } catch (e) { err = "Unable to parse the diff: " + String((e && e.message) || e); }
      }
    } else {
      const args = section === "staged"
        ? ["diff", "--cached", "--relative", "--no-color", "--", f.path]
        : ["diff", "--relative", "--no-color", "--", f.path];
      const res = await git(dir, args, 20);
      if (!res.ok) err = lib.gitError(res);
      else if (!res.stdout.trim()) err = "No textual diff to show (binary file, rename only, or no content change).";
      else {
        try { doc = Diff.FromPatch(res.stdout); } catch (e) { err = "Unable to parse the diff: " + String((e && e.message) || e); }
      }
    }
    if (!diff || diff.key !== key) {
      if (doc) { try { doc.Close(); } catch (e) { /* ignore */ } }
      return;
    }
    setDiff({ key: key, kind: "file", section: section, path: f.path, title: f.path, doc: doc, loading: false, error: err });
  }

  async function selectCommit(c) {
    if (!current) return;
    const key = "commit:" + c.sha;
    if (diff && diff.key === key) {
      closeCommitDiff();
      return;
    }
    const dir = current.directory;
    setDiff({ key: key, kind: "commit", sha: c.sha, doc: null, loading: true, error: "" });
    const res = await git(dir, ["show", "--format=", "--patch", "--first-parent", "--no-color", "--relative", c.sha], 40);
    let doc = null;
    let err = "";
    if (!res.ok) err = lib.gitError(res);
    else if (!res.stdout.trim()) err = "No diff to show for this commit (for example an empty commit or a merge without a first-parent diff).";
    else {
      try { doc = Diff.FromPatch(lib.truncateText(res.stdout, 1500000)); } catch (e) { err = "Unable to parse the diff: " + String((e && e.message) || e); }
    }
    if (!diff || diff.key !== key) {
      if (doc) { try { doc.Close(); } catch (e) { /* ignore */ } }
      return;
    }
    setDiff({ key: key, kind: "commit", sha: c.sha, doc: doc, loading: false, error: err });
  }

  // ----------------------------------------------------------------- actions

  async function withAction(label, text, fn) {
    if (busy) return;
    busy = label;
    activity = text || "";
    progressTick++;
    error = "";
    changed.Fire();
    try {
      await fn();
    } catch (e) {
      error = String((e && e.message) || e);
      Toast.Error("Git", error);
    } finally {
      busy = "";
      activity = "";
      progressTick++;
      changed.Fire();
      await refresh({ full: true, force: true });
    }
  }

  function stage(f) {
    return withAction("stage", "Staging " + f.path + "…", async () => {
      const paths = f.origPath ? [f.origPath, f.path] : [f.path];
      await runGitOrThrow(current.directory, ["add", "-A", "--"].concat(paths));
    });
  }

  function stageAll() {
    return withAction("stage", "Staging all changes…", async () => {
      await runGitOrThrow(current.directory, ["add", "-A"]);
    });
  }

  function unstage(f) {
    return withAction("unstage", "Unstaging " + f.path + "…", async () => {
      const paths = f.origPath ? [f.origPath, f.path] : [f.path];
      const res = await git(current.directory, ["restore", "--staged", "--"].concat(paths));
      if (!res.ok) await runGitOrThrow(current.directory, ["rm", "--cached", "-r", "-q", "--"].concat(paths));
    });
  }

  function unstageAll() {
    return withAction("unstage", "Unstaging everything…", async () => {
      const res = await git(current.directory, ["restore", "--staged", "."]);
      if (!res.ok) await runGitOrThrow(current.directory, ["rm", "--cached", "-r", "-q", "."]);
    });
  }

  async function discard(f) {
    if (busy) return;
    const ok = await Dialog.ConfirmAsync({
      title: f.untracked ? 'Delete untracked file "' + f.path + '"?' : 'Discard all changes to "' + f.path + '"?',
      body: "This cannot be undone.",
      confirmLabel: f.untracked ? "Delete" : "Discard",
      destructive: true,
    });
    if (!ok) return;
    await withAction("discard", "Discarding " + f.path + "…", async () => {
      const dir = current.directory;
      if (f.untracked) {
        await runGitOrThrow(dir, ["clean", "-f", "--", f.path]);
        return;
      }
      if (f.x === "A") {
        await runGitOrThrow(dir, ["rm", "-f", "--cached", "--", f.path]);
        await git(dir, ["clean", "-f", "--", f.path]);
        return;
      }
      const paths = f.origPath ? [f.origPath, f.path] : [f.path];
      const res = await git(dir, ["restore", "--source=HEAD", "--staged", "--worktree", "--"].concat(paths));
      if (!res.ok) {
        if (f.origPath) {
          await runGitOrThrow(dir, ["restore", "--source=HEAD", "--staged", "--worktree", "--", f.origPath]);
          await runGitOrThrow(dir, ["clean", "-f", "--", f.path]);
        } else {
          throw new Error(lib.gitError(res));
        }
      }
    });
  }

  async function defaultRemote(dir) {
    const r = await git(dir, ["remote"], 10);
    const remotes = r.ok ? String(r.stdout || "").split("\n").map((s) => s.trim()).filter(Boolean) : [];
    if (!remotes.length) return "";
    return remotes.indexOf("origin") >= 0 ? "origin" : remotes[0];
  }

  async function push() {
    if (busy) return;
    const b = repo.branch;
    const hasUpstream = !!(repo.upstream && !repo.gone);
    const text = hasUpstream ? "Pushing to " + repo.upstream + "…" : (repo.upstream ? "Publishing " + b + " to origin…" : "Pushing " + b + "…");
    const where = hasUpstream ? "Pushed to " + repo.upstream : (repo.upstream ? "Published " + b + " to " + repo.upstream : "Pushed " + b);
    await withAction("push", text, async () => {
      const dir = current.directory;
      let res;
      if (hasUpstream) res = await git(dir, ["push"], 120);
      else {
        const remote = await defaultRemote(dir);
        if (!remote) throw new Error("No remote is configured for this repository.");
        res = await git(dir, ["push", "--set-upstream", remote, "HEAD"], 120);
      }
      if (!res.ok) throw new Error(lib.gitError(res));
    });
    if (!error) Toast.Success("Pushed", where);
  }

  function switchBranch(name) {
    if (!name || name === repo.branch || busy) return;
    return withAction("branch", "Switching to " + name + "…", async () => {
      const res = await git(current.directory, ["switch", name], 30);
      if (!res.ok) throw new Error(lib.gitError(res));
      closeDiff();
      Toast.Success("Switched branch", name);
    });
  }

  function commit(withPush) {
    if (busy) return;
    const message = messageEditor.Text().trim();
    if (!message) {
      Toast.Info("Commit message required", "Write a message or press Generate first.");
      return;
    }
    if (!files.length) {
      Toast.Info("Nothing to commit", "The working tree is clean.");
      return;
    }
    const count = files.length;
    return withAction(withPush ? "commitpush" : "commit", withPush ? "Committing and pushing…" : "Committing…", async () => {
      const dir = current.directory;
      if (!files.some((f) => f.staged)) {
        await runGitOrThrow(dir, ["add", "-A"]);
        activity = "Committing " + count + " files…";
        progressTick++;
        changed.Fire();
      }
      const res = await git(dir, ["commit", "-m", message], 30);
      if (!res.ok) throw new Error(lib.gitError(res));
      const summary = (res.stdout || "").split("\n").filter((l) => l.trim())[0] || "Committed";
      if (withPush) {
        activity = "Pushing to remote…";
        progressTick++;
        changed.Fire();
        let pushed;
        if (repo.upstream && !repo.gone) {
          pushed = await git(dir, ["push"], 120);
        } else {
          const remote = await defaultRemote(dir);
          if (!remote) throw new Error("Committed, but no remote is configured to push to.");
          pushed = await git(dir, ["push", "--set-upstream", remote, "HEAD"], 120);
        }
        if (!pushed.ok) throw new Error("Committed, but push failed: " + lib.gitError(pushed));
        Toast.Success("Committed and pushed", summary.trim());
      } else {
        Toast.Success("Committed", summary.trim());
      }
      messageEditor.SetText("");
      closeDiff();
    });
  }

  // ------------------------------------------------------- commit generation

  async function generateText(prompt) {
    const body = { prompt: prompt };
    try {
      const cm = Composer.Model();
      if (cm && cm.providerId && cm.modelId) {
        body.model = { providerID: cm.providerId, id: cm.modelId };
        if (cm.variant) body.model.variant = cm.variant;
      }
    } catch (e) { /* no composer model: use the server default */ }

    let firstError = "";
    try {
      const res = await Server.RequestAsync("POST", "/api/experimental/generate/text", body);
      if (res && res.ok && res.json && res.json.data && typeof res.json.data.text === "string") {
        return { ok: true, text: res.json.data.text };
      }
      firstError = (res && (res.error || res.text)) || "";
    } catch (e) { firstError = String((e && e.message) || e); }

    const sid = current && current.sessionId;
    if (sid) {
      try {
        const res2 = await Server.RequestAsync("POST", "/api/session/" + encodeURIComponent(sid) + "/generate", { prompt: prompt });
        if (res2 && res2.ok && res2.json && res2.json.data && typeof res2.json.data.text === "string") {
          return { ok: true, text: res2.json.data.text };
        }
        if (!firstError) firstError = (res2 && (res2.error || res2.text)) || "";
      } catch (e) { if (!firstError) firstError = String((e && e.message) || e); }
    }
    firstError = String(firstError || "Generation failed").replace(/\s+/g, " ").slice(0, 300);
    return { ok: false, error: firstError };
  }

  async function collectPatch(dir) {
    let patch = "";
    if (files.some((f) => f.staged)) {
      const r = await git(dir, ["diff", "--cached", "--relative", "--no-color"], 25);
      patch = r.ok ? r.stdout || "" : "";
    } else {
      const r = await git(dir, ["diff", "HEAD", "--relative", "--no-color"], 25);
      patch = r.ok ? r.stdout || "" : "";
      const untracked = files.filter((f) => f.untracked).slice(0, 6);
      for (let i = 0; i < untracked.length; i++) {
        const f = untracked[i];
        const res = await git(dir, ["diff", "--no-index", "--no-color", "--", "/dev/null", f.path], 20);
        if (res.stdout && res.stdout.trim()) patch += "\n\n" + res.stdout.slice(0, 2500);
      }
    }
    if (!patch.trim()) patch = files.map((f) => f.x + f.y + " " + f.path).join("\n");
    return patch;
  }

  async function generateMessage() {
    try {
      if (busy || !current) return;
      if (!files.length) {
        Toast.Info("Nothing to summarize", "The working tree is clean, so there is no diff to describe.");
        return;
      }
      busy = "generate";
      activity = "Reading the diff…";
      progressTick++;
      generating = Date.now();
      genError = "";
      error = "";
      changed.Fire();
      try {
        const dir = current.directory;
        const patch = await collectPatch(dir);
        const recentRes = await git(dir, ["log", "-8", "--format=%s"], 15);
        const recent = recentRes.ok ? recentRes.stdout.split("\n").filter(Boolean) : [];
        activity = "Asking the model for a commit message…";
        progressTick++;
        changed.Fire();
        const result = await generateText(lib.buildCommitPrompt(patch, recent));
        if (!result.ok) throw new Error(result.error);
        const message = lib.cleanCommitMessage(result.text);
        if (!message) throw new Error("The model returned an empty message. Try again.");
        messageEditor.SetText(message);
        Toast.Success("Commit message ready", "Review it in the box above, then press Commit.");
      } catch (e) {
        genError = String((e && e.message) || e);
        Toast.Error("Couldn't generate a commit message", genError);
      } finally {
        busy = "";
        activity = "";
        generating = 0;
        progressTick++;
        changed.Fire();
      }
    } catch (e) {
      // The click handler must never throw back into the host.
      busy = "";
      toastSafe("error", "Couldn't generate a commit message", String((e && e.message) || e));
    }
  }

  function toastSafe(kind, title, description) {
    try {
      if (kind === "error") Toast.Error(title, description);
      else if (kind === "success") Toast.Success(title, description);
      else Toast.Info(title, description);
    } catch (e) { /* toast is best-effort */ }
  }

  // Live elapsed counter while an action is running (the Generate timer).
  task.spawn(async () => {
    while (true) {
      await task.wait(1);
      if (!busy) continue;
      progressTick++;
      try { changed.Fire(); } catch (e) { /* window gone */ }
    }
  });

  function setTab(next) {
    const value = next === "history" ? "history" : "changes";
    if (tab === value) return;
    tab = value;
    prefs.Set({ tab: tab, diffMode: diffMode });
    changed.Fire();
    refresh({ full: tab === "history" });
  }

  function setDiffMode(next) {
    const value = next === "split" ? "split" : "unified";
    if (diffMode === value) return;
    diffMode = value;
    prefs.Set({ tab: tab, diffMode: diffMode });
    changed.Fire();
  }

  // --------------------------------------------------------------------- UI

  function activityText() {
    const text = activity || "Working…";
    if (busy === "generate" && generating) {
      const sec = Math.max(0, Math.floor((Date.now() - generating) / 1000));
      return text + (sec > 0 ? "  ·  " + sec + "s" : "");
    }
    return text;
  }

  function buildStatusCard(view) {
    const b = repo.branch;
    const upstream = repo.upstream;
    const clean = files.length === 0;
    const stagedCount = files.filter((f) => f.staged).length;
    const unstagedCount = files.length - stagedCount;

    // State: what the branch is doing relative to its upstream.
    let state;
    let hint = "";
    if (repo.initial) {
      state = ui.badge({ key: "state", text: "no commits yet", variant: "subtle" });
    } else if (repo.detached) {
      state = ui.badge({ key: "state", text: "detached HEAD", variant: "warning" });
      hint = "Check out a branch to commit.";
    } else if (!upstream) {
      state = ui.badge({ key: "state", text: "not published", variant: "subtle" });
      hint = "No remote branch yet — Push publishes " + b + ".";
    } else if (repo.gone) {
      state = ui.badge({ key: "state", text: "upstream gone", variant: "warning" });
      hint = upstream + " no longer exists on the remote.";
    } else if (repo.ahead === 0 && repo.behind === 0) {
      state = ui.row({ key: "state", gap: 4, align: "center" }, [
        ui.icon("circle-check", { size: 13, color: "status-success" }),
        ui.text("Up to date", { size: 12, color: "status-success", weight: "medium" }),
      ]);
      hint = "In sync with " + upstream + ".";
    } else {
      state = ui.row({ key: "state", gap: 4, align: "center" }, [
        ui.badge({ key: "ahead", text: "↑ " + repo.ahead + " ahead", variant: repo.ahead > 0 ? "accent" : "subtle" }),
        ui.badge({ key: "behind", text: "↓ " + repo.behind + " behind", variant: repo.behind > 0 ? "warning" : "subtle" }),
      ]);
      if (clean && repo.behind === 0) hint = repo.ahead + (repo.ahead === 1 ? " commit" : " commits") + " ahead of " + upstream + " — push to publish.";
      else if (repo.ahead > 0) hint = repo.ahead + " local " + (repo.ahead === 1 ? "commit" : "commits") + " waiting to be pushed to " + upstream + ".";
      else if (repo.behind > 0) hint = "Remote has " + repo.behind + " new " + (repo.behind === 1 ? "commit" : "commits") + " — Fetch to update.";
      else hint = "In sync with " + upstream + ".";
    }

    // Changes: working tree state.
    let changes;
    if (clean) changes = ui.badge({ key: "changes", text: "Clean", variant: "success" });
    else {
      const parts = [];
      if (stagedCount) parts.push(stagedCount + " staged");
      if (unstagedCount) parts.push(unstagedCount + " unstaged");
      changes = ui.badge({ key: "changes", text: parts.join(" · "), variant: unstagedCount ? "warning" : "accent" });
    }

    const children = [
      ui.row({ key: "branch-row", w: "full", gap: 6, align: "center" }, [
        ui.icon("branch", { size: 14, color: "text-weak" }),
        ui.text(b || (repo.detached ? "HEAD" : ""), { size: 13, weight: "semibold", color: "text-strong", noWrap: true, truncate: true, maxW: 220 }),
        repo.ahead > 0 ? ui.badge({ key: "ahead-inline", text: "↑ " + repo.ahead, variant: "accent", mono: true }) : null,
        repo.behind > 0 ? ui.badge({ key: "behind-inline", text: "↓ " + repo.behind, variant: "warning", mono: true }) : null,
        ui.spacer({}),
        ui.button({
          key: "push",
          text: "Push",
          icon: "cloud-upload",
          size: "small",
          variant: repo.ahead > 0 ? "primary" : "outline",
          disabled: busy !== "",
          help: repo.ahead > 0 ? "Push " + repo.ahead + " local " + (repo.ahead === 1 ? "commit" : "commits") + " to " + (upstream || "remote") : "Push the current branch",
          onPress: view.Handler(() => { push(); }),
        }),
        ui.iconButton({
          key: "fetch",
          icon: "refresh",
          label: "Fetch from remote",
          size: "small",
          variant: "ghost",
          disabled: busy !== "" || !upstream,
          help: "Fetch remote changes (updates ahead / behind)",
          onPress: view.Handler(() => { if (!busy) fetchRemote(false); }),
        }),
      ].filter(Boolean)),
      ui.row({ key: "state-row", w: "full", gap: 6, align: "center", wrap: true }, [
        changes,
        ui.text("→", { size: 12, color: "text-weaker" }),
        state,
      ]),
    ];
    if (hint) children.push(ui.text(hint, { key: "hint", size: 11, color: "text-weaker", wrap: true }));

    return ui.frame({
      direction: "col",
      key: "status-strip",
      w: "full",
      gap: 5,
      px: 10,
      py: 8,
      fill: "surface-1",
      borderSides: [0, 0, 1, 0],
      border: "border-weak",
    }, children);
  }

  function buildActivityBar() {
    if (!busy) return null;
    const generate = busy === "generate";
    return ui.row({
      key: "activity",
      w: "full",
      px: 10,
      py: 6,
      gap: 8,
      align: "center",
      fill: generate ? "accent-subtle" : "surface-2",
      borderSides: [0, 0, 1, 0],
      border: "border-weak",
    }, [
      ui.loader({ key: "spinner", size: 14 }),
      ui.text(activityText(), { key: "activity-text", size: 12, color: "text-base", grow: 1, wrap: true }),
    ]);
  }

  function buildBanners(view) {
    const out = [];
    if (error) {
      out.push(ui.frame({ key: "error-frame", direction: "row", w: "full", align: "center", fill: "status-danger-bg" }, [
        ui.row({ w: "full", px: 12, py: 7, gap: 6, align: "start", grow: 1 }, [
          ui.icon("circle-exclamation", { size: 14, color: "status-danger" }),
          ui.text(error, { size: 12, color: "status-danger", wrap: true, grow: 1 }),
        ]),
        ui.iconButton({
          key: "dismiss-error",
          icon: "close-small",
          label: "Dismiss error",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => { error = ""; changed.Fire(); }),
        }),
      ]));
    }
    if (genError && !busy) {
      out.push(ui.frame({ key: "generate-error", direction: "row", w: "full", align: "center", fill: "status-warning-bg" }, [
        ui.row({ w: "full", px: 12, py: 7, gap: 6, align: "start", grow: 1 }, [
          ui.icon("output-warning", { size: 14, color: "status-warning" }),
          ui.col({ grow: 1, gap: 2 }, [
            ui.text("Commit message generation failed", { size: 12, weight: "semibold", color: "text-strong" }),
            ui.text(genError, { size: 11, color: "text-weak", wrap: true }),
          ]),
        ]),
        ui.button({
          key: "retry-generate",
          text: "Retry",
          size: "small",
          variant: "outline",
          disabled: busy !== "" || files.length === 0,
          onPress: view.Handler(() => { generateMessage(); }),
        }),
        ui.iconButton({
          key: "dismiss-generate",
          icon: "close-small",
          label: "Dismiss message",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => { genError = ""; changed.Fire(); }),
        }),
      ]));
    }
    return out;
  }

  function buildTabs(view) {
    return ui.frame({
      direction: "row",
      w: "full",
      px: 8,
      align: "center",
      borderSides: [0, 0, 1, 0],
      border: "border-weak",
    }, [
      ui.tabs({
        key: "tabs",
        value: tab,
        variant: "underline",
        size: "small",
        items: [
          { id: "changes", label: "Changes", badge: files.length ? String(files.length) : undefined },
          { id: "history", label: "History", badge: commits.length ? String(commits.length) : undefined },
        ],
        onChange: view.Handler((ev) => { setTab(ev && ev.value === "history" ? "history" : "changes"); }),
      }),
    ]);
  }

  function fileRow(view, f, section) {
    const parts = lib.splitPath(f.path);
    const selected = !!(diff && diff.kind === "file" && diff.section === section && diff.path === f.path);
    const actions = [];
    if (section === "staged") {
      actions.push(ui.iconButton({
        key: "unstage",
        icon: "minus",
        label: "Unstage " + parts.base,
        size: "small",
        variant: "ghost",
        revealOnHover: true,
        disabled: busy !== "",
        onPress: view.Handler(() => { unstage(f); }),
      }));
    } else {
      actions.push(ui.iconButton({
        key: "stage",
        icon: "plus",
        label: "Stage " + parts.base,
        size: "small",
        variant: "ghost",
        revealOnHover: true,
        disabled: busy !== "",
        onPress: view.Handler(() => { stage(f); }),
      }));
      actions.push(ui.iconButton({
        key: "discard",
        icon: "trash",
        label: "Discard changes to " + parts.base,
        size: "small",
        variant: "ghost",
        color: "status-danger",
        revealOnHover: true,
        disabled: busy !== "" || f.status === "conflicted",
        onPress: view.Handler(() => { discard(f); }),
      }));
    }
    const meta = STATUS_META[f.status] || STATUS_META.modified;
    const nameCol = [ui.text(parts.base, { size: 12, noWrap: true, truncate: true, color: "text-base", weight: selected ? "semibold" : "regular" })];
    if (parts.dir) nameCol.push(ui.text(parts.dir, { size: 11, noWrap: true, truncate: true, color: "text-weaker" }));

    const children = [
      ui.badge({ key: "status", text: meta.letter, variant: meta.variant, mono: true }),
      ui.col({ key: "name", grow: 1, minW: 0, gap: 0 }, nameCol),
    ];
    if (f.added > 0) children.push(ui.text("+" + f.added, { size: 11, mono: true, color: "status-success", tabular: true, noWrap: true }));
    if (f.removed > 0) children.push(ui.text("-" + f.removed, { size: 11, mono: true, color: "status-danger", tabular: true, noWrap: true }));
    for (let i = 0; i < actions.length; i++) children.push(actions[i]);

    return ui.row({
      key: "row:" + section + ":" + f.path,
      w: "full",
      px: 10,
      py: 5,
      gap: 6,
      align: "center",
      hover: "surface-hover",
      radius: 4,
      selected: selected,
      hoverGroup: true,
      onPress: view.Handler(() => { selectFile(f, section); }),
    }, children);
  }

  function sectionHeader(title, count) {
    return ui.row({ key: "sec:" + title, w: "full", px: 10, pt: 8, pb: 3, gap: 6, align: "center" }, [
      ui.text(title, { size: 11, weight: "semibold", color: "text-weak" }),
      ui.badge({ text: String(count), variant: "subtle" }),
    ]);
  }

  function diffModeControl(view) {
    return ui.segmented({
      key: "diff-mode",
      value: diffMode,
      items: [
        { id: "unified", icon: "unified", label: "Unified diff" },
        { id: "split", icon: "split", label: "Split diff" },
      ],
      onChange: view.Handler((ev) => { setDiffMode(ev && ev.value === "split" ? "split" : "unified"); }),
    });
  }

  function buildDiffBody(d) {
    if (d.loading) {
      return ui.row({ key: "diff-loading", w: "full", grow: 1, center: true, gap: 8 }, [
        ui.loader({ size: 14 }),
        ui.text("Loading diff…", { size: 12, color: "text-weak" }),
      ]);
    }
    if (d.error) {
      return ui.col({ key: "diff-error", w: "full", grow: 1, pad: 16, gap: 6 }, [
        ui.text(d.error, { size: 12, color: "text-weak", wrap: true }),
      ]);
    }
    if (d.doc) {
      return ui.diffView({ key: "diffview:" + d.key, diff: d.doc, mode: diffMode, w: "full", grow: 1, shrink: true, minH: 0 });
    }
    return ui.col({ key: "diff-empty", w: "full", grow: 1, pad: 16 }, [
      ui.text("No diff to show.", { size: 12, color: "text-weak", wrap: true }),
    ]);
  }

  function buildDiffPane(view) {
    const d = diff;
    if (!d || d.kind !== "file") return null;
    const totals = d.doc ? d.doc.Totals() : null;
    const headerChildren = [
      ui.col({ key: "title", grow: 1, minW: 0, gap: 0 }, [
        ui.text(d.title, { size: 12, weight: "semibold", truncate: true, noWrap: true }),
        ui.text(d.section === "staged" ? "Staged changes" : "Working tree changes", { size: 11, color: "text-weaker", noWrap: true }),
      ]),
    ];
    if (totals) {
      headerChildren.push(ui.text("+" + totals.added, { size: 11, mono: true, color: "status-success", noWrap: true }));
      headerChildren.push(ui.text("-" + totals.removed, { size: 11, mono: true, color: "status-danger", noWrap: true }));
    }
    headerChildren.push(diffModeControl(view));
    headerChildren.push(ui.iconButton({
      key: "close-diff",
      icon: "close-small",
      label: "Close diff",
      size: "small",
      variant: "ghost",
      onPress: view.Handler(() => { closeFileDiff(); changed.Fire(); }),
    }));
    const header = ui.frame({
      direction: "row", w: "full", px: 10, py: 5, gap: 6, align: "center", fill: "bg-weak",
      borderSides: [1, 0, 1, 0], border: "border-weak",
    }, headerChildren);
    return ui.frame({ key: "diff-pane", direction: "col", w: "full", grow: 1, shrink: true, minH: 0, gap: 0 }, [
      header,
      buildDiffBody(d),
    ]);
  }

  function buildCommitDiffPane(view) {
    const d = diff;
    if (!d || d.kind !== "commit") return null;
    let found = null;
    for (let i = 0; i < commits.length; i++) if (commits[i].sha === d.sha) { found = commits[i]; break; }
    const subject = found ? found.subject : d.sha.slice(0, 7);
    const meta = found ? [found.short, found.author, found.when] : [d.sha.slice(0, 7)];
    const totals = d.doc ? d.doc.Totals() : null;
    const headerChildren = [
      ui.col({ key: "title", grow: 1, minW: 0, gap: 0 }, [
        ui.text(subject, { size: 12, weight: "semibold", noWrap: true, truncate: true }),
        ui.text(meta.join(" · "), { size: 11, color: "text-weaker", noWrap: true, truncate: true }),
      ]),
    ];
    if (totals) {
      headerChildren.push(ui.text("+" + totals.added, { size: 11, mono: true, color: "status-success", noWrap: true }));
      headerChildren.push(ui.text("-" + totals.removed, { size: 11, mono: true, color: "status-danger", noWrap: true }));
    }
    headerChildren.push(diffModeControl(view));
    headerChildren.push(ui.iconButton({
      key: "close-diff",
      icon: "close-small",
      label: "Close commit",
      size: "small",
      variant: "ghost",
      onPress: view.Handler(() => { closeCommitDiff(); }),
    }));
    const header = ui.frame({
      direction: "row", w: "full", px: 10, py: 5, gap: 6, align: "center", fill: "bg-weak",
      borderSides: [1, 0, 1, 0], border: "border-weak",
    }, headerChildren);
    return ui.frame({ key: "diff-pane", direction: "col", w: "full", grow: 1, shrink: true, minH: 0, gap: 0 }, [
      header,
      buildDiffBody(d),
    ]);
  }

  function generateLabel() {
    if (busy === "generate") {
      const sec = generating ? Math.max(0, Math.floor((Date.now() - generating) / 1000)) : 0;
      return sec > 0 ? "Generating… " + sec + "s" : "Generating…";
    }
    return messageEditor.Text().trim().length > 0 ? "Regenerate" : "Generate";
  }

  function buildCommitBox(view) {
    const hasMessage = messageEditor.Text().trim().length > 0;
    const hasStaged = files.some((f) => f.staged);
    const canCommit = busy === "" && hasMessage && files.length > 0;
    const generate = busy === "generate";
    const commitLabel = busy === "commit" ? "Committing…"
      : "Commit" + (files.length && !hasStaged ? " " + files.length + (files.length === 1 ? " file" : " files") : "");
    const stateText =
      generate ? "Generating…" :
      busy === "commit" || busy === "commitpush" ? "Running git commit…" :
      hasMessage ? "Ready to commit" : "Empty";
    const stateColor = generate ? "accent" : (busy === "commit" || busy === "commitpush") ? "accent" : hasMessage ? "status-success" : "text-weaker";

    const children = [
      ui.row({ key: "commit-label-row", w: "full", gap: 6, align: "center" }, [
        ui.icon("git-commit", { size: 13, color: "text-weak" }),
        ui.text("Commit message", { size: 12, weight: "semibold", color: "text-strong" }),
        ui.spacer({}),
        ui.text(stateText, { key: "commit-state", size: 11, color: stateColor }),
      ]),
    ];
    if (!hasStaged && files.length > 0) {
      children.push(ui.text(
        "Nothing staged yet — Commit stages all " + files.length + " changed files first.",
        { key: "stage-hint", size: 11, color: "text-weaker", wrap: true }
      ));
    }
    children.push(ui.field({
      key: "commit-message",
      editor: messageEditor,
      placeholder: "Describe this change, or press Generate",
      multiline: true,
      disabled: busy !== "",
      readOnly: busy === "commit" || busy === "commitpush",
      maxH: 110,
      grow: 1,
      minW: 0,
      onSubmit: view.Handler(() => { if (canCommit) commit(false); }),
    }));
    children.push(ui.row({ key: "commit-buttons", w: "full", gap: 6, align: "center", wrap: true }, [
      ui.button({
        key: "generate",
        text: generateLabel(),
        icon: generate ? undefined : "pencil-line",
        variant: "outline",
        size: "small",
        loading: generate,
        disabled: busy !== "" || files.length === 0,
        help: files.length ? "Draft a commit message from the diff with the current model" : "No changes to describe",
        onPress: view.Handler(() => { generateMessage(); }),
      }),
      ui.spacer({}),
      ui.button({
        key: "commit-push",
        text: busy === "commitpush" ? "Pushing…" : "Commit & Push",
        icon: "cloud-upload",
        variant: "outline",
        size: "small",
        loading: busy === "commitpush",
        disabled: !canCommit,
        onPress: view.Handler(() => { commit(true); }),
      }),
      ui.button({
        key: "commit",
        text: commitLabel,
        icon: busy === "commit" ? undefined : "check",
        variant: "primary",
        size: "small",
        loading: busy === "commit",
        disabled: !canCommit,
        onPress: view.Handler(() => { commit(false); }),
      }),
    ]));
    return ui.frame({
      key: "commit-box",
      direction: "col",
      w: "full",
      gap: 6,
      px: 10,
      py: 8,
      fill: "surface-1",
      borderSides: [1, 0, 0, 0],
      border: "border-weak",
    }, children);
  }

  function buildChanges(view) {
    const staged = files.filter((f) => f.staged);
    const unstaged = files.filter((f) => f.unstaged);
    let totalAdded = 0;
    let totalRemoved = 0;
    for (let i = 0; i < files.length; i++) {
      totalAdded += files[i].added || 0;
      totalRemoved += files[i].removed || 0;
    }
    const hasFileDiff = !!(diff && diff.kind === "file");

    const summaryChildren = [
      ui.text(
        files.length ? files.length + (files.length === 1 ? " file changed" : " files changed") : "Working tree clean",
        { size: 12, weight: "medium", color: files.length ? "text-base" : "text-weak" }
      ),
    ];
    if (totalAdded > 0) summaryChildren.push(ui.text("+" + totalAdded, { size: 11, mono: true, color: "status-success", tabular: true }));
    if (totalRemoved > 0) summaryChildren.push(ui.text("-" + totalRemoved, { size: 11, mono: true, color: "status-danger", tabular: true }));
    summaryChildren.push(ui.spacer({}));
    if (unstaged.length) {
      summaryChildren.push(ui.button({
        key: "stage-all", text: "Stage all", icon: "plus", size: "small", variant: "ghost", disabled: busy !== "",
        onPress: view.Handler(() => { stageAll(); }),
      }));
    }
    if (staged.length) {
      summaryChildren.push(ui.button({
        key: "unstage-all", text: "Unstage all", icon: "minus", size: "small", variant: "ghost", disabled: busy !== "",
        onPress: view.Handler(() => { unstageAll(); }),
      }));
    }
    const summary = ui.row({ key: "summary", w: "full", px: 10, py: 6, gap: 8, align: "center" }, summaryChildren);

    const listChildren = [];
    if (staged.length) {
      listChildren.push(sectionHeader("Staged Changes", staged.length));
      for (let i = 0; i < staged.length; i++) listChildren.push(fileRow(view, staged[i], "staged"));
    }
    if (unstaged.length) {
      listChildren.push(sectionHeader("Changes", unstaged.length));
      for (let i = 0; i < unstaged.length; i++) listChildren.push(fileRow(view, unstaged[i], "work"));
    }
    if (!files.length) {
      const hint = repo.initial ? "Stage files and make the first commit." :
        repo.ahead > 0 ? repo.ahead + (repo.ahead === 1 ? " commit is" : " commits are") + " waiting to be pushed to " + (repo.upstream || "the remote") + "." :
        repo.behind > 0 ? "The remote has " + repo.behind + " new " + (repo.behind === 1 ? "commit" : "commits") + " — fetch to update." :
        !repo.upstream ? "Everything is committed. Push publishes this branch to the remote." :
        "Everything is committed and in sync with " + repo.upstream + ".";
      listChildren.push(ui.col({ key: "clean", w: "full", grow: 1, shrink: true, center: true, pad: 24, gap: 6 }, [
        ui.icon("circle-check", { size: 26, color: "status-success" }),
        ui.text("No changes", { size: 13, weight: "semibold", color: "text-strong" }),
        ui.text(hint, { size: 12, color: "text-weak", textAlign: "center", wrap: true, maxW: 320 }),
      ]));
    }

    const sectionCount = (staged.length ? 1 : 0) + (unstaged.length ? 1 : 0);
    const estimated = 10 + sectionCount * 28 + (staged.length + unstaged.length) * 40;
    const listHeight = Math.max(56, Math.min(260, estimated));
    const list = hasFileDiff
      ? ui.col({ key: "file-list", w: "full", gap: 0, py: 0, scrollY: true, h: listHeight }, listChildren)
      : ui.col({ key: "file-list", w: "full", gap: 0, py: 0, scrollY: true, grow: 1, shrink: true, minH: 0 }, listChildren);

    return ui.col({ key: "changes", w: "full", grow: 1, minH: 0, gap: 0 }, [
      summary,
      list,
      files.length ? buildCommitBox(view) : null,
      hasFileDiff ? buildDiffPane(view) : null,
    ].filter(Boolean));
  }

  // ------------------------------------------------------------------ history

  function refVariant(kind) {
    if (kind === "head") return "accent";
    if (kind === "tag") return "warning";
    if (kind === "remote") return "neutral";
    return "subtle";
  }

  function buildGraph(commitsList, lanes, rowHeight) {
    const cols = lanes.cols;
    const cell = 14;
    const width = cols * cell + 8;
    const height = commitsList.length * rowHeight;
    const shapes = [];
    const xy = (col, cy) => [6 + col * cell, cy];
    for (let i = 0; i < lanes.rows.length; i++) {
      const r = lanes.rows[i];
      const cy = i * rowHeight + rowHeight / 2;
      // Dim rails for the other lanes still alive in this row.
      for (let c = 0; c < r.width; c++) {
        if (c === r.lane) continue;
        if (r.occupied[c]) {
          const p = xy(c, cy);
          shapes.push({ kind: "line", from: p, to: [p[0], cy + rowHeight], stroke: "border-strong", strokeWidth: 1.5 });
        }
      }
      const prev = i > 0 ? lanes.rows[i - 1] : null;
      // Elbow from the previous row's lane to this lane when the lane moved.
      if (prev && prev.lane !== r.lane) {
        const p0 = xy(prev.lane, i * rowHeight - rowHeight / 2);
        const p1 = xy(r.lane, cy);
        shapes.push({ kind: "line", from: [p0[0], i * rowHeight], to: [p0[0], cy - rowHeight / 4], stroke: "text-weaker", strokeWidth: 1.5 });
        shapes.push({ kind: "line", from: [p0[0], cy - rowHeight / 4], to: [p1[0], cy], stroke: "text-weaker", strokeWidth: 1.5 });
      }
      // Merge: elbows from this commit to the lanes of its other parents.
      if (r.parents > 1 && prev) {
        for (let c = 0; c < prev.width; c++) {
          if (c === r.lane || !prev.occupied[c] || r.occupied[c]) continue;
          const p0 = xy(c, cy);
          const p1 = xy(c, i * rowHeight - rowHeight / 2);
          shapes.push({ kind: "line", from: [p0[0], i * rowHeight], to: [p0[0], cy - rowHeight / 4], stroke: "text-weaker", strokeWidth: 1.5 });
          shapes.push({ kind: "line", from: [p0[0], cy - rowHeight / 4], to: [p1[0], p1[1]], stroke: "text-weaker", strokeWidth: 1.5 });
        }
      }
      // The commit node on top.
      const p = xy(r.lane, cy);
      shapes.push({ kind: "circle", center: p, radius: 4, fill: LANE_COLORS[r.lane % LANE_COLORS.length] });
      shapes.push({ kind: "circle", center: p, radius: 6.5, stroke: "bg-base", strokeWidth: 2 });
    }
    return ui.canvas({ key: "commit-graph", w: width, h: height, viewBox: [width, height], shapes: shapes });
  }

  function buildHistory(view) {
    if (!commits.length) {
      return ui.col({ key: "no-history", w: "full", grow: 1, pad: 16, gap: 6 }, [
        ui.text(repo.initial ? "No commits yet." : (logError || "No history."), { size: 12, color: "text-weak", wrap: true }),
      ]);
    }
    const lanes = lib.layoutLanes(commits, LANE_CAP);
    const rowHeight = 46;
    const commitSel = !!(diff && diff.kind === "commit");
    const graphWidth = lanes.cols * 14 + 8;
    const listHeight = Math.max(80, Math.min(300, commits.length * rowHeight + 8));

    const rows = [];
    for (let i = 0; i < commits.length; i++) {
      const c = commits[i];
      const selected = !!(diff && diff.kind === "commit" && diff.sha === c.sha);
      const refBadges = [];
      for (let k = 0; k < c.refs.length && k < 4; k++) {
        refBadges.push(ui.badge({ key: "ref" + k, text: c.refs[k].name, variant: refVariant(c.refs[k].kind) }));
      }
      const titleRow = [
        ui.text(c.subject || "(no subject)", { size: 12, weight: selected ? "semibold" : "regular", color: "text-base", truncate: true, noWrap: true, grow: 1 }),
      ].concat(refBadges);
      const metaParts = [c.short, c.author, c.when];
      if (c.isFixup) metaParts.push("fixup");
      if (c.isMerge) metaParts.push("merge");
      rows.push(ui.col({
        key: "row:" + c.sha,
        w: "full",
        h: rowHeight,
        pl: graphWidth + 6,
        pr: 8,
        py: 4,
        gap: 1,
        justify: "center",
        hover: "surface-hover",
        radius: 4,
        selected: selected,
        onPress: view.Handler(() => { selectCommit(c); }),
      }, [
        ui.row({ key: "title", w: "full", gap: 4, align: "center" }, titleRow),
        ui.text(metaParts.join(" · "), { size: 11, color: "text-weaker", noWrap: true, truncate: true }),
      ]));
    }

    const graphStack = ui.box({ key: "graph-stack", w: "full", h: listHeight, clip: true, fill: "bg-base" }, [
      ui.col({ key: "graph-layer", w: "full", h: listHeight, pad: 4, gap: 0, pin: { left: 0, top: 0 } }, [
        buildGraph(commits, lanes, rowHeight),
      ]),
      ui.col({ key: "rows-layer", w: "full", py: 4, gap: 0, pin: { left: 0, top: 0 } }, rows),
    ]);
    const graphScroll = ui.col({ key: "history-scroll", w: "full", scrollY: true, h: listHeight, fill: "bg-base" }, [graphStack]);
    const pane = commitSel ? buildCommitDiffPane(view) : null;
    return ui.col({ key: "history", w: "full", grow: 1, minH: 0, gap: 0 }, [graphScroll, pane].filter(Boolean));
  }

  function buildPanel(view) {
    const children = [buildStatusCard(view)];
    const banners = buildBanners(view);
    for (let i = 0; i < banners.length; i++) children.push(banners[i]);
    const activityBar = buildActivityBar();
    if (activityBar) children.push(activityBar);
    children.push(buildTabs(view));

    if (!repo.ok) {
      children.push(ui.col({ key: "no-repo", w: "full", grow: 1, pad: 16, gap: 8 }, [
        ui.row({ key: "no-repo-title", gap: 6, align: "center" }, [
          ui.icon("circle-exclamation", { size: 16, color: "text-weak" }),
          ui.text("Git unavailable", { size: 13, weight: "semibold", color: "text-strong" }),
        ]),
        ui.text(repo.error || "This folder is not a git repository.", { size: 12, color: "text-weak", wrap: true }),
      ]));
    } else if (tab === "history") {
      children.push(buildHistory(view));
    } else {
      children.push(buildChanges(view));
    }
    return ui.frame({ direction: "col", w: "full", h: "full", fill: "bg-base", gap: 0, minH: 0 }, children.filter(Boolean));
  }

  // ------------------------------------------------------------- panel setup

  ctx.AddPanel({
    id: PANEL_ID,
    title: "Git",
    description: "Changes, commits and history for this workspace",
    icon: "git:git",
    order: 30,
    width: 460,
    render: (view, props) => {
      if (props.sessionId !== lastSession) {
        lastSession = props.sessionId;
        lastDirectory = "";
        closeDiff();
        files = [];
        branches = [];
        commits = [];
        error = "";
        busy = "";
        genError = "";
        repo = { ok: false, branch: "", upstream: "", ahead: 0, behind: 0, gone: false, detached: false, initial: false, error: "" };
      }
      current = { sessionId: props.sessionId, directory: props.directory, width: props.width, height: props.height };
      if (props.directory && props.directory !== lastDirectory) {
        lastDirectory = props.directory;
        task.defer(() => { refresh({ full: true, force: true }); });
      }
      const version = [
        changed.Version(), messageEditor.Version(), props.sessionId, props.directory,
        props.width, props.height, props.active, tab, diffMode, busy, activity, progressTick,
        generating, genError,
      ].join("|");
      return view.Memo("git-panel", version, () => buildPanel(view));
    },
    onFocus: () => { refresh({}); },
  });

  ctx.AddCommand({
    id: "open",
    title: "Git: Toggle panel",
    description: "Review changes, commit, push and browse history",
    keywords: "git commit history diff stage push source control",
    slash: { name: "git" },
    requiresSession: true,
    run: () => { Layout.TogglePanel(PANEL_ID); },
  });

  // Refresh quickly after workspace edits (for example when the agent writes files).
  const WorkspaceSvc = ctx.GetService("Workspace");
  WorkspaceSvc.FileChanged.Connect((path) => {
    if (!current) return;
    if (path && (path === ".git" || path.indexOf(".git/") === 0 || path.indexOf(".git\\") === 0)) return;
    fileDebounce++;
    const token = fileDebounce;
    task.delay(0.4, () => { if (token === fileDebounce) refresh({}); });
  });

  // Light polling while the panel is on screen, so commits and edits made
  // outside the plugin (terminal, agent shell) show up without a manual refresh.
  task.spawn(async () => {
    while (true) {
      await task.wait(2.5);
      if (!current || !current.directory || busy) continue;
      let state = "closed";
      try { state = Layout.PanelState(PANEL_ID, current.sessionId); } catch (e) { continue; }
      if (state !== "visible") continue;
      if (Date.now() - lastFetchAt > 60000 && repo.ok && repo.upstream && !repo.gone) {
        fetchRemote(true).catch(() => {});
      }
      await refresh({});
    }
  });

  ctx.FocusChanged.Connect((focused) => {
    if (focused && current && current.directory && !busy) refresh({});
  });
});
