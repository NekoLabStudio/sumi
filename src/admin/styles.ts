export const ADMIN_CSS = `
:root {
  color-scheme: light dark;
  --bg: #faf8f4;
  --sidebar-bg: #f3f0e9;
  --surface: #ffffff;
  --subtle: #efebe3;
  --hover: rgba(28, 25, 23, 0.045);
  --text: #1c1917;
  --text-secondary: #44403c;
  --muted: #6e675f;
  --soft: #968e85;
  --line: rgba(28, 25, 23, 0.1);
  --line-strong: rgba(28, 25, 23, 0.18);
  --accent: #9a3b26;
  --accent-hover: #7f2f1d;
  --accent-soft: rgba(154, 59, 38, 0.09);
  --ok: #286646;
  --ok-soft: rgba(40, 102, 70, 0.1);
  --warn: #9a5b13;
  --warn-soft: rgba(154, 91, 19, 0.1);
  --danger: #b42318;
  --danger-soft: rgba(180, 35, 24, 0.09);
  --radius: 9px;
  --radius-sm: 6px;
  --font-ui: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  --font-serif: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --sidebar-w: 232px;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141311;
    --sidebar-bg: #191715;
    --surface: #1e1c19;
    --subtle: #26231f;
    --hover: rgba(239, 236, 230, 0.055);
    --text: #efece6;
    --text-secondary: #cdc6bc;
    --muted: #9b948a;
    --soft: #6f6960;
    --line: rgba(239, 236, 230, 0.1);
    --line-strong: rgba(239, 236, 230, 0.18);
    --accent: #e08770;
    --accent-hover: #eba08c;
    --accent-soft: rgba(224, 135, 112, 0.14);
    --ok: #6cc997;
    --ok-soft: rgba(108, 201, 151, 0.14);
    --warn: #eab354;
    --warn-soft: rgba(234, 179, 84, 0.14);
    --danger: #f97066;
    --danger-soft: rgba(249, 112, 102, 0.14);
  }
}

*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  font: 14.5px/1.55 var(--font-ui);
  background: var(--bg);
  color: var(--text);
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }

/* App shell */
.shell {
  min-height: 100dvh;
  display: grid;
  grid-template-columns: var(--sidebar-w) minmax(0, 1fr);
}

.sidebar {
  position: sticky;
  top: 0;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--sidebar-bg);
  border-right: 1px solid var(--line);
  padding: 18px 14px 16px;
  gap: 16px;
}

.site-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 8px;
  color: var(--text);
  text-decoration: none;
  border-radius: var(--radius-sm);
}
.site-brand:hover { background: var(--hover); text-decoration: none; }
.site-brand-avatar {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  object-fit: cover;
  border: 1px solid var(--line-strong);
  flex-shrink: 0;
}
.site-brand-initial {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--subtle);
  border: 1px solid var(--line-strong);
  display: grid;
  place-items: center;
  font-family: var(--font-serif);
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  flex-shrink: 0;
}
.site-brand-name {
  font-weight: 600;
  font-size: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.write-cta {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: #fff;
  font-size: 13.5px;
  font-weight: 500;
  text-decoration: none;
  transition: background-color 120ms ease;
}
.write-cta:hover { background: var(--accent-hover); text-decoration: none; color: #fff; }
@media (prefers-color-scheme: dark) {
  .write-cta { color: #141311; }
  .write-cta:hover { color: #141311; }
}

.side-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
}
.side-nav a {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-size: 13.5px;
  font-weight: 450;
  text-decoration: none;
  transition: background-color 110ms ease, color 110ms ease;
}
.side-nav a svg { color: var(--muted); flex-shrink: 0; }
.side-nav a:hover { background: var(--hover); color: var(--text); text-decoration: none; }
.side-nav a.is-active {
  background: var(--surface);
  color: var(--text);
  font-weight: 500;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.side-nav a.is-active svg { color: var(--accent); }
.nav-pill {
  margin-left: auto;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: var(--warn-soft);
  color: var(--warn);
}

.side-footer {
  border-top: 1px solid var(--line);
  padding-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.side-footer a, .side-footer button {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  border: 0;
  background: none;
  color: var(--muted);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  text-align: left;
  text-decoration: none;
}
.side-footer a:hover, .side-footer button:hover {
  background: var(--hover);
  color: var(--text);
  text-decoration: none;
}
.side-version {
  padding: 6px 10px 0;
  font-size: 11.5px;
  color: var(--soft);
}

.mobile-bar {
  display: none;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--sidebar-bg);
}
.mobile-toggle {
  background: none;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 5px 10px;
  color: var(--text);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

/* Main workspace */
.main {
  min-width: 0;
  padding: 36px 40px 72px;
}
.workspace {
  max-width: 780px;
  margin: 0 auto;
}
.workspace.is-wide {
  max-width: 1100px;
}

.page-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 24px;
}
.page-head h1 {
  margin: 0;
  font-family: var(--font-serif);
  font-size: 1.65rem;
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.2;
}
.page-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* Setup banner (quiet reminder if onboarding was skipped) */
.setup-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px;
  margin-bottom: 22px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--surface);
  font-size: 13.5px;
}

/* Tabs */
.tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 18px;
}
.tabs a, .tabs button {
  position: relative;
  padding: 8px 12px;
  border: 0;
  background: none;
  color: var(--muted);
  font: inherit;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  text-decoration: none;
}
.tabs a:hover, .tabs button:hover { color: var(--text); text-decoration: none; }
.tabs a.is-active, .tabs button.is-active { color: var(--text); }
.tabs a.is-active::after, .tabs button.is-active::after {
  content: "";
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: -1px;
  height: 2px;
  background: var(--accent);
}

/* Lists (border-separated rows directly on canvas; no card wrapper) */
.entry-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.entry-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 0;
  border-bottom: 1px solid var(--line);
}
.entry-row:last-child { border-bottom: 0; }
.entry-main { min-width: 0; flex: 1; }
.entry-title-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.entry-title {
  color: var(--text);
  font-weight: 500;
  font-size: 15px;
  text-decoration: none;
}
.entry-note { max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.entry-title:hover { color: var(--accent); text-decoration: none; }
.entry-meta {
  margin-top: 3px;
  font-size: 12.5px;
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
}
.entry-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

/* Exception badges (only for draft, scheduled, pending, failed) */
.badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  background: var(--subtle);
  color: var(--muted);
}
.badge-warn { background: var(--warn-soft); color: var(--warn); }
.badge-danger { background: var(--danger-soft); color: var(--danger); }

/* Cards (used ONLY to separate distinct setting groups on a multi-group screen, never nested) */
.panel {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 22px 24px;
  margin-bottom: 20px;
}
.panel h2 {
  margin: 0 0 16px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}
.panel-head h2 { margin: 0; }
.panel-rows {
  margin-top: 12px;
  border-top: 1px solid var(--line);
}
.panel-row {
  padding: 12px 0;
  border-bottom: 1px solid var(--line);
}
.panel-row:last-child { border-bottom: 0; padding-bottom: 0; }
.panel-row > summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.panel-row > summary::-webkit-details-marker { display: none; }
.panel-row-body {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}

/* Form controls */
.field { margin-bottom: 15px; }
.field:last-child { margin-bottom: 0; }
.field-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 14px;
}
label {
  display: block;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: 5px;
}
.hint {
  margin-top: 4px;
  font-size: 12.5px;
  color: var(--muted);
}
input[type="text"],
input[type="url"],
input[type="password"],
input[type="datetime-local"],
input[type="number"],
select,
textarea {
  width: 100%;
  padding: 8px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: var(--bg);
  color: var(--text);
  font: inherit;
  font-size: 14px;
  transition: border-color 110ms ease;
}
input:focus, select:focus, textarea:focus {
  outline: none;
  border-color: var(--accent);
}
input[type="color"] {
  width: 44px;
  height: 36px;
  padding: 3px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: var(--bg);
  cursor: pointer;
}
textarea {
  min-height: 140px;
  resize: vertical;
  font-family: var(--font-mono);
  font-size: 13.5px;
  line-height: 1.65;
}

/* Toggle switch */
.toggle-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 13px 0;
  border-bottom: 1px solid var(--line);
}
.toggle-row:first-child { padding-top: 2px; }
.toggle-row:last-child { border-bottom: 0; padding-bottom: 2px; }
.toggle-title { font-weight: 500; font-size: 14px; color: var(--text); }
.toggle-desc { font-size: 13px; color: var(--muted); margin-top: 2px; }
.switch {
  appearance: none;
  -webkit-appearance: none;
  width: 38px;
  height: 22px;
  border-radius: 999px;
  background: var(--line-strong);
  position: relative;
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 140ms ease;
  margin-top: 2px;
}
.switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
  transition: transform 140ms ease;
}
.switch:checked { background: var(--accent); }
.switch:checked::after { transform: translateX(16px); }

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 13px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  text-decoration: none;
  transition: background-color 110ms ease, border-color 110ms ease;
}
.btn:hover { background: var(--subtle); text-decoration: none; }
.btn:disabled { opacity: 0.55; cursor: default; }
.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.btn-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); color: #fff; }
@media (prefers-color-scheme: dark) {
  .btn-primary { color: #141311; }
  .btn-primary:hover { color: #141311; }
}
.btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--muted);
}
.btn-ghost:hover { background: var(--hover); color: var(--text); }
.btn-danger { color: var(--danger); }
.btn-danger:hover { background: var(--danger-soft); border-color: transparent; }
.btn-sm { padding: 4px 9px; font-size: 12.5px; }

/* Theme preview cards */
.theme-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 14px;
}
.theme-card {
  display: flex;
  flex-direction: column;
  text-align: left;
  padding: 0;
  border: 1.5px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface);
  overflow: hidden;
  cursor: pointer;
  transition: border-color 120ms ease;
}
.theme-card:hover { border-color: var(--line-strong); }
.theme-card.is-selected { border-color: var(--accent); }
.theme-preview {
  height: 112px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.theme-preview-editorial {
  background: #f9f6f0;
  color: #1b1814;
  border-top: 3px solid var(--preview-accent, #9a3b26);
  font-family: var(--font-serif);
}
.theme-preview-minimal {
  background: #ffffff;
  color: #18181b;
  font-family: var(--font-ui);
}
.theme-preview-broadsheet {
  background: #f6f2e9;
  color: #171512;
  font-family: var(--font-serif);
  align-items: center;
}
.theme-preview-broadsheet .tp-head {
  width: 100%;
  text-align: center;
  padding-bottom: 5px;
  border-bottom: 3px double rgba(23, 21, 18, 0.35);
}
.theme-preview-folio {
  background: #f7f7f5;
  color: #16181a;
  font-family: var(--font-ui);
}
.theme-preview-notebook {
  background: #f4f6f1;
  color: #18211b;
  font-family: var(--font-ui);
}
.theme-preview-terminal {
  background: #f3f2ed;
  color: #1c1b18;
  border-top: 2px solid #b45309;
  font-family: var(--font-mono);
}
.theme-preview-nocturne {
  background: #111013;
  color: #ece6dc;
  border-top: 2px solid #c8a25a;
  font-family: var(--font-serif);
}
.theme-preview-zine {
  background: #f5f4ef;
  color: #141413;
  border-top: 4px solid #d94826;
  font-family: var(--font-ui);
}
.theme-preview-zine .tp-head {
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: -0.02em;
}
.theme-preview-custom {
  background: var(--subtle);
  color: var(--text);
}
.tp-cols {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  width: 100%;
  margin-top: 4px;
  flex: 1;
}
.tp-col {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.tp-col-ruled {
  padding-right: 8px;
  border-right: 1px solid rgba(23, 21, 18, 0.16);
}
.tp-plate {
  border-radius: 3px;
  background: currentColor;
  opacity: 0.12;
  height: 40px;
  border: 1px solid rgba(22, 24, 26, 0.14);
}
.tp-rail-wrap {
  display: grid;
  grid-template-columns: 34% 1fr;
  gap: 10px;
  flex: 1;
}
.tp-rail {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-right: 8px;
  border-right: 1px dashed rgba(24, 33, 27, 0.25);
}
.tp-salon-card {
  margin-top: 4px;
  padding: 8px;
  border-radius: 6px;
  background: #19181d;
  border: 1px solid rgba(200, 162, 90, 0.3);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.tp-zine-card {
  margin-top: 4px;
  padding: 7px 8px;
  border-radius: 3px;
  background: #ffffff;
  border: 1.5px solid #141413;
  box-shadow: 3px 3px 0 #141413;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.tp-head { font-size: 13px; font-weight: 600; }
.tp-line { height: 6px; border-radius: 3px; background: currentColor; opacity: 0.14; width: 82%; }
.tp-line.short { width: 54%; }
.theme-card-meta { padding: 12px 14px; }
.theme-card-name { font-size: 14px; font-weight: 500; color: var(--text); }
.theme-card-desc { font-size: 12.5px; color: var(--muted); margin-top: 2px; }

/* Media grid */
.dropzone {
  border: 1.5px dashed var(--line-strong);
  border-radius: var(--radius);
  padding: 24px;
  text-align: center;
  background: var(--surface);
  margin-bottom: 22px;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.dropzone.is-dragover { border-color: var(--accent); background: var(--accent-soft); }
.media-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 14px;
}
.media-tile {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.media-thumb {
  aspect-ratio: 4 / 3;
  background: var(--subtle);
  display: grid;
  place-items: center;
  overflow: hidden;
}
.media-thumb img, .media-thumb video {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.media-info {
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.media-name {
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.media-sub { font-size: 11.5px; color: var(--muted); }
.media-actions { display: flex; gap: 6px; }

/* Editor layout */
.editor-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 290px;
  gap: 24px;
  align-items: start;
}
.editor-grid.is-split {
  grid-template-columns: minmax(0, 1fr) 260px;
}
.editor-shell.is-focus .editor-grid {
  grid-template-columns: minmax(0, 1fr);
  max-width: 780px;
  margin: 0 auto;
}
.editor-shell.is-focus .editor-grid.is-split {
  max-width: 1120px;
}
.editor-shell.is-focus .editor-inspector {
  display: none;
}
.editor-title-input {
  width: 100%;
  border: 0 !important;
  background: transparent !important;
  padding: 4px 0 12px !important;
  font-family: var(--font-serif) !important;
  font-size: 1.95rem !important;
  font-weight: 600;
  letter-spacing: -0.022em;
  line-height: 1.22;
  color: var(--text);
}
.editor-title-input:focus { outline: none; }
.editor-title-input::placeholder { color: var(--soft); }
.editor-surface {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface);
  overflow: hidden;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.editor-surface.is-dragover {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.editor-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
  background: var(--subtle);
}
.editor-tb-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
}
.editor-tb-sep {
  width: 1px;
  height: 18px;
  background: var(--line-strong);
  margin: 0 4px;
}
.editor-tb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 30px;
  height: 28px;
  padding: 0 7px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 110ms ease, color 110ms ease;
}
.editor-tb-btn:hover {
  background: var(--hover);
  color: var(--text);
}
.editor-tb-btn.is-active {
  background: var(--surface);
  color: var(--accent);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.editor-mode-pills {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 7px;
  background: var(--hover);
  gap: 2px;
}
.editor-mode-pills button {
  border: 0;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 4px 9px;
  border-radius: 5px;
  cursor: pointer;
}
.editor-mode-pills button.is-active {
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.editor-panes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.editor-panes.is-split {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}
.editor-body-input {
  width: 100%;
  min-height: 460px;
  border: 0 !important;
  border-radius: 0 !important;
  background: transparent !important;
  padding: 20px 22px !important;
  font-family: var(--font-mono);
  font-size: 14px;
  line-height: 1.78;
  color: var(--text);
  resize: none;
  outline: none;
}
.editor-panes.is-split .editor-body-input {
  border-right: 1px solid var(--line) !important;
  height: 540px;
  min-height: 540px;
  overflow-y: auto;
}
.editor-preview {
  min-height: 460px;
  border: 0;
  background: var(--surface);
  padding: 22px 26px;
  font-family: var(--font-serif);
  font-size: 16.5px;
  line-height: 1.75;
  color: var(--text);
  overflow-wrap: anywhere;
}
.editor-panes.is-split .editor-preview {
  height: 540px;
  min-height: 540px;
  overflow-y: auto;
}
.editor-preview > :first-child { margin-top: 0; }
.editor-preview h1, .editor-preview h2, .editor-preview h3 {
  font-family: var(--font-serif);
  margin: 1.3em 0 0.45em;
  line-height: 1.25;
}
.editor-preview blockquote {
  margin: 1.2em 0;
  padding: 10px 16px;
  border-left: 3px solid var(--accent);
  background: var(--subtle);
  color: var(--text-secondary);
  font-style: italic;
}
.editor-preview pre {
  margin: 1.2em 0;
  padding: 14px 16px;
  background: var(--subtle);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.55;
}
.editor-preview :not(pre) > code {
  font-family: var(--font-mono);
  font-size: 0.86em;
  padding: 2px 5px;
  background: var(--subtle);
  border-radius: 4px;
}
.editor-preview img, .editor-preview video { max-width: 100%; border-radius: 6px; margin: 12px 0; }
.editor-preview ul, .editor-preview ol { padding-left: 22px; }
.editor-preview hr { border: 0; border-top: 1px solid var(--line-strong); margin: 24px 0; }
.editor-statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  padding: 8px 14px;
  border-top: 1px solid var(--line);
  background: var(--subtle);
  font-size: 12px;
  color: var(--muted);
}
.editor-restore-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 14px;
  margin-bottom: 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  font-size: 13px;
}
.attach-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  margin-top: 8px;
  background: var(--subtle);
}
.attach-card-top {
  display: flex;
  align-items: center;
  gap: 8px;
}
.attach-thumb {
  width: 40px;
  height: 40px;
  border-radius: 4px;
  object-fit: cover;
  border: 1px solid var(--line);
  flex-shrink: 0;
  background: var(--surface);
}
.attach-name {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.attach-alt {
  width: 100%;
  font-size: 12px !important;
  padding: 5px 8px !important;
}
.attach-actions {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
}
@media (max-width: 980px) {
  .editor-grid,
  .editor-grid.is-split {
    grid-template-columns: 1fr;
  }
  .editor-panes.is-split {
    grid-template-columns: 1fr;
  }
  .editor-panes.is-split .editor-body-input {
    border-right: 0 !important;
    border-bottom: 1px solid var(--line) !important;
    height: 300px;
    min-height: 300px;
  }
  .editor-panes.is-split .editor-preview {
    height: auto;
    min-height: 240px;
  }
}
.inspector-group {
  border-top: 1px solid var(--line);
  padding: 14px 0;
}
.inspector-group:first-child { border-top: 0; padding-top: 0; }
.attach-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  margin-top: 6px;
  font-size: 12.5px;
  background: var(--surface);
}
.attach-chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cat-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.cat-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-secondary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
}
.cat-pill:hover { border-color: var(--accent); color: var(--text); }
.cat-pill.is-selected {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 500;
}
.cat-pill-rm {
  border: 0;
  background: none;
  color: var(--muted);
  font: inherit;
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
}
.cat-pill-rm:hover { color: var(--danger); }

/* Code / mono box */
.code-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  background: var(--subtle);
  border: 1px solid var(--line);
  font-family: var(--font-mono);
  font-size: 12.5px;
  word-break: break-all;
}

/* Secret status dots */
.status-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
  margin-top: 12px;
}
.status-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  font-size: 12.5px;
}

/* Onboarding layout */
.onboard-wrap {
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 44px 20px 64px;
}
.onboard-card {
  width: min(560px, 100%);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 30px 32px;
}
.step-dots {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 22px;
  font-size: 12.5px;
  color: var(--muted);
}
.step-dot {
  width: 22px;
  height: 4px;
  border-radius: 999px;
  background: var(--line-strong);
  transition: background-color 140ms ease;
}
.step-dot.is-active, .step-dot.is-done { background: var(--accent); }
.onboard-title {
  margin: 0 0 18px;
  font-family: var(--font-serif);
  font-size: 1.55rem;
  font-weight: 600;
  letter-spacing: -0.02em;
}
.onboard-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 24px;
  padding-top: 18px;
  border-top: 1px solid var(--line);
}
.step-pane { display: none; }
.step-pane.is-active { display: block; }
.sub-config {
  margin: 8px 0 4px;
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: var(--bg);
  border: 1px solid var(--line);
}

/* Toast */
.toast {
  position: fixed;
  right: 22px;
  bottom: 22px;
  padding: 9px 14px;
  border-radius: var(--radius-sm);
  background: var(--text);
  color: var(--bg);
  font-size: 13px;
  font-weight: 500;
  opacity: 0;
  transform: translateY(6px);
  pointer-events: none;
  transition: opacity 160ms ease, transform 160ms ease;
  z-index: 50;
}
.toast.is-visible { opacity: 1; transform: translateY(0); }

.admin-dialog {
  border: 1px solid var(--line-strong);
  border-radius: 12px;
  background: var(--surface);
  color: var(--text);
  padding: 22px 24px;
  width: min(440px, 92vw);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.28);
}
.admin-dialog::backdrop { background: rgba(0, 0, 0, 0.48); }
.admin-dialog h3 { margin: 0 0 8px; font-family: var(--font-serif); font-size: 1.2rem; }

.empty-state {
  padding: 40px 0;
  color: var(--muted);
  font-size: 14px;
}
.muted { color: var(--muted); font-size: 13px; }
.mono { font-family: var(--font-mono); font-size: 12.5px; }

@media (max-width: 860px) {
  .shell { grid-template-columns: 1fr; }
  .mobile-bar { display: flex; }
  .sidebar {
    display: none;
    position: static;
    height: auto;
    border-right: 0;
    border-bottom: 1px solid var(--line);
  }
  .sidebar.is-open { display: flex; }
  .main { padding: 24px 18px 56px; }
  .editor-grid { grid-template-columns: 1fr; }
  .onboard-card { padding: 24px 20px; }
}
`;
