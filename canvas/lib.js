"use strict";

// Pure helpers for the Canvas panel: workspace-relative path resolution,
// asset inlining for embedded previews, and the starter design template.

const CANVAS_DIR = ".opencode/canvas";
const MAX_ASSET_BYTES = 1500000;
const MAX_TOTAL_BYTES = 4000000;

const MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
  bmp: "image/bmp",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function dirname(p) {
  const s = String(p || "").replace(/\\/g, "/");
  const i = s.lastIndexOf("/");
  return i < 0 ? "" : s.slice(0, i);
}

function extOf(p) {
  const s = String(p || "");
  const base = s.slice(s.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function mimeOf(p) {
  const ext = extOf(p);
  return MIME[ext] || "application/octet-stream";
}

// Resolves a relative/root-relative URL against a workspace folder.
// Returns "" when the path escapes the workspace or is empty.
function resolvePath(baseDir, url) {
  let r = String(url || "").trim();
  const hash = r.indexOf("#");
  if (hash >= 0) r = r.slice(0, hash);
  const query = r.indexOf("?");
  if (query >= 0) r = r.slice(0, query);
  try { r = decodeURIComponent(r); } catch (e) { /* keep raw */ }
  r = r.replace(/\\/g, "/");
  if (!r) return "";
  let parts;
  if (r.charAt(0) === "/") parts = r.slice(1).split("/");
  else parts = (baseDir ? String(baseDir).split("/") : []).concat(r.split("/"));
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || p === ".") continue;
    if (p === "..") {
      if (!out.length) return "";
      out.pop();
      continue;
    }
    out.push(p);
  }
  return out.join("/");
}

function isRemote(url) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(String(url || "").trim());
}

function bytesToBase64(bytes) {
  const len = bytes.length;
  const chunks = [];
  let chunk = "";
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] & 255;
    const b1 = i + 1 < len ? bytes[i + 1] & 255 : 0;
    const b2 = i + 2 < len ? bytes[i + 2] & 255 : 0;
    chunk += B64.charAt(b0 >> 2) + B64.charAt(((b0 & 3) << 4) | (b1 >> 4));
    chunk += i + 1 < len ? B64.charAt(((b1 & 15) << 2) | (b2 >> 6)) : "=";
    chunk += i + 2 < len ? B64.charAt(b2 & 63) : "=";
    if (chunk.length >= 8192) { chunks.push(chunk); chunk = ""; }
  }
  if (chunk) chunks.push(chunk);
  return chunks.join("");
}

async function replaceAsync(text, regex, fn) {
  const matches = [];
  let m;
  regex.lastIndex = 0;
  while ((m = regex.exec(text)) !== null) {
    matches.push({ all: m.slice(0), index: m.index });
    if (m[0].length === 0) regex.lastIndex++;
  }
  if (!matches.length) return text;
  let out = "";
  let last = 0;
  for (let i = 0; i < matches.length; i++) {
    const item = matches[i];
    out += text.slice(last, item.index);
    out += await fn.apply(null, item.all);
    last = item.index + item.all[0].length;
  }
  out += text.slice(last);
  return out;
}

function attrOf(tag, name) {
  const re = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i");
  const m = re.exec(tag);
  if (!m) return "";
  return m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3] || "";
}

