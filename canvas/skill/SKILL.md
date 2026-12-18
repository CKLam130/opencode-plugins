---
name: canvas
description: >-
  Create and update UI design canvases (mockups, wireframes, design systems,
  landing pages, dashboards, components, interactive prototypes) as HTML files
  in <workspace>/.opencode/canvas/ so they preview live in OpenCode Desktop's
  Canvas side panel. Use when the user asks to design UI, mock up a screen,
  visualise an interface, iterate on visuals, or act on Canvas feedback.
---

# Canvas (OpenCode Desktop design panel)

The **Canvas** plugin in OpenCode Desktop previews HTML files stored in the
workspace folder `.opencode/canvas/` inside an isolated side-panel web view. It
exists so design work is *seen*, not just described: the user opens the Canvas
tab (or runs `/canvas`) and watches designs update live while you edit them.

## When to use

- The user asks for a UI, screen, page, component, wireframe, design system,
  landing page, dashboard, email/layout mockup, or a visual comparison of
  variants.
- The user asks to change, restyle, or iterate on an existing canvas.
- The user references Canvas feedback (a note card such as
  `Canvas: <file>` or text mentioning `.opencode/canvas/...`).

Do not create canvas files for ordinary app code or when the user only wants
text/code changes.

## Workflow

1. **Write the design file** to `.opencode/canvas/<slug>.html` (kebab-case,
   ASCII slug; keep the filename stable once chosen so the open panel keeps
   pointing at it). One screen or artifact per file; a multi-screen flow is
   several files linked by a switcher or separate tabs.
2. **Make it self-contained.** Inline `<style>` and `<script>` in the HTML.
   Relative sibling `.css`, `.js` and `<img src>` files inside the workspace are
   inlined automatically by the panel; remote `https://` assets (CDN fonts,
   icon libraries, Tailwind CDN) are allowed. Do not rely on a build step, a
   dev server, absolute local paths, or `file://` URLs.
3. **Design for the panel.** It is a resizable side panel, typically
   380–800 px wide but sometimes wider. Use responsive CSS (flex/grid,
   `clamp()`), no horizontal overflow at 360 px, and set an explicit page
   background and text colour (support `prefers-color-scheme` if it suits the
   brief). Realistic content beats lorem ipsum; give generous spacing, a clear
   type scale and coherent colour tokens.
4. **Tell the user where it is.** Say which file you wrote and that they can
   open `/canvas` (or the side-panel `+` menu → Canvas) to see it. The panel
   reloads automatically when the file is saved.
5. **Iterate in place.** On change requests, edit the same HTML file (do not
   silently rename it). Read the current file before rewriting; keep the same
   visual language unless asked to explore.

## Canvas feedback loop

The Canvas panel has a feedback field ("Add to chat") that inserts a note card
in the composer with the canvas file path. Designs can also send feedback
themselves from buttons or interactions:

```js
window.opencode && window.opencode.postMessage({ type: "feedback", text: "Make the hero shorter" });
```

Other supported messages: `{ type: "reload" }` reloads the preview, and
`{ type: "select", file: "other.html" }` switches to another canvas file.
Use these sparingly — a single "Ask for a change" / variant switcher button is
usually enough. When a feedback note arrives, treat its text as the change
request and update the referenced file.

## Useful patterns

- **Variants:** either one file with CSS variables / toggle buttons switching a
  `data-theme` attribute, or sibling files `landing-a.html`, `landing-b.html`
  plus a small selector that posts `{ type: "select", file }`.
- **Design system first:** when the task is broad, create a `design-system.html`
  showing tokens (colour, type scale, spacing, buttons, inputs, cards) and then
  build screens that reuse the same values.
- **Components & states:** show default, hover/focus, disabled, empty and
  loading states as sections on the page so the user can review behaviour.
- **Interactivity:** local JavaScript is welcome (tabs, drawers, modals,
  toggles, simple filters) — it runs inside the isolated preview.
- **No external app dependencies:** use plain HTML/CSS/JS (or a CDN). Avoid
  `npm install` and bundlers; the file must render by itself when read.

## Quick skeleton

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Screen name</title>
  <style>
    :root { --bg: #f6f7f9; --ink: #0f172a; --muted: #64748b; --accent: #4f46e5; --line: #e2e8f0; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); }
    .page { max-width: 720px; margin: 0 auto; padding: 24px 16px; display: grid; gap: 16px; }
  </style>
</head>
<body>
  <main class="page">...</main>
</body>
</html>
```

The Git companion panel (`/git`) lives in the same side panel and handles
staging, commits and history, so you can commit the canvas files like any other
change.
