import { parseHtmlHead } from "../following/discover.js";
import { isSafePublicUrl, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import { followDeliveryState, latestFollowAttempts } from "../activitypub/delivery.js";
import type { AppContext } from "../core/context.js";
import { resolveAdminAuth } from "../auth/middleware.js";
import { getSiteSettings } from "../db/site.js";
import { listAllWebmentions } from "../webmentions/db.js";
import {
  getCollection,
  listCollectionItems,
  listCollections,
  listRevealedReservations,
  parseItemQuantityLimit,
  type CollectionReservationRecord,
} from "../collections/db.js";
import { followingRows } from "../following/presentation.js";
import { getFollowingById, listBlogrollFollowing, listFollowing } from "../following/db.js";
import { escapeHtml, renderAdminShell } from "./shell.js";
import { jsonForHtmlScript } from "../content/safe-html.js";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function requirePageContext(c: AppContext): Promise<
  | { redirect: Response }
  | {
      runtime: AppContext["var"]["runtime"];
      site: Awaited<ReturnType<typeof getSiteSettings>>;
      origin: string;
      pendingReplies: number;
    }
> {
  const runtime = c.get("runtime");
  const auth = await resolveAdminAuth(c);
  if (!auth) {
    const url = new URL(c.req.url);
    return { redirect: c.redirect(`/admin/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`) };
  }
  const origin = new URL(c.req.url).origin;
  const [site, pendingWm] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listAllWebmentions(runtime.db, "pending"),
  ]);
  return { runtime, site, origin, pendingReplies: pendingWm.length };
}

