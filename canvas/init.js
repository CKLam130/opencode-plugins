// Canvas panel for OpenCode Desktop (Rune GUI plugin, contract 1.22).
// Previews HTML UI designs stored in <workspace>/.opencode/canvas inside an
// isolated side-panel embed, reloads them live as files change, and sends
// feedback notes from the panel (or from buttons inside the design) to chat.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const lib = require("./lib.js");

const PANEL_ID = "canvas";
const CANVAS_DIR = lib.CANVAS_DIR;

module.exports = plugin.defineWindow((ctx) => {
  const Workspace = ctx.GetService("Workspace");
  const Embeds = ctx.GetService("Embeds");
  const Layout = ctx.GetService("Layout");
  const Dialog = ctx.GetService("Dialog");
  const Toast = ctx.GetService("Toast");
  const Composer = ctx.GetService("Composer");
  const Store = ctx.GetService("Store");

  const changed = ctx.CreateSignal();
  const noteEditor = ctx.CreateEditor("");
  const selectedStore = Store.SessionValue("selected", "");

  let current = null; // { sessionId, directory, width, height, active }
  let lastSession = "";
  let lastDirectory = "";
  let files = []; // [{ name, path, size, modified }]
  let selectedName = "";
  let embedId = "";
  let embedFor = "";
  let stamp = "";
  let loading = false;
  let error = "";
  let loadToken = 0;
  let syncBusy = false;
  let pendingSync = false;
  let fileDebounce = 0;

  noteEditor.Changed.Connect(() => changed.Fire());

  ctx.Disposing.Connect(() => {
    loadToken++;
    if (embedId) {
      try { Embeds.Close(embedId); } catch (e) { /* already closed */ }
      embedId = "";
    }
  });

  Embeds.Changed.Connect((id) => {
    if (id === embedId) changed.Fire();
  });

  Embeds.Message.Connect((id, payload) => {
    if (id !== embedId || !current) return;
    if (typeof payload === "string") {
      const text = payload.trim();
      if (text === "reload") { loadSelected(); return; }
      if (text) attachText(text);
      return;
    }
    if (payload && typeof payload === "object") {
      const type = String(payload.type || "");
      if (type === "reload") {
        loadSelected();
      } else if (type === "select" && payload.file) {
        const name = String(payload.file);
        if (files.some((f) => f.name === name) && name !== selectedName) {
          selectFile(name);
        }
      } else if (typeof payload.text === "string" && (type === "feedback" || type === "note" || type === "prompt" || type === "")) {
        attachText(payload.text);
      }
    }
  });

  Workspace.FileChanged.Connect((path) => {
    if (!current) return;
    if (path && path.indexOf(CANVAS_DIR) !== 0) return;
    fileDebounce++;
    const token = fileDebounce;
    task.delay(0.3, () => {
      if (token === fileDebounce) sync(false);
      else pendingSync = true;
    });
  });

  // ----------------------------------------------------------------- helpers

  function closeEmbed() {
    loadToken++;
    if (embedId) {
      try { Embeds.Close(embedId); } catch (e) { /* already closed */ }
    }
    embedId = "";
    embedFor = "";
    stamp = "";
  }

  function resetSession() {
    selectedName = "";
    files = [];
    error = "";
    loading = false;
    pendingSync = false;
    closeEmbed();
    changed.Fire();
  }

  async function refreshFiles() {
    let entries = [];
    try {
      entries = await Workspace.ListDirAsync(CANVAS_DIR);
    } catch (e) {
      entries = [];
    }
    const next = [];
    for (let i = 0; i < (entries || []).length; i++) {
      const e = entries[i];
      if (!e || e.isDir) continue;
      if (!/\.html?$/i.test(e.name)) continue;
      next.push({
        name: e.name,
        path: e.path || (CANVAS_DIR + "/" + e.name),
        size: e.size || 0,
        modified: e.modified || 0,
      });
    }
    next.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    files = next;
  }

  async function sync(force) {
    const cur = current;
    if (!cur || !cur.directory) return;
    if (syncBusy) {
      pendingSync = true;
      return;
    }
    syncBusy = true;
    try {
      await refreshFiles();
      const stored = selectedStore.Get(cur.sessionId) || "";
      let want = selectedName;
      if (!want || !files.some((f) => f.name === want)) {
        want = files.some((f) => f.name === stored) ? stored : (files.length ? files[0].name : "");
      }
      if (!want) {
        selectedName = "";
        error = "";
        loading = false;
        closeEmbed();
      } else {
        const changedSelection = want !== selectedName;
        selectedName = want;
        if (selectedStore.Get(cur.sessionId) !== want) selectedStore.Set(cur.sessionId, want);
        const file = files.find((f) => f.name === selectedName);
        const nextStamp = file ? file.modified + ":" + file.size : "";
        if (force || changedSelection || !embedId || nextStamp !== stamp) {
          await loadSelected();
        }
      }
    } finally {
      syncBusy = false;
      changed.Fire();
      if (pendingSync) {
        pendingSync = false;
        task.defer(() => { sync(false); });
      }
    }
  }

  async function loadSelected() {
    const cur = current;
    const name = selectedName;
    if (!cur || !name) return;
    const token = ++loadToken;
    const file = files.find((f) => f.name === name);
    const nextStamp = file ? file.modified + ":" + file.size : "";
    loading = true;
    error = "";
    changed.Fire();
    try {
      const rel = CANVAS_DIR + "/" + name;
      const rd = await Workspace.ReadFileAsync(rel);
      if (token !== loadToken) return;
      if (!rd || typeof rd.text !== "string") {
        throw new Error((rd && rd.error) || "Unable to read " + rel);
      }
      let html = rd.text;
      try {
        html = await lib.inlineAssets(html, rel, Workspace);
      } catch (e) { /* preview the raw HTML when inlining fails */ }
      if (token !== loadToken) return;
      if (!Embeds.Available()) throw new Error("The embedded preview engine is not available on this build.");
      const id = await Embeds.CreateAsync({ html: html, title: name, backgroundColor: "bg-base" });
      if (token !== loadToken) {
        try { Embeds.Close(id); } catch (e) { /* ignore */ }
        return;
      }
      const old = embedId;
      embedId = id;
      embedFor = name + "@" + nextStamp;
      stamp = nextStamp;
      loading = false;
      if (old && old !== id) {
        try { Embeds.Close(old); } catch (e) { /* ignore */ }
      }
    } catch (e) {
      if (token !== loadToken) return;
      loading = false;
      error = String((e && e.message) || e);
      closeEmbed();
    }
    changed.Fire();
  }

  function selectFile(name) {
    if (!current || !name || name === selectedName) return;
    selectedName = name;
    selectedStore.Set(current.sessionId, name);
    changed.Fire();
    loadSelected();
  }

  function attachText(text) {
    const t = String(text == null ? "" : text).trim();
    if (!t) return false;
    let active = false;
    try { active = Composer.Active(); } catch (e) { active = false; }
    if (!active) {
      noteEditor.SetText(t);
      Toast.Info("Canvas feedback received", "Open a chat session to send it.");
      return true;
    }
    try {
      const id = Composer.AttachNote({
        title: "Canvas: " + (selectedName || "design"),
        text: t + "\n\n(Canvas file: " + CANVAS_DIR + "/" + (selectedName || "design") + ")",
      });
      if (!id) throw new Error("The composer did not accept the note.");
      Toast.Info("Added to the chat composer", "Review the note and press Enter to send.");
      return true;
    } catch (e) {
      Toast.Error("Canvas", String((e && e.message) || e));
      return false;
    }
  }

  async function createDesign() {
    const cur = current;
    if (!cur) return;
    let raw = "";
    try {
      raw = await Dialog.PromptAsync({
        title: "New canvas",
        body: "Name for the new design. It is saved as an HTML file in " + CANVAS_DIR + ".",
        initial: "design",
        placeholder: "landing-page",
        confirmLabel: "Create",
      });
    } catch (e) { raw = ""; }
    if (!raw) return;
    const slug = lib.slugify(raw);
    if (!slug) {
      Toast.Error("Invalid canvas name", "Use letters, numbers, spaces or dashes.");
      return;
    }
    const fileName = slug + ".html";
    if (files.some((f) => f.name === fileName)) {
      Toast.Info("Canvas already exists", fileName);
      selectFile(fileName);
      return;
    }
    const rel = CANVAS_DIR + "/" + fileName;
    loading = true;
    error = "";
    changed.Fire();
    let wr;
    try {
      wr = await Workspace.WriteFileAsync(rel, lib.starterHtml(fileName), { createDirs: true });
    } catch (e) {
      wr = { ok: false, error: String((e && e.message) || e) };
    }
    loading = false;
    if (!wr || !wr.ok) {
      error = (wr && wr.error) || ("Unable to write " + rel);
      Toast.Error("Canvas", error);
      changed.Fire();
      return;
    }
    selectedName = fileName;
    selectedStore.Set(cur.sessionId, fileName);
    changed.Fire();
    await sync(true);
  }

  async function deleteSelected() {
    const cur = current;
    if (!cur || !selectedName) return;
    const name = selectedName;
    let ok = false;
    try {
      ok = await Dialog.ConfirmAsync({
        title: 'Delete "' + name + '"?',
        body: "The HTML file is removed from " + CANVAS_DIR + ". This cannot be undone.",
        confirmLabel: "Delete",
        destructive: true,
      });
    } catch (e) { ok = false; }
    if (!ok) return;
    const rel = CANVAS_DIR + "/" + name;
    let res;
    try { res = await Workspace.DeleteFileAsync(rel); } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
    if (!res || !res.ok) {
      Toast.Error("Canvas", (res && res.error) || ("Unable to delete " + rel));
      return;
    }
    selectedName = "";
    selectedStore.Set(cur.sessionId, "");
    closeEmbed();
    error = "";
    loading = false;
    changed.Fire();
    await sync(true);
  }

  function embedStateKey() {
    if (!embedId) return "";
    try {
      const st = Embeds.State(embedId);
      return [st.status, st.loading ? "1" : "0", st.error || ""].join(":");
    } catch (e) {
      return "";
    }
  }

  // --------------------------------------------------------------------- UI

  function buildHeader(view) {
    const options = files.map((f) => ({ value: f.name, label: f.name }));
    return ui.frame({
      direction: "row",
      w: "full",
      px: 10,
      py: 6,
      gap: 6,
      align: "center",
      borderSides: [0, 0, 1, 0],
      border: "border-weak",
    }, [
      ui.icon("photo", { size: 14, color: "icon-weak" }),
      ui.select({
        key: "canvas-select",
        value: selectedName,
        placeholder: files.length ? "Select canvas" : "No canvases yet",
        options: options,
        disabled: files.length === 0,
        grow: 1,
        minW: 0,
        onChange: view.Handler((ev) => {
          if (ev && ev.value) selectFile(ev.value);
        }),
      }),
      ui.iconButton({
        key: "new",
        icon: "plus",
        label: "New canvas",
        size: "small",
        variant: "ghost",
        disabled: loading,
        onPress: view.Handler(() => { createDesign(); }),
      }),
      ui.iconButton({
        key: "reload",
        icon: "refresh",
        label: "Reload canvas",
        size: "small",
        variant: "ghost",
        disabled: loading || !selectedName,
        onPress: view.Handler(() => { loadSelected(); }),
      }),
      ui.iconButton({
        key: "source",
        icon: "open-file",
        label: "Open HTML source",
        size: "small",
        variant: "ghost",
        disabled: !selectedName,
        onPress: view.Handler(() => {
          if (current && selectedName) Workspace.OpenFile(current.sessionId, CANVAS_DIR + "/" + selectedName);
        }),
      }),
      ui.iconButton({
        key: "delete",
        icon: "trash",
        label: "Delete canvas",
        size: "small",
        variant: "ghost",
        color: "status-danger",
        disabled: loading || !selectedName,
        onPress: view.Handler(() => { deleteSelected(); }),
      }),
    ]);
  }

  function buildEmpty(view) {
    return ui.col({ key: "empty", w: "full", grow: 1, center: true, pad: 24, gap: 8 }, [
      ui.icon("outline-photo", { size: 30, color: "icon-weaker" }),
      ui.text("No canvases yet", { size: 14, weight: "semibold", color: "text-strong" }),
      ui.text(
        "Ask the agent to design a screen or landing page, or create a starter canvas. Each design is an HTML file in " + CANVAS_DIR + " and previews here live.",
        { size: 12, color: "text-weak", textAlign: "center", wrap: true, maxW: 360 }
      ),
      ui.row({ key: "empty-actions", gap: 8, mt: 4 }, [
        ui.button({
          key: "empty-new",
          text: "New canvas",
          icon: "plus",
          variant: "primary",
          size: "small",
          disabled: loading,
          onPress: view.Handler(() => { createDesign(); }),
        }),
        ui.button({
          key: "empty-reload",
          text: "Reload",
          icon: "refresh",
          variant: "outline",
          size: "small",
          onPress: view.Handler(() => { sync(true); }),
        }),
      ]),
    ]);
  }

  function buildContent(view) {
    if (error) {
      return ui.col({ key: "error", w: "full", grow: 1, center: true, pad: 24, gap: 8 }, [
        ui.icon("circle-x", { size: 24, color: "status-danger" }),
        ui.text("Couldn't load this canvas", { size: 13, weight: "semibold", color: "text-strong" }),
        ui.text(error, { size: 12, color: "text-weak", wrap: true, textAlign: "center", maxW: 380 }),
        ui.button({
          key: "retry",
          text: "Try again",
          icon: "refresh",
          variant: "outline",
          size: "small",
          disabled: loading,
          onPress: view.Handler(() => { loadSelected(); }),
        }),
      ]);
    }
    if (!files.length && !loading) return buildEmpty(view);
    if (embedId) {
      const children = [];
      if (loading) {
        children.push(ui.row({ key: "updating", w: "full", px: 10, py: 4, gap: 6, align: "center", fill: "bg-weak" }, [
          ui.loader({ size: 12 }),
          ui.text("Updating preview…", { size: 11, color: "text-weak" }),
        ]));
      }
      children.push(ui.embed({
        key: "embed",
        embed: embedId,
        w: "full",
        grow: 1,
        shrink: true,
        minH: 0,
        radius: 0,
        label: "Canvas preview",
      }));
      return ui.col({ key: "preview", w: "full", grow: 1, minH: 0, gap: 0 }, children);
    }
    return ui.col({ key: "loading", w: "full", grow: 1, center: true, gap: 8 }, [
      ui.loader({ size: 16 }),
      ui.text(loading ? "Loading canvas…" : "Select a canvas", { size: 12, color: "text-weak" }),
    ]);
  }

  function buildFeedback(view, composerActive) {
    const hasText = noteEditor.Text().trim().length > 0;
    return ui.frame({
      key: "feedback",
      direction: "col",
      w: "full",
      gap: 6,
      px: 10,
      py: 8,
      fill: "surface-1",
      borderSides: [1, 0, 0, 0],
      border: "border-weak",
    }, [
      ui.row({ key: "feedback-row", w: "full", gap: 6, align: "end" }, [
        ui.field({
          key: "feedback-field",
          editor: noteEditor,
          placeholder: files.length ? "Describe changes for this design…" : "Open or create a canvas first…",
          multiline: true,
          disabled: !files.length,
          grow: 1,
          minW: 0,
          maxH: 96,
          onSubmit: view.Handler(() => {
            if (files.length && attachText(noteEditor.Text())) noteEditor.SetText("");
          }),
        }),
        ui.button({
          key: "add-to-chat",
          text: "Add to chat",
          icon: "comment",
          variant: "outline",
          size: "small",
          disabled: !composerActive || !hasText || !files.length,
          help: composerActive ? "Attach this note to the chat composer" : "Open a session chat to attach feedback",
          onPress: view.Handler(() => {
            if (attachText(noteEditor.Text())) noteEditor.SetText("");
          }),
        }),
      ]),
      ui.text(
        composerActive
          ? "Feedback is attached as a note card in the composer — review it and press Enter there to send."
          : "Open a session chat to send feedback on this canvas.",
        { size: 11, color: "text-weaker", wrap: true }
      ),
    ]);
  }

  function buildPanel(view, props, composerActive) {
    return ui.frame({ direction: "col", w: "full", h: "full", fill: "bg-base", gap: 0, minH: 0 }, [
      buildHeader(view),
      buildContent(view),
      buildFeedback(view, composerActive),
    ]);
  }

  // ------------------------------------------------------------- panel setup

  ctx.AddPanel({
    id: PANEL_ID,
    title: "Canvas",
    description: "Preview UI designs and send feedback to chat",
    icon: "canvas:canvas",
    order: 31,
    width: 520,
    render: (view, props) => {
      const newSession = props.sessionId !== lastSession;
      if (newSession) {
        lastSession = props.sessionId;
        lastDirectory = "";
        task.defer(() => { resetSession(); });
      }
      current = {
        sessionId: props.sessionId,
        directory: props.directory,
        width: props.width,
        height: props.height,
        active: props.active,
      };
      if (props.directory && props.directory !== lastDirectory) {
        lastDirectory = props.directory;
        task.defer(() => { sync(true); });
      }
      let composerActive = false;
      try { composerActive = Composer.Active(); } catch (e) { composerActive = false; }
      const version = [
        changed.Version(),
        noteEditor.Version(),
        props.sessionId,
        props.directory,
        props.width,
        props.height,
        props.active,
        loading,
        error,
        selectedName,
        files.length,
        embedId,
        embedStateKey(),
        composerActive,
      ].join("|");
      return view.Memo("canvas-panel", version, () => buildPanel(view, props, composerActive));
    },
    onFocus: () => {
      sync(false);
    },
  });

  ctx.AddCommand({
    id: "open",
    title: "Canvas: Toggle panel",
    description: "Preview UI designs and send feedback to chat",
    keywords: "canvas design ui mockup prototype html preview wireframe",
    slash: { name: "canvas" },
    requiresSession: true,
    run: () => {
      Layout.TogglePanel(PANEL_ID);
    },
  });

  // Poll while the Canvas panel is visible so saves from the agent show up
  // even when the workspace watcher is quiet or misses a change.
  task.spawn(async () => {
    while (true) {
      await task.wait(1.2);
      if (!current || !current.sessionId) continue;
      let state = "closed";
      try {
        state = Layout.PanelState(PANEL_ID, current.sessionId);
      } catch (e) {
        continue;
      }
      if (state !== "visible") continue;
      await sync(false);
    }
  });

  ctx.FocusChanged.Connect((focused) => {
    if (focused && current && current.directory) sync(false);
  });
});
