import type { SiteSettings } from "../db/site.js";
import { accentButtonText, normalizeHexColor } from "../themes/accent.js";
import { jsonForHtmlScript, safeHttpUrl, safeLinkHref } from "../content/safe-html.js";
import {
  parseItemQuantityLimit,
  type CollectionItemRecord,
  type CollectionRecord,
  type PublicReservationItemStatus,
} from "./db.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function sortCollectionItems(
  col: CollectionRecord,
  items: CollectionItemRecord[]
): CollectionItemRecord[] {
  if (!col.sortBy) return items;
  const key = col.sortBy;
  const field = col.fields.find((f) => f.key === key);
  const dir = col.sortOrder === "desc" ? -1 : 1;

  return [...items].sort((a, b) => {
    const va = a.fields[key];
    const vb = b.fields[key];
    if (va === undefined && vb === undefined) return a.title.localeCompare(b.title);
    if (va === undefined) return 1;
    if (vb === undefined) return -1;

    if (field?.type === "select" && field.options?.length) {
      const ia = field.options.findIndex((o) => o.toLowerCase() === String(va).toLowerCase());
      const ib = field.options.findIndex((o) => o.toLowerCase() === String(vb).toLowerCase());
      if (ia !== ib) return (ia - ib) * dir;
    }
    if (typeof va === "number" && typeof vb === "number") {
      return (va - vb) * dir;
    }
    return String(va).localeCompare(String(vb), undefined, { numeric: true }) * dir;
  });
}

function groupItems(
  col: CollectionRecord,
  items: CollectionItemRecord[]
): Array<{ heading: string; items: CollectionItemRecord[] }> {
  const sorted = sortCollectionItems(col, items);
  if (!col.groupBy) return [{ heading: "", items: sorted }];

  const key = col.groupBy;
  const buckets = new Map<string, CollectionItemRecord[]>();
  for (const item of sorted) {
    const raw = item.fields[key];
    const label = raw !== undefined && String(raw).trim() ? String(raw).trim() : "Other";
    const list = buckets.get(label) ?? [];
    list.push(item);
    buckets.set(label, list);
  }
  return Array.from(buckets.entries()).map(([heading, group]) => ({ heading, items: group }));
}

function formatFieldDisplay(type: string, val: unknown): string {
  if (type === "rating") {
    const n = Math.max(0, Math.min(5, Math.round(Number(val) || 0)));
    return "★".repeat(n) + "☆".repeat(5 - n);
  }
  if (type === "boolean") {
    return val === true || String(val).toLowerCase() === "true" ? "Yes" : "No";
  }
  return String(val);
}