export async function handleAdminLists(c: AppContext): Promise<Response> {
  const ctx = await requirePageContext(c);
  if ("redirect" in ctx) return ctx.redirect;

  const collections = await listCollections(ctx.runtime.db);
  const itemCounts = await Promise.all(
    collections.map(async (col) => ({
      name: col.name,
      count: (await listCollectionItems(ctx.runtime.db, col.name, { includeDrafts: true })).length,
    }))
  );
  const countMap = new Map(itemCounts.map((c) => [c.name, c.count]));

  const rows =
    collections.length === 0
      ? `<div class="empty-state">No lists yet. Create a wishlist, reading list or custom collection below.</div>`
      : `<ul class="entry-list">${collections
          .map((col) => {
            const count = countMap.get(col.name) ?? 0;
            return `<li class="entry-row">
              <div class="entry-main">
                <a class="entry-title" href="/admin/lists/${encodeURIComponent(col.name)}">${escapeHtml(col.title)}</a>
                <div class="entry-meta">
                  <span>${count} item${count === 1 ? "" : "s"}</span>
                  <span>${escapeHtml(col.path)}</span>
                  ${col.visibility === "unlisted" ? `<span class="badge">Unlisted</span>` : ""}
                  ${col.reservations?.enabled ? `<span>Reservations enabled</span>` : ""}
                </div>
              </div>
              <div class="entry-actions">
                <a class="btn btn-ghost btn-sm" href="${escapeHtml(col.path)}" target="_blank" rel="noopener">View</a>
                <button type="button" class="btn btn-ghost btn-danger btn-sm" data-delete-list="${escapeHtml(col.name)}">Delete</button>
              </div>
            </li>`;
          })
          .join("")}</ul>`;

  const content = `
    <div class="page-head">
      <h1>Lists</h1>
    </div>

    <div style="margin-bottom:24px">
      ${rows}
    </div>

    <section class="panel">
      <h2>Create a list</h2>
      <form id="new-list-form" data-sumi-navigation="false">
        <div class="field">
          <label>Choose a starting point</label>
          <input id="list-preset" type="hidden" value="wishlist">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:6px">
            <button type="button" class="theme-card is-selected" data-list-preset="wishlist" style="padding:12px 14px;text-align:left">
              <div class="theme-card-name">Wishlist</div>
              <div class="theme-card-desc">Photos, prices, links and gift reservations</div>
            </button>
            <button type="button" class="theme-card" data-list-preset="reading" style="padding:12px 14px;text-align:left">
              <div class="theme-card-name">Reading list</div>
              <div class="theme-card-desc">Author, reading status and links</div>
            </button>
            <button type="button" class="theme-card" data-list-preset="blank" style="padding:12px 14px;text-align:left">
              <div class="theme-card-name">Custom list</div>
              <div class="theme-card-desc">Simple items with optional links and notes</div>
            </button>
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <label for="list-title">Title</label>
            <input id="list-title" type="text" placeholder="Wishlist, Books, Gear..." required>
          </div>
          <div class="field">
            <label for="list-visibility">Who can find it</label>
            <select id="list-visibility">
              <option value="public">Public (shown in navigation)</option>
              <option value="unlisted">Unlisted (anyone with the link)</option>
            </select>
          </div>
        </div>
        <div class="field" id="list-reveal-wrap">
          <label for="list-reveal-date">Default reveal date (optional)</label>
          <input id="list-reveal-date" type="date" style="max-width:240px">
          <div class="hint">Pre-filled when someone reserves a gift so surprises stay hidden until this date.</div>
        </div>
        <button type="submit" class="btn btn-primary">Create list</button>
      </form>
    </section>
  `;

  const script = `
    var revealWrap = document.getElementById('list-reveal-wrap');
    document.querySelectorAll('[data-list-preset]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        var preset = btn.dataset.listPreset;
        document.getElementById('list-preset').value = preset;
        if (revealWrap) revealWrap.style.display = preset === 'wishlist' ? 'block' : 'none';
        document.querySelectorAll('[data-list-preset]').forEach(function(b) {
          b.classList.toggle('is-selected', b === btn);
        });
      });
    });

    document.getElementById('new-list-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var title = document.getElementById('list-title').value.trim();
      var preset = document.getElementById('list-preset').value;
      var visibility = document.getElementById('list-visibility').value;
      var revealDate = (document.getElementById('list-reveal-date').value || '').trim();
      var slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'list';
      var payload = {
        name: slug,
        title: title,
        visibility: visibility,
        navigation: visibility === 'public',
        layout: preset === 'wishlist' ? 'grid' : 'list',
        fields: preset === 'wishlist'
          ? [
              { key: 'image', type: 'image', label: 'Photo' },
              { key: 'url', type: 'url', label: 'Link' },
              { key: 'price', type: 'text', label: 'Price' },
              { key: 'quantity', type: 'number', label: 'Quantity' }
            ]
          : preset === 'reading'
            ? [
                { key: 'author', type: 'text', label: 'Author' },
                { key: 'status', type: 'select', label: 'Status', options: ['Reading', 'Finished', 'Want to read'] },
                { key: 'url', type: 'url', label: 'Link' }
              ]
            : [
                { key: 'url', type: 'url', label: 'Link' }
              ],
        reservations: preset === 'wishlist'
          ? { enabled: true, defaultRevealDate: revealDate || undefined }
          : null
      };
      var res = await fetch('/api/v1/collections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      var data = await res.json().catch(function(){ return {}; });
      if (res.ok) {
        window.sumiVisit('/admin/lists/' + encodeURIComponent(data.name || slug));
      } else {
        window.sumiToast(data.message || 'Could not create list.');
      }
    });

    document.querySelectorAll('[data-delete-list]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var name = btn.dataset.deleteList;
        if (!confirm('Delete the list "' + name + '" and all of its items?')) return;
        var res = await fetch('/api/v1/collections/' + encodeURIComponent(name), { method: 'DELETE' });
        if (res.ok) { window.sumiReload(); }
        else { window.sumiToast('Could not delete list.'); }
      });
    });
  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "lists",
      pageTitle: "Lists",
      content,
      script,
      pendingReplies: ctx.pendingReplies,
    })
  );
}

export async function handleAdminListDetail(c: AppContext): Promise<Response> {
  const ctx = await requirePageContext(c);
  if ("redirect" in ctx) return ctx.redirect;

  const name = c.req.param("name") ?? "";
  const col = await getCollection(ctx.runtime.db, name);
  if (!col) {
    return c.redirect("/admin/lists");
  }

  const [items, revealedGrouped] = await Promise.all([
    listCollectionItems(ctx.runtime.db, col.name, { includeDrafts: true }),
    col.reservations?.enabled
      ? listRevealedReservations(ctx.runtime.db, col.name)
      : Promise.resolve({} as Record<string, CollectionReservationRecord[]>),
  ]);
  const revealedReservations = Object.values(revealedGrouped).flat();

  const itemTitleBySlug = new Map(items.map((item) => [item.slug, item.title]));

  const itemRows =
    items.length === 0
      ? `<div class="empty-state">No items in this list yet.</div>`
      : `<ul class="entry-list">${items
          .map((item) => {
            const link = typeof item.fields.url === "string" ? item.fields.url : "";
            const author = typeof item.fields.author === "string" ? item.fields.author : "";
            const statusField = typeof item.fields.status === "string" ? item.fields.status : "";
            const price = typeof item.fields.price === "string" ? item.fields.price : "";
            const qtyLimit = col.reservations?.enabled ? parseItemQuantityLimit(item.fields) : 1;
            const qtyBadge =
              col.reservations?.enabled
                ? qtyLimit === null
                  ? `<span class="badge">Unlimited</span>`
                  : qtyLimit > 1
                    ? `<span class="badge">Qty: ${qtyLimit}</span>`
                    : ""
                : "";
            return `<li class="entry-row">
              <div class="entry-main">
                <div class="entry-title">${escapeHtml(item.title)}</div>
                <div class="entry-meta">
                  ${author ? `<span>${escapeHtml(author)}</span>` : ""}
                  ${price ? `<span>${escapeHtml(price)}</span>` : ""}
                  ${qtyBadge}
                  ${statusField ? `<span class="badge">${escapeHtml(statusField)}</span>` : ""}
                  ${item.status === "draft" ? `<span class="badge">Draft</span>` : ""}
                  ${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener">Open link</a>` : ""}
                </div>
              </div>
              <div class="entry-actions">
                <button type="button" class="btn btn-ghost btn-sm" data-edit-item="${escapeHtml(item.slug)}">Edit</button>
                <button type="button" class="btn btn-ghost btn-danger btn-sm" data-delete-item="${escapeHtml(item.slug)}">Delete</button>
              </div>
            </li>`;
          })
          .join("")}</ul>`;

  const reservationsOn = Boolean(col.reservations?.enabled);
  const hasQuantityField = col.fields.some((f) => f && f.key === "quantity");
  const quantityControlHtml = `<div class="field">
    <label for="cf-quantity-mode">Quantity</label>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <select id="cf-quantity-mode" style="max-width:200px">
        <option value="single">One</option>
        <option value="multiple">Multiple</option>
        <option value="unlimited">Unlimited</option>
      </select>
      <input id="cf-quantity-count" type="number" min="2" max="99" value="2" style="width:90px;display:none" aria-label="Quantity count">
    </div>
    <div class="hint" id="cf-quantity-hint">Accepts one reservation, then marks the item as reserved.</div>
  </div>`;

  const fieldInputs = col.fields
    .filter((f) => Boolean(f && f.key))
    .map((f) => {
      const id = `cf-${escapeHtml(f.key)}`;
      if (reservationsOn && f.key === "quantity") {
        return quantityControlHtml;
      }
      if (f.type === "select" && f.options && f.options.length > 0) {
        return `<div class="field">
          <label for="${id}">${escapeHtml(f.label || f.key)}</label>
          <select id="${id}" data-field-name="${escapeHtml(f.key)}">
            <option value="">Choose...</option>
            ${f.options.map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join("")}
          </select>
        </div>`;
      }
      if (f.type === "image") {
        return `<div class="field">
          <label for="${id}">${escapeHtml(f.label || f.key)}</label>
          <div style="display:flex;gap:8px;align-items:center">
            <input id="${id}" type="text" data-field-name="${escapeHtml(f.key)}" placeholder="/media/..." style="flex:1">
            ${
              ctx.runtime.media
                ? `<label class="btn btn-sm" style="margin:0;cursor:pointer">Upload<input type="file" accept="image/*" data-upload-for="${id}" hidden></label>`
                : `<button type="button" class="btn btn-sm" data-storage-setup>Upload</button>`
            }
          </div>
        </div>`;
      }
      const inputType = f.type === "url" ? "url" : f.type === "number" ? "number" : f.type === "date" ? "date" : "text";
      return `<div class="field">
        <label for="${id}">${escapeHtml(f.label || f.key)}</label>
        <input id="${id}" type="${inputType}" data-field-name="${escapeHtml(f.key)}" data-field-type="${escapeHtml(f.type)}">
      </div>`;
    })
    .join("") + (reservationsOn && !hasQuantityField ? quantityControlHtml : "");

  const reservationsPanel = reservationsOn
    ? `<section class="panel">
        <h2>Revealed reservations</h2>
        <p class="muted" style="margin-top:0">Unrevealed gift reservations stay hidden until their reveal date passes.</p>
        ${
          revealedReservations.length === 0
            ? `<div class="muted">No revealed reservations right now.</div>`
            : `<ul class="entry-list">${revealedReservations
                .map(
                  (r: CollectionReservationRecord) => `<li class="entry-row">
                    <div class="entry-main">
                      <div><strong>${escapeHtml(itemTitleBySlug.get(r.slug) ?? r.slug)}</strong> · reserved by ${escapeHtml(r.name)}</div>
                      <div class="entry-meta">
                        <span>Reserved ${escapeHtml(r.reservedAt.slice(0, 10))}</span>
                        ${r.revealAt ? `<span>Revealed ${escapeHtml(r.revealAt.slice(0, 10))}</span>` : ""}
                        ${r.email ? `<span>${escapeHtml(r.email)}</span>` : ""}
                      </div>
                    </div>
                    <button type="button" class="btn btn-ghost btn-danger btn-sm" data-clear-res-slug="${escapeHtml(r.slug)}" data-clear-res-id="${escapeHtml(r.id)}">Clear</button>
                  </li>`
                )
                .join("")}</ul>`
        }
      </section>`
    : "";

  const settingsPanel = `<section class="panel">
    <details>
      <summary style="cursor:pointer;font-size:14px;font-weight:500">List settings</summary>
      <form id="list-settings-form" data-sumi-navigation="false" style="margin-top:16px">
        <div class="field-row">
          <div class="field">
            <label for="ls-visibility">Who can find it</label>
            <select id="ls-visibility">
              <option value="public"${col.visibility === "public" ? " selected" : ""}>Public (shown in navigation)</option>
              <option value="unlisted"${col.visibility === "unlisted" ? " selected" : ""}>Unlisted (anyone with the link)</option>
            </select>
          </div>
          <div class="field">
            <label for="ls-layout">Layout</label>
            <select id="ls-layout">
              <option value="grid"${col.layout === "grid" ? " selected" : ""}>Grid</option>
              <option value="list"${col.layout === "list" ? " selected" : ""}>List</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input id="ls-res-enabled" type="checkbox"${reservationsOn ? " checked" : ""} style="width:auto">
            <span>Allow gift reservations</span>
          </label>
        </div>
        <div class="field" id="ls-reveal-wrap" style="display:${reservationsOn ? "block" : "none"}">
          <label for="ls-reveal-date">Default reveal date (optional)</label>
          <input id="ls-reveal-date" type="date" value="${escapeHtml(col.reservations?.defaultRevealDate ?? "")}" style="max-width:240px">
          <div class="hint">Pre-filled for visitors reserving a gift. Fully reserved items with a reveal date hide automatically once that date passes.</div>
        </div>
        <button type="submit" class="btn btn-primary btn-sm">Save list settings</button>
      </form>
    </details>
  </section>`;

  const content = `
    <div class="page-head">
      <div>
        <a class="muted" href="/admin/lists" style="font-size:13px">← All lists</a>
        <h1 style="margin-top:4px">${escapeHtml(col.title)}</h1>
      </div>
      <a class="btn btn-ghost" href="${escapeHtml(col.path)}" target="_blank" rel="noopener">View public page</a>
    </div>

    <section class="panel">
      <h2>Items (${items.length})</h2>
      ${itemRows}
    </section>

    <section class="panel" id="item-editor-panel">
      <div class="panel-head" style="margin-bottom:12px">
        <h2 id="item-form-heading" style="margin:0">Add item</h2>
        <button type="button" class="btn btn-ghost btn-sm" id="item-cancel-edit" style="display:none">Cancel edit</button>
      </div>
      <div id="item-reserved-notice" class="hint" style="display:none;margin-bottom:12px;color:var(--warn)">Someone has reserved this item. Avoid changing what it is.</div>
      <form id="add-item-form" data-sumi-navigation="false">
        <input id="item-edit-slug" type="hidden" value="">
        <div class="field-row">
          <div class="field">
            <label for="item-title">Title</label>
            <input id="item-title" type="text" required>
          </div>
          <div class="field">
            <label for="item-status">Status</label>
            <select id="item-status">
              <option value="published">Published</option>
              <option value="draft">Draft</option>
            </select>
          </div>
        </div>
        ${fieldInputs}
        <div class="field">
          <label for="item-notes">Notes (Markdown)</label>
          <textarea id="item-notes" rows="3" placeholder="Optional details..."></textarea>
        </div>
        <button type="submit" class="btn btn-primary" id="item-submit-btn">Add item</button>
      </form>
    </section>

    ${reservationsPanel}
    ${settingsPanel}
  `;

  const script = `
    var colName = ${jsonForHtmlScript(col.name)};
    var reservationsEnabled = ${jsonForHtmlScript(reservationsOn)};
    var itemsBySlug = ${jsonForHtmlScript(
      Object.fromEntries(
        items.map((it) => [
          it.slug,
          {
            slug: it.slug,
            title: it.title,
            status: it.status,
            fields: it.fields,
            markdown: it.markdown,
          },
        ])
      )
    )};

    var qtyMode = document.getElementById('cf-quantity-mode');
    var qtyCount = document.getElementById('cf-quantity-count');
    var qtyHint = document.getElementById('cf-quantity-hint');
    function syncQtyUi() {
      if (!qtyMode || !qtyCount || !qtyHint) return;
      var m = qtyMode.value;
      qtyCount.style.display = m === 'multiple' ? 'inline-block' : 'none';
      if (m === 'unlimited') {
        qtyHint.textContent = 'Accepts unlimited reservations and stays available on the list.';
      } else if (m === 'multiple') {
        var n = Math.max(2, parseInt(qtyCount.value, 10) || 2);
        qtyHint.textContent = 'Accepts up to ' + n + ' reservations before dimming.';
      } else {
        qtyHint.textContent = 'Accepts one reservation, then marks the item as reserved.';
      }
    }
    if (qtyMode) {
      qtyMode.addEventListener('change', syncQtyUi);
      qtyCount.addEventListener('input', syncQtyUi);
      syncQtyUi();
    }

    var lsResToggle = document.getElementById('ls-res-enabled');
    var lsRevealWrap = document.getElementById('ls-reveal-wrap');
    if (lsResToggle && lsRevealWrap) {
      lsResToggle.addEventListener('change', function() {
        lsRevealWrap.style.display = lsResToggle.checked ? 'block' : 'none';
      });
    }
    var lsForm = document.getElementById('list-settings-form');
    if (lsForm) {
      lsForm.addEventListener('submit', async function(e) {
        e.preventDefault();
        var vis = document.getElementById('ls-visibility').value;
        var layout = document.getElementById('ls-layout').value;
        var resOn = lsResToggle && lsResToggle.checked;
        var revealDate = (document.getElementById('ls-reveal-date').value || '').trim();
        var res = await fetch('/api/v1/collections/' + encodeURIComponent(colName), {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            visibility: vis,
            navigation: vis === 'public',
            layout: layout,
            reservations: resOn ? { enabled: true, defaultRevealDate: revealDate || undefined } : null
          })
        });
        if (res.ok) { window.sumiToast('List settings saved.'); setTimeout(function(){ window.sumiReload(); }, 300); }
        else { window.sumiToast('Could not save list settings.'); }
      });
    }
    async function maybeResizeListImage(file) {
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
        canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
        bmp.close();
        var outType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
        var blob = await new Promise(function(resolve) { canvas.toBlob(resolve, outType, 0.86); });
        if (!blob || blob.size >= file.size) return file;
        return new File([blob], file.name, { type: outType });
      } catch {
        return file;
      }
    }

    document.querySelectorAll('[data-storage-setup]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        window.sumiShowStorageGuide();
      });
    });

    document.querySelectorAll('[data-upload-for]').forEach(function(input) {
      input.addEventListener('change', async function() {
        var orig = input.files && input.files[0];
        if (!orig) return;
        window.sumiToast('Uploading photo...');
        var file = await maybeResizeListImage(orig);
        var fd = new FormData();
        fd.append('file', file);
        var res = await fetch('/media', { method: 'POST', body: fd });
        var data = await res.json().catch(function(){ return {}; });
        if (res.ok && data.path) {
          document.getElementById(input.dataset.uploadFor).value = data.path;
          window.sumiToast('Photo uploaded.');
        } else {
          window.sumiToast('Upload failed.');
        }
      });
    });

    var editSlugEl = document.getElementById('item-edit-slug');
    var formHeading = document.getElementById('item-form-heading');
    var submitBtn = document.getElementById('item-submit-btn');
    var cancelEditBtn = document.getElementById('item-cancel-edit');
    var reservedNotice = document.getElementById('item-reserved-notice');

    function resetItemForm() {
      editSlugEl.value = '';
      document.getElementById('item-title').value = '';
      document.getElementById('item-status').value = 'published';
      document.getElementById('item-notes').value = '';
      document.querySelectorAll('[data-field-name]').forEach(function(el) { el.value = ''; });
      if (qtyMode && qtyCount) {
        qtyMode.value = 'single';
        qtyCount.value = '2';
        syncQtyUi();
      }
      formHeading.textContent = 'Add item';
      submitBtn.textContent = 'Add item';
      cancelEditBtn.style.display = 'none';
      if (reservedNotice) reservedNotice.style.display = 'none';
    }

    if (cancelEditBtn) {
      cancelEditBtn.addEventListener('click', resetItemForm);
    }

    document.querySelectorAll('[data-edit-item]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var item = itemsBySlug[btn.dataset.editItem];
        if (!item) return;
        editSlugEl.value = item.slug;
        document.getElementById('item-title').value = item.title || '';
        document.getElementById('item-status').value = item.status || 'published';
        document.getElementById('item-notes').value = item.markdown || '';
        document.querySelectorAll('[data-field-name]').forEach(function(el) {
          var v = item.fields ? item.fields[el.dataset.fieldName] : undefined;
          el.value = v !== undefined && v !== null ? String(v) : '';
        });
        if (qtyMode && qtyCount) {
          var q = item.fields ? item.fields.quantity : undefined;
          var qStr = q !== undefined && q !== null ? String(q).trim().toLowerCase() : '';
          if (qStr === 'unlimited' || qStr === 'infinite' || qStr === 'any' || qStr === '0' || q === 0) {
            qtyMode.value = 'unlimited';
          } else if (Number(q) > 1) {
            qtyMode.value = 'multiple';
            qtyCount.value = String(Math.round(Number(q)));
          } else {
            qtyMode.value = 'single';
          }
          syncQtyUi();
        }
        formHeading.textContent = 'Edit item';
        submitBtn.textContent = 'Save changes';
        cancelEditBtn.style.display = 'inline-flex';
        if (reservedNotice) reservedNotice.style.display = 'none';
        var panel = document.getElementById('item-editor-panel');
        if (panel && panel.scrollIntoView) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        if (reservationsEnabled && reservedNotice) {
          try {
            var guardRes = await fetch('/_sumi/collections/' + encodeURIComponent(colName) + '/reservations/' + encodeURIComponent(item.slug) + '/status');
            if (guardRes.ok) {
              var gd = await guardRes.json();
              if (gd.reserved) reservedNotice.style.display = 'block';
            }
          } catch (_) {}
        }
      });
    });

    document.getElementById('add-item-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var fields = {};
      document.querySelectorAll('[data-field-name]').forEach(function(el) {
        var val = el.value.trim();
        if (!val) return;
        fields[el.dataset.fieldName] = el.dataset.fieldType === 'number' ? Number(val) : val;
      });
      if (qtyMode) {
        if (qtyMode.value === 'unlimited') {
          fields.quantity = 'unlimited';
        } else if (qtyMode.value === 'multiple') {
          fields.quantity = Math.max(2, parseInt(qtyCount.value, 10) || 2);
        } else {
          fields.quantity = 1;
        }
      }
      var editingSlug = editSlugEl.value.trim();
      var url = editingSlug
        ? '/api/v1/collections/' + encodeURIComponent(colName) + '/items/' + encodeURIComponent(editingSlug)
        : '/api/v1/collections/' + encodeURIComponent(colName) + '/items';
      var res = await fetch(url, {
        method: editingSlug ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: document.getElementById('item-title').value.trim(),
          status: document.getElementById('item-status').value,
          fields: fields,
          markdown: document.getElementById('item-notes').value
        })
      });
      if (res.ok) { window.sumiReload(); }
      else { window.sumiToast(editingSlug ? 'Could not save changes.' : 'Could not add item.'); }
    });

    document.querySelectorAll('[data-delete-item]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var slug = btn.dataset.deleteItem;
        if (reservationsEnabled) {
          try {
            var guardRes = await fetch('/_sumi/collections/' + encodeURIComponent(colName) + '/reservations/' + encodeURIComponent(slug) + '/status');
            if (guardRes.ok) {
              var guardData = await guardRes.json();
              if (guardData.reserved && !confirm('Someone has reserved this item. Delete it anyway?')) {
                return;
              }
            }
          } catch (_) {}
        }
        var res = await fetch('/api/v1/collections/' + encodeURIComponent(colName) + '/items/' + encodeURIComponent(slug), { method: 'DELETE' });
        if (res.ok) { window.sumiReload(); }
        else { window.sumiToast('Could not delete item.'); }
      });
    });

    document.querySelectorAll('[data-clear-res-slug]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var url = '/_sumi/collections/' + encodeURIComponent(colName) + '/reservations/' + encodeURIComponent(btn.dataset.clearResSlug) + '?id=' + encodeURIComponent(btn.dataset.clearResId);
        var res = await fetch(url, { method: 'DELETE' });
        if (res.ok) { window.sumiReload(); }
      });
    });
  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "lists",
      pageTitle: col.title,
      content,
      script,
      pendingReplies: ctx.pendingReplies,
      runtimeKind: ctx.runtime.runtime,
      mediaEnabled: Boolean(ctx.runtime.media),
    })
  );
}

// Resolve visible rows separately so slow sites cannot block the list.
export async function handleFollowingIcon(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const item = await getFollowingById(runtime.db, c.req.param("id") ?? "");
  if (!item || item.role !== "standalone") return c.notFound();
  const actor = item.kind === "activitypub";
  const url = actor ? item.targetId : item.siteUrl || item.profileUrl;
  if (!url || (!actor && item.kind !== "rss")) return c.notFound();
  let icon: string | null = null;
  try {
    const res = await safePublicFetch(runtime, url, {
      headers: { accept: actor ? "application/activity+json" : "text/html" }
    }, { timeoutMs: 3000, maxRedirects: 2, requireHttps: true });
    if (res.ok) {
      const text = await readResponseTextWithLimit(res, 2 * 1024 * 1024);
      if (actor) {
        const doc = JSON.parse(text);
        const image = Array.isArray(doc.icon) ? doc.icon[0] : doc.icon;
        const href = typeof image === "string" ? image : image?.url;
        if (doc.id === url && typeof href === "string") icon = isSafePublicUrl(href, { requireHttps: true })?.href ?? null;
      } else {
        icon = parseHtmlHead(text, res.url || url).icon;
      }
    }
  } catch {
    // The row can still use /favicon.ico or the account initial.
  }
  c.header("Cache-Control", icon ? "private, max-age=86400" : "private, max-age=600");
  return c.json({ icon });
}

export async function handleAdminFollowing(c: AppContext): Promise<Response> {
  const ctx = await requirePageContext(c);
  if ("redirect" in ctx) return ctx.redirect;
  if (!ctx.site.features.feedSync) {
    return c.redirect("/admin");
  }

  const standalone = await listFollowing(ctx.runtime.db, { role: "standalone" });
  const recommendedCount = standalone.filter((f) => f.inBlogroll && (f.feedUrl || f.siteUrl)).length;

  const presented = await followingRows(ctx.runtime, standalone);
  const attempts = await latestFollowAttempts(ctx.runtime.db);
  const rows =
    presented.length === 0
      ? `<div class="empty-state">No sites or accounts to display.</div>`
      : `<ul class="entry-list">${presented
          .map(({ item, label, link, source, subtitle, icon }) => {
            const lookup = source === "Website" || source === "Fediverse";
            const image = icon || lookup
              ? `<img ${lookup ? 'data-follow-icon="' + escapeHtml(item.id) + '" data-fallback="' + escapeHtml(icon || "") + '"' : 'src="' + escapeHtml(icon!) + '"'} loading="lazy" referrerpolicy="no-referrer" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover" onerror="this.remove()">`
              : "";
            const delivery = followDeliveryState(item, attempts);
            const canRecommend = Boolean(item.feedUrl || item.siteUrl);
            return `<li class="entry-row">
              <span aria-hidden="true" style="position:relative;display:grid;place-items:center;flex:none;width:32px;height:32px;border-radius:50%;overflow:hidden;background:var(--line)">${escapeHtml(Array.from(label)[0]?.toUpperCase() || "?")}${image}</span>
              <div class="entry-main">
                <div>${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>` : escapeHtml(label)}</div>
                <div class="entry-meta">${escapeHtml(source)}</div>
                <div class="entry-meta">
                  <span style="overflow-wrap:anywhere">${escapeHtml(subtitle)}</span>
                  ${delivery?.failed
                    ? `<span>We couldn’t deliver your follow request.</span>`
                    : item.status === "pending" ? `<span class="badge badge-warn">Pending</span>` : ""}
                  ${delivery?.canRetry && item.inboxUri && ctx.site.features.activitypub
                    ? `<button type="button" class="btn btn-ghost btn-sm" data-retry-follow="${escapeHtml(item.id)}">Retry follow</button>` : ""}
                  ${item.status === "rejected" ? `<span class="badge badge-warn">Declined</span>` : ""}
                </div>
              </div>
              <div style="display:flex;gap:10px;align-items:center">
                ${
                  canRecommend
                    ? `<label style="display:inline-flex;align-items:center;gap:6px;font-size:0.86rem;color:var(--muted);cursor:pointer"><input type="checkbox" data-blogroll-id="${escapeHtml(item.id)}"${item.inBlogroll ? " checked" : ""}> Recommend</label>`
                    : ""
                }
                <button type="button" class="btn btn-ghost btn-danger btn-sm" data-unfollow-id="${escapeHtml(item.id)}">Unfollow</button>
              </div>
            </li>`;
          })
          .join("")}</ul>`;

  const content = `
    <div class="page-head">
      <h1>Following</h1>
      ${recommendedCount > 0 ? `<a class="btn btn-ghost" href="/blogroll.opml" download="blogroll.opml">Download Recommendations</a>` : ""}
    </div>

    <section class="panel">
      <h2>Follow a blog or account</h2>
      <form id="follow-form" data-sumi-navigation="false" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input id="follow-input" type="text" placeholder="https://example.com, @user@mastodon.social or user.bsky.social" style="flex:1;min-width:240px" required>
        <button type="submit" class="btn btn-primary">Follow</button>
      </form>
      <div class="hint" style="margin-top:8px">Paste a website URL, RSS feed, Mastodon handle or Bluesky handle. Sumi finds the feed automatically and follows back on the Fediverse or Atmosphere when enabled.</div>
    </section>

    <section class="panel">
      <h2>Following</h2>
      ${rows}
      <div class="hint" style="margin-top:14px">Only sites you mark as recommended are included in your public blogroll (<code>/blogroll.opml</code>).</div>
    </section>
  `;

  const script = `
    const icons = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const img = entry.target;
        icons.unobserve(img);
        const fallback = img.dataset.fallback;
        const useFallback = () => {
          img.onerror = () => img.remove();
          if (fallback) img.src = fallback;
          else img.remove();
        };
        fetch('/admin/following/' + encodeURIComponent(img.dataset.followIcon) + '/icon')
          .then(res => res.json()).then(({ icon }) => {
            if (!icon || icon === fallback) return useFallback();
            img.onerror = useFallback;
            img.src = icon;
          }).catch(useFallback);
      }
    }, { rootMargin: '100px' });
    document.querySelectorAll('[data-follow-icon]').forEach(img => icons.observe(img));
    if (typeof sumiOnCleanup === 'function') sumiOnCleanup(() => icons.disconnect());

    document.getElementById('follow-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var input = document.getElementById('follow-input').value.trim();
      if (!input) return;
      window.sumiToast('Following...');
      var body = input.startsWith('@') || (!input.includes('://') && input.includes('.'))
        ? { handle: input, url: input.includes('://') ? input : 'https://' + input.replace(/^@/, ''), role: 'standalone' }
        : { url: input, role: 'standalone' };
      var res = await fetch('/api/v1/following', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      var data = await res.json().catch(function(){ return {}; });
      if (res.ok) {
        window.sumiToast(data.items?.some(item => item.status === 'pending') ? 'Follow request pending.' : 'Followed.');
        setTimeout(function(){ window.sumiReload(); }, 300);
      } else {
        window.sumiToast(data.message || 'Could not follow that address.');
      }
    });

    document.querySelectorAll('[data-blogroll-id]').forEach(function(box) {
      box.addEventListener('change', async function() {
        box.disabled = true;
        try {
          var res = await fetch('/api/v1/following/' + encodeURIComponent(box.dataset.blogrollId), {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ inBlogroll: box.checked })
          });
          if (!res.ok) throw new Error();
          window.sumiToast(box.checked ? 'Added to recommendations.' : 'Removed from recommendations.');
        } catch {
          box.checked = !box.checked;
          window.sumiToast('Could not update recommendation.');
        } finally {
          box.disabled = false;
        }
      });
    });

    document.querySelectorAll('[data-retry-follow]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        btn.disabled = true;
        try {
          var res = await fetch('/api/v1/following/' + encodeURIComponent(btn.dataset.retryFollow) + '/retry', { method: 'POST' });
          if (res.status === 409) { window.sumiReload(); return; }
          if (!res.ok) throw new Error();
          window.sumiToast('Follow request pending.');
          window.sumiReload();
        } catch {
          btn.disabled = false;
          window.sumiToast('Could not resend the follow request.');
        }
      });
    });
    document.querySelectorAll('[data-unfollow-id]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/following/' + encodeURIComponent(btn.dataset.unfollowId), { method: 'DELETE' });
        if (res.ok) { window.sumiReload(); }
        else { window.sumiToast('Could not unfollow.'); }
      });
    });
  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "following",
      pageTitle: "Following",
      content,
      script,
      pendingReplies: ctx.pendingReplies,
    })
  );
}

/**
 * Public OPML 2.0 blogroll of standalone follows explicitly marked as
 * recommended (`inBlogroll === true`). Defaults to empty (404) until the
 * site owner opts in at least one site.
 */
export async function handlePublicBlogrollOpml(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const [site, recommended] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listBlogrollFollowing(runtime.db),
  ]);
  if (!site.features.feedSync || recommended.length === 0) {
    return c.text("Not Found", 404);
  }

  const outlines = recommended
    .map((f) => {
      const title = f.displayName || f.handle || f.siteUrl || f.feedUrl || f.targetId;
      const xmlUrl = f.feedUrl || f.siteUrl || "";
      const htmlUrl = f.siteUrl || f.feedUrl || "";
      return `    <outline type="rss" text="${escapeXml(title)}" title="${escapeXml(title)}" xmlUrl="${escapeXml(xmlUrl)}" htmlUrl="${escapeXml(htmlUrl)}"/>`;
    })
    .join("\n");

  const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>${escapeXml(site.title)} Recommendations</title>
  </head>
  <body>
${outlines}
  </body>
</opml>
`;

  return new Response(opml, {
    headers: {
      "content-type": "text/x-opml; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}
