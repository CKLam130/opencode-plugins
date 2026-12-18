# opencode-plugins

Two local GUI plugins for **OpenCode Desktop (Rune, v2.6.x)** — a Git source-control
panel and a Canvas design panel, modelled on Cursor's Source Control and Canvas.

No build step, no npm dependencies, no changes to `opencode.json`: each plugin is a
folder of CommonJS JavaScript plus a `plugin.toml` (Rune GUI contract `1.22`).

| Plugin | Folder | What it does |
| --- | --- | --- |
| **Git** | [`git/`](git/) | Changes, diffs, staging, commit (with generated messages), push, branch switch, history graph |
| **Canvas** | [`canvas/`](canvas/) | Live preview of HTML UI designs in the side panel, feedback to chat |

## Install

Copy (or link) the plugin folders into Rune's plugin directory, then enable them in
**Settings › Extensions › Plugins** (OpenCode asks for each plugin's capabilities the
first time it loads it):

```powershell
$plugins = Join-Path $env:APPDATA "rune-opencode.stable\plugins"
New-Item -ItemType Directory -Force $plugins | Out-Null
Copy-Item .\git, .\canvas $plugins -Recurse -Force
```

Restart OpenCode Desktop once after copying if it was already running. For a one-off
test without installing: `opencode-desktop.exe --plugin-dir G:\opencode-plugins`.

Capabilities requested:

- Git — `process` (runs the local `git` binary)
- Canvas — `embeds`, `workspace-write` (isolated web view; writes starter canvases in `.opencode/canvas/`)

## Git panel

Open it from the side-panel **+** menu, `/git`, or the command palette
**"Git: Toggle panel"**.

- **Status card** — branch, `↑ N ahead` / `↓ N behind` against the upstream, working-tree
  state (`Clean` / `N staged · M unstaged`), a one-line hint ("1 commit ahead of
  origin/main — push to publish"), **Push**, and **Fetch**.
- **Changes** — staged / unstaged groups with `+N −M` stats, stage/unstage/discard,
  unified or split inline diff for the selected file.
- **Commit box** — message editor, **Generate** (asks the current composer model, via
  `/api/experimental/generate/text`, to write a Conventional-Commit-style message from
  the diff and recent subjects), **Commit**, **Commit & Push**. A running spinner and
  inline error (with Retry) show what Generate is doing.
- **History** — commits with a lane graph drawn on the GPU canvas (`ui.canvas`), merge
  elbows, branch/tag badges; click a commit to see its diff.
- **Push** publishes a branch that has no upstream yet (`git push --set-upstream origin HEAD`).

Reads are read-only (`git status`, `diff`, `log`, `show`, a quiet `fetch` every 60 s
while the panel is visible); only clicks mutate the repository.

## Canvas panel

Open it from the side-panel **+** menu, `/canvas`, or the command palette
**"Canvas: Toggle panel"**.

- Previews every `.opencode/canvas/*.html` file in the workspace inside an isolated
  `ui.embed` surface in the side panel.
- Relative stylesheets, scripts and images are inlined into the preview (CSS `<link>`,
  `<script src>`, `<img src>`); remote `https://` assets are left alone. No dev server
  or build step is needed.
- **New canvas** writes a starter design; **Open HTML source** opens the file; **Delete**
  removes it. The preview reloads live when the file changes on disk.
- The feedback field at the bottom turns text into a chat note card
  (`Composer.AttachNote`). Designs can send feedback themselves:
  `window.opencode.postMessage({ type: "feedback", text: "…" })`, plus
  `{ type: "reload" }` and `{ type: "select", file: "other.html" }`.

Pair it with the bundled skill in [`canvas/skill/SKILL.md`](canvas/skill/SKILL.md): copy
it to `~/.config/opencode/skills/canvas/SKILL.md` and the agent will write designs to
`.opencode/canvas/` when you ask for UI mockups.

## Layout

```text
opencode-plugins/
├─ git/
│  ├─ plugin.toml        manifest (id, capabilities, stores)
│  ├─ init.js            window half: panel, command, git actions, UI
│  ├─ lib.js             pure parsers (status, numstat, log, lane layout, commit prompt)
│  └─ icons/git.svg
├─ canvas/
│  ├─ plugin.toml
│  ├─ init.js            window half: panel, embed lifecycle, feedback, file actions
│  ├─ lib.js             path resolution, asset inlining, starter template
│  ├─ icons/canvas.svg
│  └─ skill/SKILL.md     agent skill for producing canvases
└─ LICENSE
```

## Development notes

- Plain `.js` files use CommonJS (`require`, `module.exports`); only `plugin.toml`,
  `*.js`, `*.json`, `*.html`, `*.css`, `*.wgsl` and `icons/**/*.svg` are read by Rune.
- `lib.js` has no host dependencies and can be unit-tested with plain Node (`node --check`
  the plugin files too).
- Rune's headless runner is handy for visual checks without installing:
  `opencode-desktop --plugin-dir . --scene session --script events.json --snap out.png --tree tree.json`
  (a `tap` event targets an element by its accessibility key, e.g. `side-toggle`,
  `side-launch-git-git`).
- Editing an installed plugin changes its file hash, so OpenCode asks for trust again
  (or use **Reload** in Settings › Extensions › Plugins).
