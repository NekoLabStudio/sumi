import type { SiteSettings } from "../db/site.js";
import { normalizeHexColor } from "../themes/accent.js";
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

export function renderCollectionHtml(
  site: SiteSettings,
  col: CollectionRecord,
  items: CollectionItemRecord[],
  reservationStatus: Record<string, PublicReservationItemStatus>
): string {
  const accent = normalizeHexColor(site.themeSettings.accentColor) ?? "#9a3b26";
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
        if (f.showInList === false) return false;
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

    // Initial server-rendered fallback before client JS enhances with per-browser tokens & Unreserve
    let initialSlotHtml = "";
    if (reservationsOn && !status.hidden) {
      if (status.available) {
        initialSlotHtml += `<button type="button" class="res-btn" data-reserve-slug="${escapeHtml(item.slug)}" data-reserve-title="${escapeHtml(item.title)}">Reserve</button>`;
      }
      if (status.limit === 1) {
        if (!status.available) {
          initialSlotHtml += `<span class="res-badge">Reserved</span>`;
        }
      } else if (status.limit !== null && status.limit > 1) {
        if (!status.available) {
          initialSlotHtml += `<span class="res-badge">All ${status.limit} reserved</span>`;
        } else if (status.count > 0) {
          initialSlotHtml += `<span class="res-status">${status.count} of ${status.limit} reserved</span>`;
        } else {
          initialSlotHtml += `<span class="res-status">${status.limit} available</span>`;
        }
      }
    }

    const quantityAttr = status.limit === null ? "0" : String(status.limit);

    return `<article class="col-item${reservationsOn && status.reserved ? " is-reserved" : ""}" data-item-slug="${escapeHtml(item.slug)}"${reservationsOn && status.hidden ? " hidden" : ""}>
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
              g.items.every((it) => Boolean(reservationStatus[it.slug]?.hidden));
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
          <div class="dlg-actions">
            <button type="button" id="res-close">Done</button>
            <a class="btn-link-primary" id="res-open-link" target="_blank" rel="noopener noreferrer" hidden>Open link &#8599;</a>
          </div>
        </div>
      </dialog>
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

          function addToken(slug, token) {
            if (!token) return;
            try {
              var tokens = readTokens();
              var list = tokensForSlug(tokens, slug);
              list.push(token);
              tokens[slug] = list;
              localStorage.setItem(storageKey, JSON.stringify(tokens));
            } catch (_) {}
          }

          function removeToken(slug, token) {
            try {
              var tokens = readTokens();
              if (!token) {
                delete tokens[slug];
              } else {
                var list = tokensForSlug(tokens, slug).filter(function(t) { return t !== token; });
                if (list.length > 0) tokens[slug] = list;
                else delete tokens[slug];
              }
              localStorage.setItem(storageKey, JSON.stringify(tokens));
            } catch (_) {}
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

          function handleUnreserve(slug, cancelToken, limit, button) {
            button.disabled = true;
            fetch(cancelUrl, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ slug: slug, cancelToken: cancelToken })
            }).then(function(res) {
              if (!res.ok) throw new Error('Could not cancel reservation.');
              return res.json().catch(function() { return {}; });
            }).then(function(data) {
              removeToken(slug, cancelToken);
              var nextCount = typeof data.count === 'number'
                ? data.count
                : Math.max(0, ((reservedMap[slug] && reservedMap[slug].count) || 1) - 1);
              var nextLimit = data.limit === null || typeof data.limit === 'number' ? data.limit : limit;
              var isFull = nextLimit !== null && nextCount >= nextLimit;
              reservedMap[slug] = {
                count: nextCount,
                reservedCount: nextCount,
                limit: nextLimit,
                available: !isFull,
                reserved: isFull,
                hidden: Boolean(data.hidden)
              };
              renderSlots();
            }).catch(function() {
              button.disabled = false;
            });
          }

          function renderSlots() {
            var tokens = readTokens();
            document.querySelectorAll('[data-reserve-slot]').forEach(function(slot) {
              var slug = slot.dataset.reserveSlot || '';
              var title = slot.dataset.itemTitle || slug;
              var link = slot.dataset.itemLink || '';
              var defaultLimit = parseLimit(slot.dataset.quantity);
              var card = slot.closest('.col-item');
              var state = reservedMap[slug];
              var count = state && typeof state.count === 'number' ? state.count : (state && typeof state.reservedCount === 'number' ? state.reservedCount : 0);
              var limit = state && (state.limit === null || typeof state.limit === 'number') ? state.limit : defaultLimit;
              var isFull = limit !== null && count >= limit;
              var isHidden = Boolean(state && state.hidden);
              var myTokens = tokensForSlug(tokens, slug);

              if (count === 0 && myTokens.length > 0) {
                removeToken(slug, '');
                myTokens = [];
              }

              slot.innerHTML = '';
              if (card) {
                card.hidden = isHidden;
                card.classList.toggle('is-reserved', isFull);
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
                if (isFull) statusText = myTokens.length > 0 ? 'Reserved by you' : 'Reserved';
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
                undo.textContent = 'Unreserve';
                undo.addEventListener('click', function() {
                  handleUnreserve(slug, latestToken, limit, undo);
                });
                slot.appendChild(undo);
              }
            });

            document.querySelectorAll('.col-group').forEach(function(group) {
              var visible = group.querySelectorAll('.col-item:not([hidden])');
              group.hidden = visible.length === 0;
            });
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
              if (data.cancelToken) addToken(slugInput.value, data.cancelToken);
              reservedMap[slugInput.value] = {
                count: typeof data.count === 'number' ? data.count : 1,
                reservedCount: typeof data.reservedCount === 'number' ? data.reservedCount : 1,
                limit: data.limit === null || typeof data.limit === 'number' ? data.limit : 1,
                available: Boolean(data.available),
                reserved: Boolean(data.reserved),
                hidden: Boolean(data.hidden)
              };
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
          fetch(stateUrl, { headers: { Accept: 'application/json' } })
            .then(function(res) { return res.ok ? res.json() : null; })
            .then(function(data) {
              if (data && data.items && typeof data.items === 'object') {
                reservedMap = data.items;
                renderSlots();
              }
            })
            .catch(function() {});
        })();
      </script>`
    : "";

  return `<!doctype html>
<html lang="${escapeHtml(site.lang || "en")}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(col.title)} | ${escapeHtml(site.title)}</title>
  ${site.avatar ? `<link rel="icon" href="${escapeHtml(site.avatar)}">\n  <link rel="apple-touch-icon" href="${escapeHtml(site.avatar)}">` : ""}
  ${col.visibility === "unlisted" ? `<meta name="robots" content="noindex, nofollow">` : ""}
  <style>
    :root { color-scheme: light dark; --bg: #faf7f2; --surface: #ffffff; --text: #1b1814; --muted: #6e665c; --line: rgba(27,24,20,0.12); --accent: ${escapeHtml(accent)}; --danger: #b42318; }
    @media (prefers-color-scheme: dark) { :root { --bg: #141210; --surface: #1d1a16; --text: #f0ebe3; --muted: #a69d91; --line: rgba(240,235,227,0.14); --danger: #f97066; } }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; line-height: 1.55; }
    .wrap { max-width: 820px; margin: 0 auto; padding: 36px 20px 64px; }
    header { margin-bottom: 28px; padding-bottom: 18px; border-bottom: 1px solid var(--line); }
    .back { color: var(--muted); text-decoration: none; font-size: 14px; }
    h1 { margin: 8px 0 6px; font-family: Georgia, "Iowan Old Style", serif; font-size: 2rem; }
    .desc { color: var(--muted); margin: 0; }
    .col-group[hidden], .col-item[hidden], [hidden] { display: none !important; }
    .group-heading { margin: 28px 0 12px; font-size: 1.05rem; color: var(--muted); font-weight: 600; }
    .col-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 16px; }
    .col-list { display: flex; flex-direction: column; gap: 12px; }
    .col-item { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; display: flex; flex-direction: column; transition: opacity 0.2s ease; }
    .col-list .col-item { flex-direction: row; align-items: center; }
    .col-item.is-reserved { opacity: 0.62; }
    .col-img { width: 100%; aspect-ratio: 4/3; object-fit: cover; display: block; }
    .col-list .col-img { width: 88px; height: 88px; aspect-ratio: 1; flex-shrink: 0; }
    .col-body { padding: 14px 16px; flex: 1; display: flex; flex-direction: column; }
    .col-body h3 { margin: 0 0 6px; font-size: 1rem; }
    .col-body h3 a { color: var(--text); text-decoration: none; }
    .col-body h3 a:hover { color: var(--accent); }
    .col-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 13px; color: var(--muted); }
    .col-notes { margin-top: 8px; font-size: 14px; color: var(--text); }
    .col-actions { margin-top: auto; padding-top: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
    .res-btn { background: var(--accent); color: #fff; border: 0; border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
    .res-badge { display: inline-block; font-size: 12.5px; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 2px 10px; }
    .res-status { font-size: 12.5px; color: var(--muted); }
    .res-link { background: none; border: 0; padding: 0; color: var(--muted); text-decoration: underline; font: inherit; font-size: 12.5px; cursor: pointer; }
    .res-link:hover { color: var(--accent); }
    dialog { border: 1px solid var(--line); border-radius: 14px; background: var(--surface); color: var(--text); padding: 22px; width: min(410px, 92vw); box-shadow: 0 24px 60px rgba(0, 0, 0, 0.28); }
    dialog::backdrop { background: rgba(0, 0, 0, 0.48); }
    .dlg-heading { margin: 0 0 4px; font-size: 1.15rem; }
    .dlg-item-name { margin: 0 0 14px; font-size: 14px; color: var(--muted); }
    .dlg-field { display: flex; flex-direction: column; gap: 4px; font-size: 13px; margin: 12px 0; }
    .dlg-field input { width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font: inherit; }
    .dlg-check { display: flex; align-items: center; gap: 8px; font-size: 13.5px; margin: 14px 0 8px; cursor: pointer; }
    .dlg-check input[type="checkbox"] { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); }
    .dlg-hp { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
    .dlg-err { margin: 8px 0 0; font-size: 13px; color: var(--danger); }
    .dlg-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
    .dlg-actions button, .btn-link-primary { padding: 7px 14px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--text); font: inherit; font-size: 13.5px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
    .dlg-actions button.primary, .btn-link-primary { background: var(--accent); color: #fff; border-color: transparent; font-weight: 500; }
    .dlg-actions button:disabled { opacity: 0.55; cursor: default; }
    .empty, .muted { color: var(--muted); font-size: 14px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <a class="back" href="/">&larr; ${escapeHtml(site.title)}</a>
      <h1>${escapeHtml(col.title)}</h1>
      ${col.description ? `<p class="desc">${escapeHtml(col.description)}</p>` : ""}
    </header>
    ${bodyHtml}
  </div>
  ${reserveScript}
</body>
</html>`;
}