// Inlines local stylesheets, scripts and images into one HTML document so the
// isolated embed renders designs without a dev server. Remote URLs and data
// URLs are left untouched; local WebSocket-free dev servers are not used.
async function inlineAssets(html, filePath, Workspace) {
  let out = String(html || "");
  const baseDir = dirname(filePath);
  let budget = MAX_TOTAL_BYTES;
  let inlined = 0;

  async function readText(resolved) {
    try {
      const rd = await Workspace.ReadFileAsync(resolved);
      if (rd && typeof rd.text === "string") return rd.text;
    } catch (e) { /* fall through */ }
    return null;
  }

  async function readDataUrl(resolved) {
    try {
      const meta = await Workspace.StatAsync(resolved);
      if (!meta || !meta.exists || meta.isDir) return null;
      if (meta.size > MAX_ASSET_BYTES || meta.size > budget) return null;
      const bytes = await Workspace.ReadBytesAsync(resolved);
      if (!bytes || !bytes.length) return null;
      budget -= bytes.length;
      return "data:" + mimeOf(resolved) + ";base64," + bytesToBase64(bytes);
    } catch (e) {
      return null;
    }
  }

  // 1. <link rel="stylesheet" href="..."> -> <style>...</style>
  out = await replaceAsync(out, /<link\b[^>]*>/gi, async function (tag) {
    const rel = attrOf(tag, "rel").toLowerCase();
    if (rel.indexOf("stylesheet") < 0) return tag;
    const href = attrOf(tag, "href");
    if (!href || isRemote(href)) return tag;
    const resolved = resolvePath(baseDir, href);
    if (!resolved) return tag;
    const css = await readText(resolved);
    if (css === null) return tag;
    budget -= css.length;
    inlined++;
    const media = attrOf(tag, "media");
    const mediaAttr = media ? ' media="' + media.replace(/"/g, "&quot;") + '"' : "";
    return "<style" + mediaAttr + ">\n/* inlined: " + resolved + " */\n" + css.replace(/<\/style/gi, "<\\/style") + "\n</style>";
  });

  // 2. <img src="..."> local images -> data URLs
  out = await replaceAsync(out, /<img\b[^>]*>/gi, async function (tag) {
    const src = attrOf(tag, "src");
    if (!src || isRemote(src)) return tag;
    const resolved = resolvePath(baseDir, src);
    if (!resolved) return tag;
    const dataUrl = await readDataUrl(resolved);
    if (!dataUrl) return tag;
    inlined++;
    return tag.replace(/(\bsrc\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i, function (a, b) {
      return b + '"' + dataUrl + '"';
    });
  });

  // 3. <script src="..."></script> -> inline script
  out = await replaceAsync(
    out,
    /<script\b([^>]*?)\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))([^>]*)>\s*<\/script>/gi,
    async function (tag, before, dq, sq, bare, after) {
      const src = dq || sq || bare || "";
      if (!src || isRemote(src)) return tag;
      const resolved = resolvePath(baseDir, src);
      if (!resolved) return tag;
      const js = await readText(resolved);
      if (js === null) return tag;
      budget -= js.length;
      inlined++;
      const attrs = (before + " " + after).replace(/\s+/g, " ").trim();
      return "<script" + (attrs ? " " + attrs : "") + ">\n/* inlined: " + resolved + " */\n" + js.replace(/<\/(script)/gi, "<\\/$1") + "\n</script>";
    }
  );

  return out;
}

function slugify(name) {
  const s = String(name || "").trim().replace(/\.html?$/i, "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    const code = s.charCodeAt(i);
    const asciiAlnum = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    // Keep letters and digits (including non-ASCII scripts), dashes and underscores.
    if (asciiAlnum || code > 127 || ch === "-" || ch === "_") out += ch;
    else out += "-";
  }
  out = out.replace(/-+/g, "-").replace(/^[-_.]+|[-_.]+$/g, "").slice(0, 48);
  return out;
}

function escapeHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function starterHtml(fileName) {
  const title = escapeHtml(String(fileName || "design").replace(/\.html?$/i, ""));
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    "<title>" + title + " · Canvas</title>",
    "<style>",
    "  :root {",
    "    --bg: #f6f7f9; --panel: #ffffff; --ink: #0f172a; --muted: #64748b; --line: #e2e8f0;",
    "    --accent: #4f46e5; --accent-ink: #ffffff; --soft: #eef2ff;",
    "  }",
    "  html, body { margin: 0; padding: 0; }",
    "  body { font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; background: var(--bg); color: var(--ink); min-height: 100vh; }",
    "  body.dark { --bg: #0b1120; --panel: #111827; --ink: #e5e7eb; --muted: #94a3b8; --line: #1f2937; --soft: #1e1b4b; }",
    "  .wrap { max-width: 720px; margin: 0 auto; padding: 24px 16px 32px; display: flex; flex-direction: column; gap: 16px; }",
    "  .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }",
    "  .pill { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--accent); background: var(--soft); padding: 4px 8px; border-radius: 999px; }",
    "  .ghost { font: inherit; font-size: 12px; color: var(--muted); background: transparent; border: 1px solid var(--line); border-radius: 8px; padding: 5px 10px; cursor: pointer; }",
    "  .ghost:hover { color: var(--ink); border-color: var(--muted); }",
    "  h1 { font-size: 26px; line-height: 1.2; margin: 0; letter-spacing: -0.02em; }",
    "  p.lede { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.55; }",
    "  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 16px; box-shadow: 0 1px 2px rgba(15, 23, 42, .04); }",
    "  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }",
    "  .stat { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 12px; }",
    "  .stat b { display: block; font-size: 22px; letter-spacing: -0.02em; }",
    "  .stat span { font-size: 12px; color: var(--muted); }",
    "  .actions { display: flex; flex-wrap: wrap; gap: 8px; }",
    "  .primary { font: inherit; font-size: 13px; font-weight: 600; color: var(--accent-ink); background: var(--accent); border: 0; border-radius: 9px; padding: 9px 14px; cursor: pointer; }",
    "  .primary:hover { filter: brightness(1.08); }",
    "  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; background: var(--soft); color: var(--accent); padding: 2px 5px; border-radius: 5px; }",
    "  .note { font-size: 12px; color: var(--muted); line-height: 1.5; }",
    "</style>",
    "</head>",
    "<body>",
    '  <div class="wrap">',
    '    <div class="top">',
    '      <span class="pill">Canvas ready</span>',
    '      <button class="ghost" id="theme" type="button">Toggle theme</button>',
    "    </div>",
    "    <div>",
    "      <h1>" + title + "</h1>",
    "      <p class=\"lede\">This HTML file lives in <code>.opencode/canvas</code>. Ask the agent to redesign it, and this preview updates as soon as the file is saved.</p>",
    "    </div>",
    '    <div class="grid">',
    '      <div class="stat"><b>1</b><span>design file, live preview</span></div>',
    '      <div class="stat"><b>0</b><span>build steps needed</span></div>',
    '      <div class="stat"><b>HTML</b><span>CSS and JS supported</span></div>',
    "    </div>",
    '    <div class="card">',
    '      <div class="actions">',
    '        <button class="primary" id="feedback" type="button">Send feedback to chat</button>',
    '        <button class="ghost" id="ping" type="button">Try an interaction</button>',
    "      </div>",
    '      <p class="note" id="out" style="margin-top: 10px;">Buttons can talk to the Canvas panel with <code>window.opencode.postMessage</code>. Try one.</p>',
    "    </div>",
    '    <p class="note">Replace this starter with a real screen: layout, typography and states. Keep it self-contained, or reference sibling CSS, JS and image files which the panel inlines automatically.</p>',
    "  </div>",
    "  <script>",
    "    document.getElementById('theme').addEventListener('click', function () { document.body.classList.toggle('dark'); });",
    "    document.getElementById('ping').addEventListener('click', function () { document.getElementById('out').textContent = 'Interaction works — this button runs local JavaScript inside the canvas.'; });",
    "    document.getElementById('feedback').addEventListener('click', function () {",
    "      if (window.opencode && window.opencode.postMessage) {",
    "        window.opencode.postMessage({ type: 'feedback', text: 'Starter canvas feedback: make this design specific to my product.' });",
    "      } else {",
    "        document.getElementById('out').textContent = 'Open this file in the OpenCode Canvas panel to send feedback.';",
    "      }",
    "    });",
    "  </script>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

module.exports = {
  CANVAS_DIR: CANVAS_DIR,
  dirname: dirname,
  extOf: extOf,
  mimeOf: mimeOf,
  resolvePath: resolvePath,
  isRemote: isRemote,
  bytesToBase64: bytesToBase64,
  inlineAssets: inlineAssets,
  slugify: slugify,
  starterHtml: starterHtml,
};
