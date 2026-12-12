import type { AppContext } from "../core/context.js";
import { getSiteSettings } from "../db/site.js";
import {
  appendMissingPhotosToMarkdown,
  appendMissingVideosToMarkdown,
  getPostById,
  type PostRecord,
} from "../db/posts.js";
import { listAllWebmentions } from "../webmentions/db.js";
import { resolveAdminAuth } from "../auth/middleware.js";
import { escapeHtml, renderAdminShell } from "./shell.js";
import { jsonForHtmlScript } from "../content/safe-html.js";

function toLocalDatetimeValue(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export async function handleAdminEditor(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAdminAuth(c);
  if (!auth) {
    return c.redirect(`/admin/login?returnTo=${encodeURIComponent(new URL(c.req.url).pathname)}`);
  }

  const origin = new URL(c.req.url).origin;
  const editId = c.req.param("id");
  const defaultKind = c.req.query("kind") === "page" ? "page" : "post";

  const [site, existingPost, pendingWm] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    editId ? getPostById(runtime.db, editId) : Promise.resolve<PostRecord | null>(null),
    listAllWebmentions(runtime.db, "pending"),
  ]);

  if (editId && !existingPost) {
    return c.redirect("/admin");
  }

  const post = existingPost;
  const kind = post?.kind ?? defaultKind;
  const isEdit = Boolean(post);
  const mediaEnabled = Boolean(runtime.media);

  const initialPhotos = post?.photos ?? [];
  const initialVideos = post?.videos ?? [];
  const initialMarkdown = post
    ? appendMissingVideosToMarkdown(
        appendMissingPhotosToMarkdown(post.markdown, initialPhotos),
        initialVideos,
        post.poster
      )
    : "";
  const initialCategories = post?.categories ?? [];
  const availableCategories: string[] = [];
  const seenCats = new Set<string>();
  for (const cat of [...site.categories, ...initialCategories]) {
    const trimmed = cat.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seenCats.has(key)) continue;
    seenCats.add(key);
    availableCategories.push(trimmed);
  }
  const hasCategories = availableCategories.length > 0;
  const syndicationEntries = post ? Object.entries(post.syndication) : [];

  const syndicationBlock =
    isEdit && kind === "post" && site.features.syndication
      ? `<div class="inspector-group">
          <label>Cross-posting</label>
          ${
            syndicationEntries.length === 0
              ? `<div class="muted" style="margin-bottom:8px">Not shared yet.</div>`
              : `<div style="display:grid;gap:6px;margin-bottom:10px">${syndicationEntries
                  .map(([target, info]) => {
                    const label = info.url
                      ? `<a href="${escapeHtml(info.url)}" target="_blank" rel="noopener">${escapeHtml(target)}</a>`
                      : escapeHtml(target);
                    const reason = info.error ? ` title="${escapeHtml(info.error)}"` : "";
                    const statusHtml =
                      info.status === "published"
                        ? `<span class="muted">Shared</span>`
                        : info.status === "failed"
                          ? `<span class="badge badge-danger"${reason}>Failed</span>`
                          : `<span class="badge"${reason}>${escapeHtml(info.status)}</span>`;
                    return `<div style="display:flex;align-items:center;justify-content:space-between;font-size:12.5px">
                      <span>${label}</span>
                      ${statusHtml}
                    </div>`;
                  })
                  .join("")}</div>`
          }
          <button type="button" class="btn btn-sm" id="ed-syndicate-btn">Share now</button>
        </div>`
      : "";

  const isPublished = post?.status === "published";
  const isScheduled = post?.status === "scheduled";
  const primaryLabel = isScheduled ? "Schedule" : isPublished ? "Update" : "Publish";
  const draftLabel = isPublished ? "Move to draft" : "Save draft";
  const statusBadge =
    post && post.status === "draft"
      ? `<span class="badge" style="margin-left:10px;vertical-align:middle">Draft</span>`
      : post && post.status === "scheduled"
        ? `<span class="badge badge-warn" style="margin-left:10px;vertical-align:middle">Scheduled</span>`
        : "";

  const content = `
    <div class="editor-shell" id="ed-shell">
      <div class="page-head">
        <h1>${isEdit ? (kind === "page" ? "Edit page" : "Edit post") : kind === "page" ? "New page" : "New post"}${statusBadge}</h1>
        <div class="page-actions">
          ${post && post.status === "published" ? `<a class="btn btn-ghost" href="${escapeHtml(post.urlPath)}" target="_blank" rel="noopener">View live ↗</a>` : ""}
          <button type="button" class="btn btn-ghost" id="ed-focus-btn" title="Focus mode (⌘⇧F)">Focus</button>
          <button type="button" class="btn" id="ed-draft-btn" title="Save draft (⌘⇧S)">${draftLabel}</button>
          <button type="button" class="btn btn-primary" id="ed-save-btn" title="Save (⌘S)">${primaryLabel}</button>
        </div>
      </div>

      <div id="ed-restore-banner" class="editor-restore-banner" style="display:none">
        <span>You have an unsaved local draft for this ${kind}.</span>
        <span style="display:flex;gap:8px">
          <button type="button" class="btn btn-sm btn-primary" id="ed-restore-yes">Restore</button>
          <button type="button" class="btn btn-sm btn-ghost" id="ed-restore-no">Dismiss</button>
        </span>
      </div>

      <div class="editor-grid" id="ed-grid">
        <div>
          <input id="ed-title" class="editor-title-input" type="text"
            value="${escapeHtml(post?.title ?? "")}"
            placeholder="${kind === "page" ? "Page title" : "Title (leave blank for a note)"}">

          <div class="editor-surface" id="ed-surface">
            <div class="editor-toolbar" role="toolbar" aria-label="Markdown formatting">
              <div class="editor-tb-group">
                <button type="button" class="editor-tb-btn" data-md-action="heading" title="Heading (cycles H2/H3)">H</button>
                <button type="button" class="editor-tb-btn" data-md-action="bold" title="Bold (⌘B)"><strong>B</strong></button>
                <button type="button" class="editor-tb-btn" data-md-action="italic" title="Italic (⌘I)"><em>I</em></button>
                <button type="button" class="editor-tb-btn" data-md-action="strike" title="Strikethrough (⌘⇧X)"><s>S</s></button>
                <span class="editor-tb-sep" aria-hidden="true"></span>
                <button type="button" class="editor-tb-btn" data-md-action="link" title="Link (⌘K)" aria-label="Link">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                </button>
                <button type="button" class="editor-tb-btn" data-md-action="quote" title="Blockquote" aria-label="Blockquote">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"/><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"/></svg>
                </button>
                <button type="button" class="editor-tb-btn" data-md-action="code" title="Inline code (⌘E)" aria-label="Inline code">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
                </button>
                <button type="button" class="editor-tb-btn" data-md-action="codeblock" title="Code block" aria-label="Code block">{ }</button>
                <span class="editor-tb-sep" aria-hidden="true"></span>
                <button type="button" class="editor-tb-btn" data-md-action="ul" title="Bullet list" aria-label="Bullet list">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
                </button>
                <button type="button" class="editor-tb-btn" data-md-action="ol" title="Numbered list" aria-label="Numbered list">1.</button>
                <button type="button" class="editor-tb-btn" data-md-action="hr" title="Horizontal rule" aria-label="Horizontal rule">—</button>
                ${
                  mediaEnabled
                    ? `<label class="editor-tb-btn" title="Insert image or video" aria-label="Insert image or video" style="margin:0">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
                        <input id="ed-inline-media-input" type="file" accept="image/*,video/*" multiple hidden>
                      </label>`
                    : `<button type="button" class="editor-tb-btn" id="ed-inline-media-setup" title="Insert image or video" aria-label="Insert image or video">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
                      </button>`
                }
              </div>

              <div class="editor-mode-pills" role="tablist" aria-label="Editor view">
                <button type="button" class="is-active" data-ed-mode="write" role="tab" aria-selected="true">Write</button>
                <button type="button" data-ed-mode="split" role="tab" aria-selected="false">Split</button>
                <button type="button" data-ed-mode="preview" role="tab" aria-selected="false">Preview</button>
              </div>
            </div>

            <div class="editor-panes" id="ed-panes">
              <textarea id="ed-markdown" class="editor-body-input" placeholder="Write in Markdown... (paste links onto selected text, or drop/paste images)">${escapeHtml(initialMarkdown)}</textarea>
              <div id="ed-preview" class="editor-preview" style="display:none"></div>
            </div>

            <div class="editor-statusbar">
              <span id="ed-stats">0 words</span>
              <span id="ed-autosave-status">${mediaEnabled ? "Drop or paste images · ⌘S to save" : "⌘S to save"}</span>
            </div>
          </div>
        </div>

        <aside class="panel editor-inspector" style="padding:18px 20px;margin-bottom:0">
          <div class="inspector-group">
            ${
              hasCategories
                ? `<div class="field" id="ed-categories-wrap" style="display:${kind === "page" ? "none" : "block"}">
                    <label>Categories</label>
                    <div class="cat-pills" id="ed-cat-pills">
                      ${availableCategories
                        .map((cat) => {
                          const selected = initialCategories.some((c) => c.toLowerCase() === cat.toLowerCase());
                          return `<button type="button" class="cat-pill${selected ? " is-selected" : ""}" data-cat="${escapeHtml(cat)}" aria-pressed="${selected ? "true" : "false"}">${escapeHtml(cat)}</button>`;
                        })
                        .join("")}
                    </div>
                  </div>`
                : ""
            }
            <div class="field" style="margin-bottom:${isScheduled ? "10px" : "0"}">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin:0">
                <input id="ed-schedule-toggle" type="checkbox"${isScheduled ? " checked" : ""} style="width:auto">
                <span>Schedule for later</span>
              </label>
            </div>
            <div class="field" id="ed-schedule-wrap" style="display:${isScheduled ? "block" : "none"};margin-bottom:0">
              <label for="ed-published-at">Publish date &amp; time</label>
              <input id="ed-published-at" type="datetime-local" value="${escapeHtml(toLocalDatetimeValue(post?.publishedAt ?? null))}">
            </div>
          </div>

          ${syndicationBlock}

          <div class="inspector-group">
            <details>
              <summary style="cursor:pointer;font-size:13px;font-weight:500;color:var(--muted)">More options</summary>
              <div style="margin-top:12px">
                <div class="field">
                  <label for="ed-slug">Custom web address</label>
                  <input id="ed-slug" type="text" value="${escapeHtml(post?.slug ?? "")}" placeholder="Generated automatically">
                </div>
                <div class="field" style="margin-bottom:${initialVideos.length > 0 ? "12px" : "0"}">
                  <label for="ed-kind">Type</label>
                  <select id="ed-kind"${isEdit ? " disabled" : ""}>
                    <option value="post"${kind === "post" ? " selected" : ""}>Post or note</option>
                    <option value="page"${kind === "page" ? " selected" : ""}>Static page</option>
                  </select>
                </div>
                <div class="field" id="ed-poster-wrap" style="margin-bottom:0;display:${initialVideos.length > 0 ? "block" : "none"}">
                  <label for="ed-poster">Video cover image (optional)</label>
                  <input id="ed-poster" type="text" value="${escapeHtml(post?.poster ?? "")}" placeholder="/media/...">
                </div>
              </div>
            </details>
          </div>

          ${
            isEdit
              ? `<div class="inspector-group">
                  <button type="button" class="btn btn-danger btn-sm" id="ed-delete-btn" style="width:100%">Delete ${kind}</button>
                </div>`
              : ""
          }
        </aside>
      </div>
    </div>
  `;

  const script = `
    var editId = ${jsonForHtmlScript(post?.id ?? null)};
    var wasPublished = ${jsonForHtmlScript(isPublished)};
    var photos = ${jsonForHtmlScript(initialPhotos)};
    var videos = ${jsonForHtmlScript(initialVideos)};
    var selectedCategories = ${jsonForHtmlScript(initialCategories)};
    var mediaEnabled = ${jsonForHtmlScript(mediaEnabled)};
    var draftKey = 'sumi:editor-draft:' + (editId || 'new:' + ${jsonForHtmlScript(kind)});

    var shellEl = document.getElementById('ed-shell');
    var gridEl = document.getElementById('ed-grid');
    var surfaceEl = document.getElementById('ed-surface');
    var panesEl = document.getElementById('ed-panes');
    var titleEl = document.getElementById('ed-title');
    var mdEl = document.getElementById('ed-markdown');
    var previewEl = document.getElementById('ed-preview');
    var statsEl = document.getElementById('ed-stats');
    var autoEl = document.getElementById('ed-autosave-status');
    var focusBtn = document.getElementById('ed-focus-btn');
    var kindEl = document.getElementById('ed-kind');
    var schedToggle = document.getElementById('ed-schedule-toggle');
    var schedWrap = document.getElementById('ed-schedule-wrap');
    var pubAtEl = document.getElementById('ed-published-at');
    var saveBtn = document.getElementById('ed-save-btn');
    var slugEl = document.getElementById('ed-slug');
    var catsWrap = document.getElementById('ed-categories-wrap');
    var posterEl = document.getElementById('ed-poster');
    var posterWrap = document.getElementById('ed-poster-wrap');
    var photoMetaByUrl = {};
    photos.forEach(function(p) { if (p && p.url) photoMetaByUrl[p.url] = p; });
    var videoMetaByUrl = {};
    videos.forEach(function(v) { if (v && v.url) videoMetaByUrl[v.url] = v; });
    var currentMode = 'write';
    var previewTimer = null;
    var autoSaveTimer = null;
    var previewSeq = 0;

    function escapeClient(s) {
      return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    // Undo-friendly text replacement in the textarea
    function replaceSelection(text, selectStartOffset, selectEndOffset) {
      mdEl.focus();
      var start = mdEl.selectionStart;
      var end = mdEl.selectionEnd;
      var replaced = false;
      try {
        replaced = document.execCommand('insertText', false, text);
      } catch (_) {
        replaced = false;
      }
      if (!replaced) {
        mdEl.setRangeText(text, start, end, 'end');
      }
      if (typeof selectStartOffset === 'number' && typeof selectEndOffset === 'number') {
        mdEl.setSelectionRange(start + selectStartOffset, start + selectEndOffset);
      }
      onContentChanged();
    }

    function wrapInline(before, after, placeholder) {
      var start = mdEl.selectionStart;
      var end = mdEl.selectionEnd;
      var selected = mdEl.value.slice(start, end);
      // Toggle off if already wrapped
      if (selected.length > 0 && mdEl.value.slice(start - before.length, start) === before && mdEl.value.slice(end, end + after.length) === after) {
        mdEl.setSelectionRange(start - before.length, end + after.length);
        replaceSelection(selected, 0, selected.length);
        return;
      }
      var inner = selected || placeholder;
      replaceSelection(before + inner + after, before.length, before.length + inner.length);
    }

    function prefixSelectedLines(prefixFn) {
      var val = mdEl.value;
      var start = mdEl.selectionStart;
      var end = mdEl.selectionEnd;
      var lineStart = val.lastIndexOf('\\n', start - 1) + 1;
      var lineEnd = val.indexOf('\\n', end);
      if (lineEnd === -1) lineEnd = val.length;
      var block = val.slice(lineStart, lineEnd);
      var lines = block.split('\\n');
      var nextBlock = lines.map(prefixFn).join('\\n');
      mdEl.setSelectionRange(lineStart, lineEnd);
      replaceSelection(nextBlock, 0, nextBlock.length);
    }

    function applyMarkdownAction(action) {
      if (currentMode === 'preview') setMode('write');
      if (action === 'bold') {
        wrapInline('**', '**', 'bold text');
      } else if (action === 'italic') {
        wrapInline('*', '*', 'italic text');
      } else if (action === 'strike') {
        wrapInline('~~', '~~', 'strikethrough');
      } else if (action === 'code') {
        wrapInline('\`', '\`', 'code');
      } else if (action === 'codeblock') {
        var selected = mdEl.value.slice(mdEl.selectionStart, mdEl.selectionEnd) || 'code here';
        var snippet = '\\n\`\`\`\\n' + selected + '\\n\`\`\`\\n';
        replaceSelection(snippet, 5, 5 + selected.length);
      } else if (action === 'heading') {
        prefixSelectedLines(function(line) {
          if (/^###\\s+/.test(line)) return line.replace(/^###\\s+/, '');
          if (/^##\\s+/.test(line)) return line.replace(/^##\\s+/, '### ');
          if (/^#\\s+/.test(line)) return line.replace(/^#\\s+/, '## ');
          return '## ' + line;
        });
      } else if (action === 'quote') {
        prefixSelectedLines(function(line) {
          return /^>\\s?/.test(line) ? line.replace(/^>\\s?/, '') : '> ' + line;
        });
      } else if (action === 'ul') {
        prefixSelectedLines(function(line) {
          return /^[-*]\\s+/.test(line) ? line.replace(/^[-*]\\s+/, '') : '- ' + line;
        });
      } else if (action === 'ol') {
        var n = 1;
        prefixSelectedLines(function(line) {
          if (/^\\d+\\.\\s+/.test(line)) return line.replace(/^\\d+\\.\\s+/, '');
          return (n++) + '. ' + line;
        });
      } else if (action === 'hr') {
        var prefix = mdEl.selectionStart > 0 && mdEl.value[mdEl.selectionStart - 1] !== '\\n' ? '\\n\\n' : '';
        replaceSelection(prefix + '---\\n\\n');
      } else if (action === 'link') {
        var s = mdEl.selectionStart;
        var e = mdEl.selectionEnd;
        var sel = mdEl.value.slice(s, e);
        if (/^https?:\\/\\/\\S+$/.test(sel.trim())) {
          var url = sel.trim();
          replaceSelection('[link text](' + url + ')', 1, 10);
        } else {
          var label = sel || 'link text';
          var out = '[' + label + '](https://)';
          replaceSelection(out, label.length + 3, label.length + 11);
        }
      }
    }

    document.querySelectorAll('[data-md-action]').forEach(function(btn) {
      btn.addEventListener('click', function() { applyMarkdownAction(btn.dataset.mdAction); });
    });

    // Auto-grow textarea in Write mode
    function autoResize() {
      if (currentMode !== 'write') {
        mdEl.style.height = '';
        return;
      }
      mdEl.style.height = 'auto';
      mdEl.style.height = Math.max(460, mdEl.scrollHeight + 8) + 'px';
    }

    function updateStats() {
      var text = mdEl.value.trim();
      var words = text ? text.split(/\\s+/).filter(Boolean).length : 0;
      var chars = mdEl.value.length;
      var mins = Math.max(1, Math.round(words / 220));
      statsEl.textContent = words === 0
        ? '0 words'
        : words + (words === 1 ? ' word' : ' words') + ' · ' + chars + ' chars · ' + mins + ' min read';
    }

    async function renderPreview() {
      var seq = ++previewSeq;
      var md = mdEl.value;
      if (!md.trim() && videos.length === 0) {
        previewEl.innerHTML = '<p class="muted">Start writing to see a live preview.</p>';
        return;
      }
      var res = await fetch('/api/v1/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ markdown: md })
      });
      if (seq !== previewSeq) return;
      var data = await res.json().catch(function() { return {}; });
      var titleHtml = titleEl.value.trim() ? '<h1>' + escapeClient(titleEl.value.trim()) + '</h1>' : '';
      var previewDoc = '<!doctype html><html><head><meta charset="utf-8"><style>'
        + 'body{margin:0;padding:4px 2px;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;line-height:1.65;color:#1b1814;background:transparent;}'
        + '@media(prefers-color-scheme:dark){body{color:#f0ebe3;}}'
        + 'img,video{max-width:100%;height:auto;border-radius:8px;}pre{overflow:auto;padding:12px;border-radius:8px;background:rgba(128,128,128,.12);}'
        + 'blockquote{margin:0.8em 0;padding:4px 14px;border-left:3px solid rgba(128,128,128,.35);}'
        + '</style></head><body>' + titleHtml + (data.html || '') + '</body></html>';
      previewEl.textContent = '';
      var frame = document.createElement('iframe');
      frame.setAttribute('sandbox', '');
      frame.setAttribute('title', 'Post preview');
      frame.style.cssText = 'width:100%;min-height:420px;border:0;background:transparent;display:block;';
      frame.srcdoc = previewDoc;
      previewEl.appendChild(frame);
    }

    function schedulePreview() {
      if (currentMode === 'write') return;
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(renderPreview, 220);
    }

    function scheduleLocalAutosave() {
      if (autoSaveTimer) clearTimeout(autoSaveTimer);
      autoSaveTimer = setTimeout(function() {
        try {
          localStorage.setItem(draftKey, JSON.stringify({
            title: titleEl.value,
            markdown: mdEl.value,
            savedAt: Date.now()
          }));
          if (autoEl) autoEl.textContent = 'Draft saved locally';
        } catch (_) {}
      }, 600);
    }

    function onContentChanged() {
      autoResize();
      updateStats();
      schedulePreview();
      scheduleLocalAutosave();
    }

    function setMode(mode) {
      currentMode = mode;
      document.querySelectorAll('[data-ed-mode]').forEach(function(b) {
        var active = b.dataset.edMode === mode;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      panesEl.classList.toggle('is-split', mode === 'split');
      gridEl.classList.toggle('is-split', mode === 'split');
      if (mode === 'write') {
        mdEl.style.display = 'block';
        previewEl.style.display = 'none';
        autoResize();
      } else if (mode === 'preview') {
        mdEl.style.display = 'none';
        previewEl.style.display = 'block';
        renderPreview();
      } else {
        mdEl.style.display = 'block';
        previewEl.style.display = 'block';
        mdEl.style.height = '';
        renderPreview();
      }
    }

    document.querySelectorAll('[data-ed-mode]').forEach(function(btn) {
      btn.addEventListener('click', function() { setMode(btn.dataset.edMode); });
    });

    function toggleFocusMode(force) {
      var next = typeof force === 'boolean' ? force : !shellEl.classList.contains('is-focus');
      shellEl.classList.toggle('is-focus', next);
      var sidebar = document.getElementById('admin-sidebar');
      if (sidebar) sidebar.style.display = next ? 'none' : '';
      if (focusBtn) focusBtn.textContent = next ? 'Exit focus' : 'Focus';
    }
    if (focusBtn) {
      focusBtn.addEventListener('click', function() { toggleFocusMode(); });
    }

    // Check for unsaved local draft recovery
    try {
      var rawDraft = localStorage.getItem(draftKey);
      if (rawDraft) {
        var parsedDraft = JSON.parse(rawDraft);
        if (parsedDraft && (parsedDraft.markdown !== mdEl.value || parsedDraft.title !== titleEl.value) && (parsedDraft.markdown || parsedDraft.title)) {
          var banner = document.getElementById('ed-restore-banner');
          if (banner) {
            banner.style.display = 'flex';
            document.getElementById('ed-restore-yes').addEventListener('click', function() {
              titleEl.value = parsedDraft.title || '';
              mdEl.value = parsedDraft.markdown || '';
              banner.style.display = 'none';
              onContentChanged();
              window.sumiToast('Local draft restored.');
            });
            document.getElementById('ed-restore-no').addEventListener('click', function() {
              try { localStorage.removeItem(draftKey); } catch (_) {}
              banner.style.display = 'none';
            });
          }
        }
      }
    } catch (_) {}

    titleEl.addEventListener('input', onContentChanged);
    titleEl.addEventListener('keydown', function(e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        mdEl.focus();
      }
    });
    mdEl.addEventListener('input', onContentChanged);

    // Smart Markdown keyboard behaviour: Tab indent, list continuation, formatting shortcuts
    mdEl.addEventListener('keydown', function(e) {
      var mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey) {
        var k = e.key.toLowerCase();
        if (k === 'b') { e.preventDefault(); applyMarkdownAction('bold'); return; }
        if (k === 'i') { e.preventDefault(); applyMarkdownAction('italic'); return; }
        if (k === 'k') { e.preventDefault(); applyMarkdownAction('link'); return; }
        if (k === 'e') { e.preventDefault(); applyMarkdownAction('code'); return; }
        if (k === 'x' && e.shiftKey) { e.preventDefault(); applyMarkdownAction('strike'); return; }
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        if (mdEl.selectionStart === mdEl.selectionEnd && !e.shiftKey) {
          replaceSelection('  ');
        } else {
          prefixSelectedLines(function(line) {
            return e.shiftKey ? line.replace(/^  /, '') : '  ' + line;
          });
        }
        return;
      }

      if (e.key === 'Enter' && !mod && !e.shiftKey && mdEl.selectionStart === mdEl.selectionEnd) {
        var pos = mdEl.selectionStart;
        var lineStart = mdEl.value.lastIndexOf('\\n', pos - 1) + 1;
        var currentLine = mdEl.value.slice(lineStart, pos);
        var taskMatch = /^(\\s*[-*]\\s+\\[[ xX]\\]\\s+)(.*)$/.exec(currentLine);
        var bulletMatch = /^(\\s*[-*]\\s+)(.*)$/.exec(currentLine);
        var numMatch = /^(\\s*)(\\d+)(\\.\\s+)(.*)$/.exec(currentLine);
        var quoteMatch = /^(\\s*>\\s+)(.*)$/.exec(currentLine);

        if (taskMatch) {
          e.preventDefault();
          if (!taskMatch[2].trim()) {
            mdEl.setSelectionRange(lineStart, pos);
            replaceSelection('');
          } else {
            replaceSelection('\\n' + taskMatch[1].replace(/\\[[xX]\\]/, '[ ]'));
          }
        } else if (bulletMatch) {
          e.preventDefault();
          if (!bulletMatch[2].trim()) {
            mdEl.setSelectionRange(lineStart, pos);
            replaceSelection('');
          } else {
            replaceSelection('\\n' + bulletMatch[1]);
          }
        } else if (numMatch) {
          e.preventDefault();
          if (!numMatch[4].trim()) {
            mdEl.setSelectionRange(lineStart, pos);
            replaceSelection('');
          } else {
            replaceSelection('\\n' + numMatch[1] + (Number(numMatch[2]) + 1) + numMatch[3]);
          }
        } else if (quoteMatch) {
          e.preventDefault();
          if (!quoteMatch[2].trim()) {
            mdEl.setSelectionRange(lineStart, pos);
            replaceSelection('');
          } else {
            replaceSelection('\\n' + quoteMatch[1]);
          }
        }
      }
    });

    // Smart paste: paste URL onto selected text -> Markdown link; paste image -> upload inline
    mdEl.addEventListener('paste', function(e) {
      if (!e.clipboardData) return;
      var files = e.clipboardData.files;
      if (files && files.length > 0) {
        e.preventDefault();
        if (!mediaEnabled) {
          window.sumiShowStorageGuide();
          return;
        }
        uploadFiles(files, true);
        return;
      }
      var pasted = (e.clipboardData.getData('text/plain') || '').trim();
      var start = mdEl.selectionStart;
      var end = mdEl.selectionEnd;
      if (start !== end && /^https?:\\/\\/\\S+$/.test(pasted)) {
        e.preventDefault();
        var sel = mdEl.value.slice(start, end);
        var mdLink = '[' + sel + '](' + pasted + ')';
        replaceSelection(mdLink, mdLink.length, mdLink.length);
      }
    });

    function extractPhotosFromMarkdown(md) {
      var out = [];
      var seen = {};
      var re = /!\\[((?:\\\\.|[^\\]\\\\])*)\\]\\((<[^>\\r\\n]+>|[^)\\s]+)(?:\\s+"[^"]*")?\\)|<img\\b([^>]*)>/gi;
      var m;
      while ((m = re.exec(md)) !== null) {
        var url = '';
        var alt = '';
        if (m[2] !== undefined) {
          url = m[2].trim();
          if (url.startsWith('<') && url.endsWith('>')) url = url.slice(1, -1).trim();
          alt = (m[1] || '').replace(/\\\\\\[/g, '[').replace(/\\\\\\]/g, ']').trim();
        } else if (m[3] !== undefined) {
          var sm = /\\bsrc\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([^\\s>]+))/i.exec(m[3]);
          url = (sm && (sm[1] || sm[2] || sm[3]) || '').trim();
          var am = /\\balt\\s*=\\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[3]);
          alt = (am && (am[1] || am[2]) || '').trim();
        }
        if (!url || seen[url] || (!url.startsWith('/') && !/^https?:\\/\\//i.test(url))) continue;
        seen[url] = true;
        var prev = photoMetaByUrl[url] || {};
        var item = { url: url };
        if (alt) item.alt = alt;
        if (prev.width) item.width = prev.width;
        if (prev.height) item.height = prev.height;
        out.push(item);
      }
      return out;
    }

    function extractVideosFromMarkdown(md) {
      var out = [];
      var seen = {};
      var re = /<video\\b([^>]*)>([\\s\\S]*?)<\\/video>|<video\\b([^>]*)\\/?>/gi;
      var m;
      while ((m = re.exec(md)) !== null) {
        var attrs = m[1] !== undefined ? m[1] : (m[3] || '');
        var inner = m[2] || '';
        var sm = /\\bsrc\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([^\\s>]+))/i.exec(attrs);
        if (!sm && inner) {
          sm = /<source\\b[^>]*\\bsrc\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([^\\s>]+))/i.exec(inner);
        }
        var url = (sm && (sm[1] || sm[2] || sm[3]) || '').trim();
        if (!url || seen[url] || (!url.startsWith('/') && !/^https?:\\/\\//i.test(url))) continue;
        seen[url] = true;
        var pm = /\\bposter\\s*=\\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
        var poster = (pm && (pm[1] || pm[2]) || '').trim();
        var am = /\\b(?:aria-label|title)\\s*=\\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        var alt = (am && (am[1] || am[2]) || '').trim();
        var prev = videoMetaByUrl[url] || {};
        var item = { url: url };
        if (poster || prev.poster) item.poster = poster || prev.poster;
        if (alt || prev.alt) item.alt = alt || prev.alt;
        if (prev.contentType) item.contentType = prev.contentType;
        if (prev.sizeBytes !== undefined) item.sizeBytes = prev.sizeBytes;
        out.push(item);
      }
      return out;
    }

    function syncVideoPosterVisibility() {
      var hasVideos = extractVideosFromMarkdown(mdEl.value).length > 0;
      if (posterWrap) posterWrap.style.display = hasVideos ? 'block' : 'none';
    }
    syncVideoPosterVisibility();
    updateStats();
    autoResize();

    function defaultScheduleValue() {
      var d = new Date(Date.now() + 60 * 60 * 1000);
      d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15, 0, 0);
      var pad = function(n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function syncScheduleUi() {
      var scheduled = Boolean(schedToggle && schedToggle.checked);
      schedWrap.style.display = scheduled ? 'block' : 'none';
      if (scheduled && !pubAtEl.value) {
        pubAtEl.value = defaultScheduleValue();
      }
      if (saveBtn) {
        saveBtn.textContent = scheduled ? 'Schedule' : (wasPublished ? 'Update' : 'Publish');
      }
    }
    if (schedToggle) {
      schedToggle.addEventListener('change', syncScheduleUi);
    }
    kindEl.addEventListener('change', function() {
      if (catsWrap) catsWrap.style.display = kindEl.value === 'page' ? 'none' : 'block';
    });

    document.querySelectorAll('[data-cat]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        var name = btn.dataset.cat;
        var idx = selectedCategories.findIndex(function(c) { return c.toLowerCase() === name.toLowerCase(); });
        if (idx >= 0) {
          selectedCategories.splice(idx, 1);
          btn.classList.remove('is-selected');
          btn.setAttribute('aria-pressed', 'false');
        } else {
          selectedCategories.push(name);
          btn.classList.add('is-selected');
          btn.setAttribute('aria-pressed', 'true');
        }
      });
    });

    // Client-side resize for oversized JPEGs/PNGs/WebPs so Cloudflare Free Tier uploads stay lightweight
    async function maybeResizeImage(file) {
      if (!file || !file.type || !/^image\\/(jpeg|png|webp)$/.test(file.type)) return file;
      if (file.size < 350 * 1024) return file;
      try {
        var bmp = await createImageBitmap(file);
        var maxSide = 2048;
        if (bmp.width <= maxSide && bmp.height <= maxSide && file.size < 1200 * 1024) {
          bmp.close();
          return file;
        }
        var scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
        var w = Math.max(1, Math.round(bmp.width * scale));
        var h = Math.max(1, Math.round(bmp.height * scale));
        var canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        var ctx = canvas.getContext('2d');
        ctx.drawImage(bmp, 0, 0, w, h);
        bmp.close();
        var outType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
        var blob = await new Promise(function(resolve) { canvas.toBlob(resolve, outType, 0.86); });
        if (!blob || blob.size >= file.size) return file;
        return new File([blob], file.name, { type: outType });
      } catch {
        return file;
      }
    }

    async function uploadFiles(fileList, insertInline) {
      for (var i = 0; i < fileList.length; i++) {
        var origFile = fileList[i];
        window.sumiToast('Uploading ' + origFile.name + '...');
        var file = await maybeResizeImage(origFile);
        var fd = new FormData();
        fd.append('file', file);
        var res = await fetch('/media', { method: 'POST', body: fd });
        if (!res.ok) { window.sumiToast('Upload failed.'); continue; }
        var data = await res.json();
        if (data.contentType && data.contentType.startsWith('video/')) {
          videoMetaByUrl[data.path] = {
            url: data.path,
            contentType: data.contentType,
            sizeBytes: data.sizeBytes
          };
          replaceSelection('<video controls playsinline src="' + escapeClient(data.path) + '"></video>\\n');
          syncVideoPosterVisibility();
          schedulePreview();
        } else if (data.contentType && data.contentType.startsWith('image/')) {
          var alt = (origFile.name || '').replace(/\\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/[\\[\\]]/g, '');
          photoMetaByUrl[data.path] = {
            url: data.path,
            alt: alt || undefined,
            width: data.width || undefined,
            height: data.height || undefined
          };
          replaceSelection('![' + alt + '](' + data.path + ')\\n');
          schedulePreview();
        } else {
          replaceSelection('[' + file.name + '](' + data.path + ')');
        }
        window.sumiToast('Uploaded ' + file.name);
      }
    }

    var mediaSetupBtn = document.getElementById('ed-media-setup-btn');
    if (mediaSetupBtn) {
      mediaSetupBtn.addEventListener('click', function() { window.sumiShowStorageGuide(); });
    }
    var inlineMediaSetupBtn = document.getElementById('ed-inline-media-setup');
    if (inlineMediaSetupBtn) {
      inlineMediaSetupBtn.addEventListener('click', function() { window.sumiShowStorageGuide(); });
    }

    var mediaInput = document.getElementById('ed-media-input');
    if (mediaInput) {
      mediaInput.addEventListener('change', function() {
        if (mediaInput.files && mediaInput.files.length > 0) {
          uploadFiles(mediaInput.files, false);
          mediaInput.value = '';
        }
      });
    }
    var inlineMediaInput = document.getElementById('ed-inline-media-input');
    if (inlineMediaInput) {
      inlineMediaInput.addEventListener('change', function() {
        if (inlineMediaInput.files && inlineMediaInput.files.length > 0) {
          uploadFiles(inlineMediaInput.files, true);
          inlineMediaInput.value = '';
        }
      });
    }

    surfaceEl.addEventListener('dragover', function(e) {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') !== -1) {
        e.preventDefault();
        surfaceEl.classList.add('is-dragover');
      }
    });
    surfaceEl.addEventListener('dragleave', function() {
      surfaceEl.classList.remove('is-dragover');
    });
    surfaceEl.addEventListener('drop', function(e) {
      surfaceEl.classList.remove('is-dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        e.preventDefault();
        if (!mediaEnabled) {
          window.sumiShowStorageGuide();
          return;
        }
        uploadFiles(e.dataTransfer.files, true);
      }
    });

    async function saveEntry(overrideStatus) {
      var st = overrideStatus || (schedToggle && schedToggle.checked ? 'scheduled' : 'published');
      var publishedAt = undefined;
      if (st === 'scheduled') {
        if (!pubAtEl.value) {
          window.sumiToast('Choose a publish date and time first.');
          pubAtEl.focus();
          return;
        }
        publishedAt = new Date(pubAtEl.value).toISOString();
      }
      photos = extractPhotosFromMarkdown(mdEl.value);
      videos = extractVideosFromMarkdown(mdEl.value);
      var payload = {
        kind: kindEl.value,
        title: titleEl.value.trim() || null,
        markdown: mdEl.value,
        status: st,
        slug: slugEl.value.trim() || undefined,
        categories: kindEl.value === 'page' ? [] : selectedCategories,
        photos: photos,
        videos: videos,
        poster: posterEl ? (posterEl.value.trim() || null) : null,
        publishedAt: publishedAt
      };
      var url = editId ? '/api/v1/posts/' + encodeURIComponent(editId) : '/api/v1/posts';
      var method = editId ? 'PATCH' : 'POST';
      var res = await fetch(url, {
        method: method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        window.sumiToast('Could not save.');
        return;
      }
      var saved = await res.json();
      try { localStorage.removeItem(draftKey); } catch (_) {}
      window.sumiToast(st === 'draft' ? 'Draft saved.' : st === 'scheduled' ? 'Post scheduled.' : 'Saved.');
      if (!editId && saved.id) {
        window.sumiVisit('/admin/edit/' + encodeURIComponent(saved.id));
      } else if (editId) {
        setTimeout(function() { window.sumiReload(); }, 350);
      }
    }

    document.getElementById('ed-save-btn').addEventListener('click', function() { saveEntry(); });
    document.getElementById('ed-draft-btn').addEventListener('click', function() { saveEntry('draft'); });
    function onEditorKeydown(e) {
      var mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveEntry(e.shiftKey ? 'draft' : undefined);
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setMode(currentMode === 'preview' ? 'write' : 'preview');
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        toggleFocusMode();
      } else if (e.key === 'Escape' && shellEl.classList.contains('is-focus')) {
        toggleFocusMode(false);
      }
    }
    window.addEventListener('keydown', onEditorKeydown);
    if (typeof sumiOnCleanup === 'function') {
      sumiOnCleanup(function() {
        window.removeEventListener('keydown', onEditorKeydown);
        if (previewTimer) clearTimeout(previewTimer);
        if (autoSaveTimer) clearTimeout(autoSaveTimer);
        toggleFocusMode(false);
      });
    }

    var delBtn = document.getElementById('ed-delete-btn');
    if (delBtn && editId) {
      delBtn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/posts/' + encodeURIComponent(editId), { method: 'DELETE' });
        if (res.ok) {
          try { localStorage.removeItem(draftKey); } catch (_) {}
          window.sumiVisit(kindEl.value === 'page' ? '/admin/pages' : '/admin');
        }
      });
    }

    var synBtn = document.getElementById('ed-syndicate-btn');
    if (synBtn && editId) {
      synBtn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/posts/' + encodeURIComponent(editId) + '/syndicate', { method: 'POST' });
        window.sumiToast(res.ok ? 'Cross-posting started.' : 'Could not start cross-posting.');
      });
    }
  `;

  return c.html(
    renderAdminShell({
      site,
      active: isEdit ? (kind === "page" ? "pages" : "posts") : "write",
      pageTitle: isEdit ? `Edit ${kind}` : `New ${kind}`,
      content,
      script,
      wide: true,
      pendingReplies: pendingWm.length,
      runtimeKind: runtime.runtime,
      mediaEnabled,
    })
  );
}