export function renderCollectionFragment(
  site: SiteSettings,
  col: CollectionRecord,
  items: CollectionItemRecord[],
  reservationStatus: Record<string, PublicReservationItemStatus>,
  themeAccent?: string | null
): string {
  const accent = normalizeHexColor(themeAccent) ?? normalizeHexColor(site.themeSettings.accentColor) ?? "#9a3b26";
  const groups = groupItems(col, items);
  const imageFieldKey =
    col.fields.find((f) => f.type === "image")?.key ??
    (["image", "cover", "poster"].find((k) => items.some((i) => typeof i.fields[k] === "string")) ?? null);
  const urlFieldKey = col.fields.find((f) => f.type === "url")?.key ?? "url";
  const reservationsOn = Boolean(col.reservations?.enabled);
  const defaultRevealDate = col.reservations?.defaultRevealDate?.trim() ?? "";

  const renderCard = (item: CollectionItemRecord): string => {
    const rawImgSrc = imageFieldKey && typeof item.fields[imageFieldKey] === "string" ? String(item.fields[imageFieldKey]) : null;
    const imgSrc = safeLinkHref(rawImgSrc);
    const rawLinkHref = typeof item.fields[urlFieldKey] === "string" ? String(item.fields[urlFieldKey]) : null;
    const linkHref = safeHttpUrl(rawLinkHref);
    const limit = parseItemQuantityLimit(item.fields);
    const status: PublicReservationItemStatus = reservationStatus[item.slug] ?? {
      reservedCount: 0,
      count: 0,
      limit,
      available: true,
      reserved: false,
      hidden: false,
    };

    const metaParts = col.fields
      .filter((f) => {
        if (f.showInList === false || f.key === col.groupBy) return false;
        if (f.type === "image" || f.type === "url") return false;
        if (reservationsOn && f.key === "quantity") return false;
        return true;
      })
      .map((f) => {
        const val = item.fields[f.key];
        if (val === undefined || val === null || String(val).trim() === "") return null;
        if (f.type === "rating") {
          return `<span aria-label="${escapeHtml(f.label)}: ${escapeHtml(String(val))} out of 5">${escapeHtml(formatFieldDisplay(f.type, val))}</span>`;
        }
        return `<span>${escapeHtml(f.label)}: ${escapeHtml(formatFieldDisplay(f.type, val))}</span>`;
      })
      .filter(Boolean)
      .join("");

    // Keep full cards hidden until the visitor proves ownership.
    let initialSlotHtml = "";
    if (reservationsOn && status.available) {
      initialSlotHtml = `<button type="button" class="res-btn" data-reserve-slug="${escapeHtml(item.slug)}" data-reserve-title="${escapeHtml(item.title)}">Reserve</button>`;
      if (status.limit !== null && status.limit > 1) {
        const label = status.count > 0 ? `${status.count} of ${status.limit} reserved` : `${status.limit} available`;
        initialSlotHtml += `<span class="res-status">${label}</span>`;
      }
    }

    const quantityAttr = status.limit === null ? "0" : String(status.limit);

    return `<article class="col-item" data-item-slug="${escapeHtml(item.slug)}"${reservationsOn && status.reserved ? " hidden" : ""}>
      ${
        imgSrc
          ? linkHref
            ? `<a href="${escapeHtml(linkHref)}" target="_blank" rel="noopener noreferrer"><img class="col-img" src="${escapeHtml(imgSrc)}" alt="${escapeHtml(item.title)}" loading="lazy"></a>`
            : `<img class="col-img" src="${escapeHtml(imgSrc)}" alt="${escapeHtml(item.title)}" loading="lazy">`
          : ""
      }
      <div class="col-body">
        <h3>${linkHref ? `<a href="${escapeHtml(linkHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title)}</a>` : escapeHtml(item.title)}</h3>
        ${metaParts ? `<div class="col-meta">${metaParts}</div>` : ""}
        ${item.html ? `<div class="col-notes">${item.html}</div>` : ""}
        ${
          reservationsOn
            ? `<div class="col-actions" data-reserve-slot="${escapeHtml(item.slug)}" data-item-title="${escapeHtml(item.title)}" data-item-link="${escapeHtml(linkHref ?? "")}" data-quantity="${quantityAttr}">${initialSlotHtml}</div>`
            : ""
        }
      </div>
    </article>`;
  };

  const bodyHtml =
    items.length === 0
      ? `<p class="empty">Nothing listed here yet.</p>`
      : groups
          .map((g) => {
            const allHidden =
              reservationsOn &&
              g.items.length > 0 &&
              g.items.every((it) => Boolean(reservationStatus[it.slug]?.reserved));
            return `<section class="col-group"${allHidden ? " hidden" : ""}>
              ${g.heading ? `<h2 class="group-heading">${escapeHtml(g.heading)}</h2>` : ""}
              <div class="col-${col.layout}">${g.items.map(renderCard).join("")}</div>
            </section>`;
          })
          .join("");

  const reserveScript = reservationsOn
    ? `<dialog id="res-dialog">
        <form method="dialog" id="res-form">
          <h3 class="dlg-heading">Reserve item</h3>
          <p class="dlg-item-name" id="res-item-name"></p>
          <input type="hidden" id="res-slug">
          <label class="dlg-field">
            <span>Your name</span>
            <input id="res-name" type="text" required autocomplete="name" maxlength="120">
          </label>
          <label class="dlg-field">
            <span>Email (optional)</span>
            <input id="res-email" type="email" autocomplete="email" maxlength="200">
          </label>
          <label class="dlg-check">
            <input id="res-reveal-toggle" type="checkbox">
            <span>Hide who reserved it until a date</span>
          </label>
          <label class="dlg-field" id="res-reveal-field" hidden>
            <span>Reveal date</span>
            <input id="res-reveal" type="date">
          </label>
          <div class="dlg-hp" aria-hidden="true">
            <label>Website <input id="res-hp" type="text" tabindex="-1" autocomplete="off"></label>
          </div>
          <p id="res-msg" class="dlg-err" hidden></p>
          <div class="dlg-actions">
            <button type="button" id="res-cancel">Cancel</button>
            <button type="submit" class="primary" id="res-submit">Reserve</button>
          </div>
        </form>
        <div id="res-done" hidden>
          <h3 class="dlg-heading">Reserved</h3>
          <p class="dlg-item-name" id="res-done-item"></p>
          <p id="res-save-note" class="dlg-item-name">You can cancel on this browser. Save this private link to cancel on another device. Anyone with the link can cancel.</p>
          <label class="dlg-field">Private cancellation link
            <input readonly id="res-private-link" type="text">
          </label>
          <div class="dlg-actions">
            <button type="button" id="res-copy">Copy link</button>
            <button type="button" id="res-close">Done</button>
            <a class="btn-link-primary" id="res-open-link" target="_blank" rel="noopener noreferrer" hidden>Open link &#8599;</a>
          </div>
        </div>
      </dialog>
      <p class="empty" id="res-empty" hidden>No items available right now.</p>
      <p role="status" id="res-feedback"></p>
      <script>
        (function() {
          var colName = ${jsonForHtmlScript(col.name)};
          var defaultRevealDate = ${jsonForHtmlScript(defaultRevealDate)};
          var stateUrl = '/_sumi/collections/' + encodeURIComponent(colName) + '/public-status';
          var reserveUrl = '/_sumi/collections/' + encodeURIComponent(colName) + '/reservations';
          var cancelUrl = '/_sumi/collections/' + encodeURIComponent(colName) + '/reservations/cancel';
          var storageKey = 'sumi.reservations.' + colName;

          var dlg = document.getElementById('res-dialog');
          var form = document.getElementById('res-form');
          var itemNameEl = document.getElementById('res-item-name');
          var slugInput = document.getElementById('res-slug');
          var nameInput = document.getElementById('res-name');
          var emailInput = document.getElementById('res-email');
          var revealToggle = document.getElementById('res-reveal-toggle');
          var revealField = document.getElementById('res-reveal-field');
          var revealInput = document.getElementById('res-reveal');
          var hpInput = document.getElementById('res-hp');
          var msg = document.getElementById('res-msg');
          var submitBtn = document.getElementById('res-submit');
          var doneEl = document.getElementById('res-done');
          var doneItemEl = document.getElementById('res-done-item');
          var openLinkEl = document.getElementById('res-open-link');

          var reservedMap = ${jsonForHtmlScript(reservationStatus)};
          var activeTitle = '';
          var activeLink = '';

          function readTokens() {
            try {
              var parsed = JSON.parse(localStorage.getItem(storageKey) || '{}');
              return (parsed && typeof parsed === 'object') ? parsed : {};
            } catch (_) {
              return {};
            }
          }

          function tokensForSlug(tokens, slug) {
            var val = tokens[slug];
            if (Array.isArray(val)) return val.filter(Boolean);
            if (typeof val === 'string' && val) return [val];
            return [];
          }

          var mine = Object.create(null);
          var revision = 0;
          var feedback = document.getElementById('res-feedback');
          var privateLink = document.getElementById('res-private-link');
          privateLink.addEventListener('click', function() { privateLink.select(); });
          var copyButton = document.getElementById('res-copy');
          copyButton.addEventListener('click', async function() {
            try {
              await navigator.clipboard.writeText(privateLink.value);
              copyButton.textContent = 'Copied';
            } catch (_) {
              privateLink.select();
              copyButton.textContent = 'Copy selected text';
            }
          });

          function saveToken(slug, token, remove) {
            var tokens = readTokens();
            var list = tokensForSlug(tokens, slug).filter(function(t) { return t !== token; });
            if (!remove) list.push(token);
            if (list.length) tokens[slug] = list;
            else delete tokens[slug];
            try {
              localStorage.setItem(storageKey, JSON.stringify(tokens));
            } catch (_) {
              if (!remove) document.getElementById('res-save-note').textContent =
                'This browser could not save your reservation. Keep this private link to cancel later.';
            }
          }

          function parseLimit(raw) {
            if (raw === undefined || raw === null || raw === '') return 1;
            var n = parseInt(String(raw), 10);
            if (isNaN(n)) return 1;
            return n <= 0 ? null : n;
          }

          function showError(text) {
            if (text) {
              msg.textContent = text;
              msg.hidden = false;
            } else {
              msg.textContent = '';
              msg.hidden = true;
            }
          }

          function syncRevealField() {
            var enabled = Boolean(revealToggle.checked);
            revealField.hidden = !enabled;
            revealInput.required = enabled;
            if (!enabled) {
              revealInput.value = '';
            } else if (!revealInput.value && defaultRevealDate) {
              revealInput.value = defaultRevealDate;
            }
          }

          revealToggle.addEventListener('change', syncRevealField);

          function openDialog(slug, title, link) {
            slugInput.value = slug;
            activeTitle = title;
            activeLink = link || '';
            form.hidden = false;
            doneEl.hidden = true;
            itemNameEl.textContent = title;
            nameInput.value = '';
            emailInput.value = '';
            revealToggle.checked = Boolean(defaultRevealDate);
            revealInput.value = defaultRevealDate || '';
            syncRevealField();
            hpInput.value = '';
            showError('');
            submitBtn.disabled = false;
            dlg.showModal();
            nameInput.focus();
          }

          function handleUnreserve(slug, cancelToken, title, button) {
            if (!window.confirm('Cancel your reservation for ' + title + '?')) return;
            button.disabled = true;
            feedback.textContent = '';
            fetch(cancelUrl, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ slug: slug, cancelToken: cancelToken })
            }).then(function(res) {
              if (!res.ok) throw new Error('Could not cancel reservation.');
              return res.json();
            }).then(function(data) {
              if (!data.cancelled) throw new Error('Cancellation failed');
              revision++;
              mine[slug] = (mine[slug] || []).filter(function(t) { return t !== cancelToken; });
              saveToken(slug, cancelToken, true);
              feedback.textContent = 'Reservation cancelled.';
              reservedMap[slug] = data;
              renderSlots();
            }).catch(function() {
              button.disabled = false;
              feedback.textContent = 'Could not cancel this reservation. Please try again.';
            });
          }

          function renderSlots() {
            document.querySelectorAll('.sumi-collection [data-reserve-slot]').forEach(function(slot) {
              var slug = slot.dataset.reserveSlot || '';
              var title = slot.dataset.itemTitle || slug;
              var link = slot.dataset.itemLink || '';
              var defaultLimit = parseLimit(slot.dataset.quantity);
              var card = slot.closest('.col-item');
              var state = reservedMap[slug];
              var count = state && typeof state.count === 'number' ? state.count : (state && typeof state.reservedCount === 'number' ? state.reservedCount : 0);
              var limit = state && (state.limit === null || typeof state.limit === 'number') ? state.limit : defaultLimit;
              var isFull = limit !== null && count >= limit;
              var myTokens = mine[slug] || [];
              var isHidden = isFull && !myTokens.length;

              slot.innerHTML = '';
              if (card) {
                card.hidden = isHidden;
              }
              if (isHidden) return;

              if (!isFull) {
                var btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'res-btn';
                btn.textContent = 'Reserve';
                btn.addEventListener('click', function() { openDialog(slug, title, link); });
                slot.appendChild(btn);
              }

              var statusText = '';
              if (limit === 1) {
                if (isFull) statusText = 'Reserved by you';
              } else if (limit !== null && limit > 1) {
                if (isFull) statusText = 'All ' + limit + ' reserved';
                else if (count > 0) statusText = count + ' of ' + limit + ' reserved';
                else statusText = limit + ' available';
              } else {
                if (myTokens.length === 1) statusText = 'Reserved by you';
                else if (myTokens.length > 1) statusText = 'Reserved by you (' + myTokens.length + ')';
              }

              if (statusText) {
                var badge = document.createElement('span');
                badge.className = isFull ? 'res-badge' : 'res-status';
                badge.textContent = statusText;
                slot.appendChild(badge);
              }

              if (myTokens.length > 0) {
                var latestToken = myTokens[myTokens.length - 1];
                var undo = document.createElement('button');
                undo.type = 'button';
                undo.className = 'res-link';
                undo.textContent = myTokens.length > 1 ? 'Cancel one reservation' : 'Cancel reservation';
                undo.addEventListener('click', function() {
                  handleUnreserve(slug, latestToken, title, undo);
                });
                slot.appendChild(undo);
              }
            });

            document.querySelectorAll('.sumi-collection .col-group').forEach(function(group) {
              var visible = group.querySelectorAll('.col-item:not([hidden])');
              group.hidden = visible.length === 0;
            });
            document.getElementById('res-empty').hidden = !document.querySelector('.sumi-collection .col-group') ||
              Boolean(document.querySelector('.sumi-collection .col-group:not([hidden])'));
          }

          document.getElementById('res-cancel').addEventListener('click', function() { dlg.close(); });
          document.getElementById('res-close').addEventListener('click', function() { dlg.close(); });

          form.addEventListener('submit', async function(e) {
            e.preventDefault();
            showError('');
            var revealAt = revealToggle.checked ? (revealInput.value || '').trim() : '';
            if (revealToggle.checked && !revealAt) {
              showError('Please choose a reveal date.');
              revealInput.focus();
              return;
            }
            submitBtn.disabled = true;
            try {
              var res = await fetch(reserveUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  slug: slugInput.value,
                  name: nameInput.value.trim(),
                  email: emailInput.value.trim() || undefined,
                  hideIdentity: Boolean(revealToggle.checked),
                  revealAt: revealToggle.checked ? revealAt : null,
                  website: hpInput.value || ''
                })
              });
              var data = await res.json().catch(function() { return {}; });
              if (!res.ok) {
                showError(data.message || data.error || 'Could not reserve item.');
                submitBtn.disabled = false;
                return;
              }
              revision++;
              var slug = data.slug;
              if (!data.cancelToken || !slug) throw new Error('Missing cancellation details');
              (mine[slug] ||= []).push(data.cancelToken);
              saveToken(slug, data.cancelToken, false);
              privateLink.value = location.origin + location.pathname + '#reservation=' + encodeURIComponent(data.cancelToken);
              copyButton.textContent = 'Copy link';
              reservedMap[slug] = { count: data.count, limit: data.limit };
              renderSlots();
              doneItemEl.textContent = activeTitle;
              if (activeLink && /^https?:\\/\\//i.test(activeLink)) {
                openLinkEl.href = activeLink;
                openLinkEl.hidden = false;
              } else {
                openLinkEl.hidden = true;
              }
              form.hidden = true;
              doneEl.hidden = false;
            } catch (_) {
              showError('Could not connect. Please try again.');
              submitBtn.disabled = false;
            }
          });

          renderSlots();
          // A cached page can predate a reservation. Only the server can
          // confirm ownership, and a late status response must not undo a change.
          async function refresh() {
            var current = ++revision;
            var linkToken = new URLSearchParams(location.hash.slice(1)).get('reservation');
            if (linkToken) history.replaceState(history.state, '', location.pathname + location.search);
            var saved = Object.values(readTokens()).flat().concat(Object.values(mine).flat());
            var tokens = Array.from(new Set(saved.filter(function(t) {
              return typeof t === 'string' && t.length && t.length <= 128 && t !== linkToken;
            })));
            // Cancel the linked reservation first if several belong to this browser.
            if (linkToken && linkToken.length <= 128) tokens.push(linkToken);
            var verified = Object.create(null);
            try {
              do {
                var batch = tokens.splice(0, 100);
                var response = await fetch(stateUrl, batch.length ? {
                  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch)
                } : {});
                if (!response.ok) throw new Error('Status unavailable');
                var data = await response.json();
                if (current !== revision) return;
                data.matches?.forEach(function(slug, index) {
                  if (slug) (verified[slug] ||= []).push(batch[index]);
                });
              } while (tokens.length);
              reservedMap = data.items;
              mine = verified;
              renderSlots();
              if (linkToken) {
                var slug = Object.keys(mine).find(function(key) { return mine[key].includes(linkToken); });
                if (!slug) {
                  feedback.textContent = 'This reservation link is no longer valid.';
                  return;
                }
                saveToken(slug, linkToken, false);
                var slot = Array.from(document.querySelectorAll('[data-reserve-slot]')).find(function(el) {
                  return el.dataset.reserveSlot === slug;
                });
                if (slot) slot.querySelector('.res-link')?.focus();
              }
            } catch (_) {
              if (current === revision) feedback.textContent = 'Could not check reservations. Please reload or reopen your private link.';
            }
          }
          refresh();
          window.addEventListener('hashchange', function() {
            if (location.hash.startsWith('#reservation=')) refresh();
          });
          window.addEventListener('storage', function(e) { if (e.key === storageKey) refresh(); });
          window.addEventListener('pageshow', function(e) { if (e.persisted) refresh(); });
        })();
      </script>`
    : "";

  return `<style>
    .sumi-collection {
      --col-bg: var(--background, var(--bg, Canvas));
      --col-surface: var(--card-bg, var(--surface, var(--col-bg)));
      --col-text: var(--text, inherit);
      --col-muted: var(--muted, color-mix(in srgb, currentColor 72%, transparent));
      --col-line: var(--card-border, var(--line, color-mix(in srgb, currentColor 16%, transparent)));
      --col-accent: var(--link, var(--accent, ${accent}));
      --col-button-text: ${accentButtonText(accent)};
      --col-danger: var(--danger, #c83932);
      padding-block: 1.5rem;
    }
    @supports (color: contrast-color(red)) {
      .sumi-collection { --col-button-text: contrast-color(var(--col-accent)); }
    }
    .sumi-collection * { box-sizing: border-box; }
    .sumi-collection .col-heading { margin-bottom: 1.5rem; }
    .sumi-collection .desc { color: var(--col-muted); margin: 0; }
    .sumi-collection .col-group[hidden], .sumi-collection .col-item[hidden], .sumi-collection [hidden] { display: none !important; }
    .sumi-collection .group-heading { margin: 28px 0 12px; font-size: 1.05rem; color: var(--col-muted); font-weight: 600; }
    .sumi-collection .col-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 230px), 1fr)); gap: 16px; }
    .sumi-collection .col-list { display: flex; flex-direction: column; gap: 12px; }
    .sumi-collection .col-item { background: var(--col-surface); border: 1px solid var(--col-line); border-radius: 12px; overflow: hidden; display: flex; flex-direction: column; transition: opacity 0.2s ease; }
    .sumi-collection .col-list .col-item { flex-direction: row; align-items: center; }
    .sumi-collection .col-img { width: 100%; aspect-ratio: 4/3; object-fit: cover; display: block; }
    .sumi-collection .col-list .col-img { width: 88px; height: 88px; aspect-ratio: 1; flex-shrink: 0; }
    .sumi-collection .col-body { padding: 14px 16px; flex: 1; display: flex; flex-direction: column; }
    .sumi-collection .col-body h3 { margin: 0 0 6px; font-size: 1rem; }
    .sumi-collection .col-body h3 a { color: var(--col-text); text-decoration: none; }
    .sumi-collection .col-body h3 a:hover { color: var(--col-accent); }
    .sumi-collection .col-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 13px; color: var(--col-muted); }
    .sumi-collection .col-notes { margin-top: 8px; font-size: 14px; color: var(--col-text); }
    .sumi-collection .col-actions { margin-top: auto; padding-top: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
    .sumi-collection .res-btn { background: var(--col-accent); color: var(--col-button-text); border: 0; border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
    .sumi-collection .res-badge { display: inline-block; font-size: 12.5px; color: var(--col-muted); border: 1px solid var(--col-line); border-radius: 999px; padding: 2px 10px; }
    .sumi-collection .res-status { font-size: 12.5px; color: var(--col-muted); }
    .sumi-collection .res-link { background: none; border: 0; padding: 6px 0; color: var(--col-accent); text-decoration: underline; font: inherit; font-size: 12.5px; cursor: pointer; }
    .sumi-collection .res-link:hover { color: var(--col-accent); }
    .sumi-collection dialog { border: 1px solid var(--col-line); border-radius: 14px; background: var(--col-surface); color: var(--col-text); padding: 22px; width: min(410px, 92vw); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.28); }
    .sumi-collection dialog::backdrop { background: rgba(0, 0, 0, 0.48); }
    .sumi-collection .dlg-heading { margin: 0 0 4px; font-size: 1.15rem; }
    .sumi-collection .dlg-item-name { margin: 0 0 14px; font-size: 14px; color: var(--col-muted); }
    .sumi-collection .dlg-field { display: flex; flex-direction: column; gap: 4px; font-size: 13px; margin: 12px 0; }
    .sumi-collection .dlg-field input { width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--col-line); background: var(--col-bg); color: var(--col-text); font: inherit; }
    .sumi-collection .dlg-check { display: flex; align-items: center; gap: 8px; font-size: 13.5px; margin: 14px 0 8px; cursor: pointer; }
    .sumi-collection .dlg-check input[type="checkbox"] { width: 16px; height: 16px; margin: 0; accent-color: var(--col-accent); }
    .sumi-collection .dlg-hp { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
    .sumi-collection .dlg-err { margin: 8px 0 0; font-size: 13px; color: var(--col-danger); }
    .sumi-collection .dlg-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
    .sumi-collection .dlg-actions button, .sumi-collection .btn-link-primary { padding: 7px 14px; border-radius: 8px; border: 1px solid var(--col-line); background: transparent; color: var(--col-text); font: inherit; font-size: 13.5px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
    .sumi-collection .dlg-actions button.primary, .sumi-collection .btn-link-primary { background: var(--col-accent); color: var(--col-button-text); border-color: transparent; font-weight: 500; }
    .sumi-collection .dlg-actions button:disabled { opacity: 0.55; cursor: default; }
    .sumi-collection .empty, .sumi-collection .muted { color: var(--col-muted); font-size: 14px; }
  </style>
  <section class="sumi-collection">
    <div class="col-heading">
      <h1 class="page-title">${escapeHtml(col.title)}</h1>
      ${col.description ? `<p class="desc">${escapeHtml(col.description)}</p>` : ""}
    </div>
    ${bodyHtml}
    ${reserveScript}
  </section>`;
}
