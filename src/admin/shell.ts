import { SUMI_VERSION } from "../env.js";
import type { SiteSettings } from "../db/site.js";
import { ADMIN_CSS } from "./styles.js";

export type AdminNavSection =
  | "posts"
  | "pages"
  | "lists"
  | "replies"
  | "following"
  | "appearance"
  | "social"
  | "settings"
  | "write";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const BUILTIN_PREVIEW_CLASSES = new Set([
  "editorial",
  "minimal",
  "broadsheet",
  "folio",
  "notebook",
  "terminal",
  "nocturne",
  "zine",
]);

export function renderThemePreviewMarkup(
  themeId: string,
  siteTitle: string,
  accentColor: string,
  titleAttr = ""
): string {
  const safeTitle = escapeHtml(siteTitle);
  const headAttr = titleAttr ? ` ${titleAttr}` : "";
  const previewCls = BUILTIN_PREVIEW_CLASSES.has(themeId)
    ? `theme-preview-${themeId}`
    : "theme-preview-custom";

  let inner: string;
  switch (themeId) {
    case "broadsheet":
      inner = `<div class="tp-head"${headAttr}>${safeTitle}</div>
        <div class="tp-cols">
          <div class="tp-col tp-col-ruled"><div class="tp-line" style="width:92%"></div><div class="tp-line short"></div><div class="tp-line" style="width:78%"></div></div>
          <div class="tp-col"><div class="tp-line" style="width:88%"></div><div class="tp-line short"></div><div class="tp-line" style="width:70%"></div></div>
        </div>`;
      break;
    case "folio":
      inner = `<div class="tp-head"${headAttr}>${safeTitle}</div>
        <div class="tp-cols">
          <div class="tp-col"><div class="tp-plate"></div><div class="tp-line short"></div></div>
          <div class="tp-col"><div class="tp-plate"></div><div class="tp-line short"></div></div>
        </div>`;
      break;
    case "notebook":
      inner = `<div class="tp-rail-wrap">
          <div class="tp-rail"><div class="tp-head" style="font-size:11px"${headAttr}>${safeTitle}</div><div class="tp-line" style="width:75%"></div><div class="tp-line short"></div></div>
          <div class="tp-col" style="justify-content:center"><div class="tp-line" style="width:90%"></div><div class="tp-line short"></div><div class="tp-line" style="width:76%;margin-top:6px"></div><div class="tp-line short"></div></div>
        </div>`;
      break;
    case "terminal":
      inner = `<div class="tp-head" style="font-size:12px"${headAttr}><span style="color:#b45309">~/</span>${safeTitle}</div>
        <div class="tp-line" style="width:72%"></div>
        <div class="tp-line" style="width:90%"></div>
        <div class="tp-line short" style="margin-top:auto"></div>`;
      break;
    case "nocturne":
      inner = `<div class="tp-head" style="text-align:center"${headAttr}>${safeTitle}</div>
        <div class="tp-salon-card"><div class="tp-line" style="width:80%"></div><div class="tp-line short"></div></div>`;
      break;
    case "zine":
      inner = `<div class="tp-head" style="font-size:12px"${headAttr}>${safeTitle}</div>
        <div class="tp-zine-card"><div class="tp-line" style="width:78%;opacity:0.24"></div><div class="tp-line short" style="opacity:0.18"></div></div>`;
      break;
    default:
      inner = `<div class="tp-head"${headAttr}>${safeTitle}</div>
        <div class="tp-line"></div>
        <div class="tp-line short"></div>
        <div style="margin-top:auto" class="tp-line"></div>`;
      break;
  }

  return `<div class="theme-preview ${previewCls}" style="--preview-accent:${escapeHtml(accentColor)}">${inner}</div>`;
}

const ICONS = {
  write: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  posts: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>`,
  pages: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`,
  lists: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>`,
  following: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  replies: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
  appearance: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18V3z"/></svg>`,
  social: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M2 12h20"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18"/></svg>`,
  settings: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  external: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/></svg>`,
  logout: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>`,
};

export interface AdminShellOptions {
  site: SiteSettings;
  active: AdminNavSection;
  pageTitle: string;
  content: string;
  script?: string;
  wide?: boolean;
  pendingReplies?: number;
  showSetupReminder?: boolean;
  runtimeKind?: "cloudflare" | "standalone";
  mediaEnabled?: boolean;
}

export function renderAdminShell(opts: AdminShellOptions): string {
  const {
    site,
    active,
    pageTitle,
    content,
    script = "",
    wide = false,
    pendingReplies = 0,
    showSetupReminder = false,
    runtimeKind = "standalone",
    mediaEnabled = true,
  } = opts;
  const initial = (site.title || "S").trim().charAt(0).toUpperCase();
  const brandVisual = site.avatar
    ? `<img class="site-brand-avatar" src="${escapeHtml(site.avatar)}" alt="">`
    : `<span class="site-brand-initial">${escapeHtml(initial)}</span>`;

  const navLink = (id: AdminNavSection, href: string, label: string, icon: string, badge?: number) => {
    const activeCls = active === id ? " is-active" : "";
    const pill = badge && badge > 0 ? `<span class="nav-pill">${badge}</span>` : "";
    return `<a href="${href}" class="${activeCls.trim()}">${icon}<span>${escapeHtml(label)}</span>${pill}</a>`;
  };

  const setupBanner = showSetupReminder
    ? `<div class="setup-banner">
        <span>Finish setting up your site, theme, passkey and social connections.</span>
        <a class="btn btn-sm" href="/admin/setup" data-sumi-navigation="false">Continue setup</a>
      </div>`
    : "";

  const safePageScript = script.replace(/<\/script/gi, "<\\/script");
  const pageScriptTag = safePageScript.trim()
    ? `\n    <script type="text/sumi-page" id="admin-page-script">${safePageScript}</script>`
    : "";

  const storageDialogHtml = !mediaEnabled
    ? `<dialog id="sumi-storage-dialog" class="admin-dialog">
        <h3>Enable photo and video storage</h3>
        ${
          runtimeKind === "cloudflare"
            ? `<p class="muted" style="margin:6px 0 14px;line-height:1.55">Uploading photos and videos uses Cloudflare R2, which includes 10 GB of free storage every month. Cloudflare requires activating R2 once in your dashboard (with a payment card on file) before buckets can be created.</p>
               <ol style="margin:0 0 18px;padding-left:20px;font-size:13.5px;line-height:1.65;color:var(--text-secondary)">
                 <li>Open <a href="https://dash.cloudflare.com/?to=/:account/r2/overview" target="_blank" rel="noopener">Cloudflare R2</a> and activate R2 on your account.</li>
                 <li>Create an R2 bucket on Cloudflare and attach it to your site as <code>MEDIA</code> (or re-run <code>sumi deploy</code>).</li>
               </ol>`
            : `<p class="muted" style="margin:6px 0 18px;line-height:1.55">Media storage is not currently configured on this server. Check your data directory permissions or S3 storage environment variables and restart Sumi.</p>`
        }
        <div style="display:flex;justify-content:flex-end;gap:8px">
          ${
            runtimeKind === "cloudflare"
              ? `<a class="btn btn-primary btn-sm" href="https://dash.cloudflare.com/?to=/:account/r2/overview" target="_blank" rel="noopener">Open Cloudflare R2</a>`
              : ""
          }
          <button type="button" class="btn btn-sm" id="sumi-storage-close">Close</button>
        </div>
      </dialog>`
    : "";

  return `<!doctype html>
<html lang="${escapeHtml(site.lang || "en")}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(pageTitle)} | ${escapeHtml(site.title)}</title>
  ${site.avatar ? `<link rel="icon" href="${escapeHtml(site.avatar)}">\n  <link rel="apple-touch-icon" href="${escapeHtml(site.avatar)}">` : ""}
  <style>${ADMIN_CSS}</style>
  <script data-sumi-navigation type="application/json">{"root":"#admin-root","viewTransitions":true,"scroll":"top"}</script>
  <script src="/_sumi/runtime.js" defer></script>
</head>
<body>
  <div id="admin-root">
    <div class="mobile-bar">
      <a class="site-brand" href="/admin">${brandVisual}<span class="site-brand-name">${escapeHtml(site.title)}</span></a>
      <div style="display:flex;gap:8px;align-items:center">
        <a class="btn btn-primary btn-sm" href="/admin/write">Write</a>
        <button class="mobile-toggle" id="mobile-menu-btn" type="button">Menu</button>
      </div>
    </div>
    <div class="shell">
      <aside class="sidebar" id="admin-sidebar">
        <a class="site-brand" href="/" target="_blank" rel="noopener">
          ${brandVisual}
          <span class="site-brand-name">${escapeHtml(site.title)}</span>
        </a>
        <a class="write-cta" href="/admin/write">${ICONS.write}<span>Write</span></a>
        <nav class="side-nav" aria-label="Admin">
          ${navLink("posts", "/admin", "Posts", ICONS.posts)}
          ${navLink("pages", "/admin/pages", "Pages", ICONS.pages)}
          ${navLink("lists", "/admin/lists", "Lists", ICONS.lists)}
          ${navLink("replies", "/admin/replies", "Replies", ICONS.replies, pendingReplies)}
          ${site.features.feedSync ? navLink("following", "/admin/following", "Following", ICONS.following) : ""}
          ${navLink("appearance", "/admin/appearance", "Appearance", ICONS.appearance)}
          ${navLink("social", "/admin/social", "Social", ICONS.social)}
          ${navLink("settings", "/admin/settings", "Settings", ICONS.settings)}
        </nav>
        <div class="side-footer">
          <a href="/" target="_blank" rel="noopener">${ICONS.external}<span>View site</span></a>
          <form method="post" action="/auth/logout" data-sumi-navigation="false" style="margin:0">
            <button type="submit">${ICONS.logout}<span>Sign out</span></button>
          </form>
          <div class="side-version">Sumi ${escapeHtml(SUMI_VERSION)}</div>
        </div>
      </aside>
      <main class="main">
        <div class="workspace${wide ? " is-wide" : ""}">
          ${setupBanner}
          ${content}
        </div>
      </main>
    </div>${pageScriptTag}
  </div>
  <div class="toast" id="sumi-toast" role="status" aria-live="polite"></div>
  ${storageDialogHtml}
  <script>
    (function() {
      var cleanups = [];
      function registerCleanup(fn) {
        if (typeof fn === 'function') cleanups.push(fn);
      }
      function runCleanups() {
        while (cleanups.length > 0) {
          var fn = cleanups.pop();
          try { fn(); } catch (_) {}
        }
      }

      window.sumiToast = function(msg) {
        var el = document.getElementById('sumi-toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.add('is-visible');
        clearTimeout(window.__sumiToastTimer);
        window.__sumiToastTimer = setTimeout(function() { el.classList.remove('is-visible'); }, 2400);
      };
      window.sumiCopy = async function(text, label) {
        try { await navigator.clipboard.writeText(text); window.sumiToast(label || 'Copied.'); }
        catch { window.sumiToast('Could not copy to clipboard.'); }
      };
      window.sumiVisit = function(url) {
        if (window.Sumi && typeof window.Sumi.visit === 'function') {
          window.Sumi.visit(url).catch(function() { window.location.href = url; });
        } else {
          window.location.href = url;
        }
      };
      window.sumiReload = function() {
        window.sumiVisit(window.location.href);
      };
      window.sumiShowStorageGuide = function() {
        var dlg = document.getElementById('sumi-storage-dialog');
        if (dlg && typeof dlg.showModal === 'function') {
          dlg.showModal();
        } else {
          window.sumiToast('Enable Cloudflare R2 storage to upload photos and videos.');
        }
      };
      var storageClose = document.getElementById('sumi-storage-close');
      if (storageClose) {
        storageClose.addEventListener('click', function() {
          var dlg = document.getElementById('sumi-storage-dialog');
          if (dlg) dlg.close();
        });
      }

      function bootAdminPage() {
        runCleanups();
        var root = document.getElementById('admin-root');
        if (root) {
          root.querySelectorAll('form').forEach(function(form) {
            if (!form.getAttribute('action') && !form.hasAttribute('data-sumi-navigation')) {
              form.setAttribute('data-sumi-navigation', 'false');
            }
          });
        }
        var menuBtn = document.getElementById('mobile-menu-btn');
        if (menuBtn) {
          menuBtn.addEventListener('click', function() {
            var sidebar = document.getElementById('admin-sidebar');
            if (sidebar) sidebar.classList.toggle('is-open');
          });
        }
        var pageScript = document.getElementById('admin-page-script');
        if (pageScript && pageScript.textContent && pageScript.textContent.trim()) {
          try {
            var runner = new Function('sumiOnCleanup', pageScript.textContent);
            runner(registerCleanup);
          } catch (err) {
            console.error('Admin page script error:', err);
          }
        }
      }

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootAdminPage);
      } else {
        bootAdminPage();
      }
      document.addEventListener('sumi:navigate:after-swap', bootAdminPage);
    })();
  </script>
</body>
</html>`;
}

export const PASSKEY_CLIENT_HELPERS = `
function b64ToBuf(s){const p=s.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-s.length%4)%4);const b=atob(p);const a=new Uint8Array(b.length);for(let i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return a.buffer;}
function bufToB64(buf){let s='';new Uint8Array(buf).forEach(b=>s+=String.fromCharCode(b));return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');}
async function registerSumiPasskey(label) {
  if (!window.PublicKeyCredential) throw new Error('Passkeys are not supported in this browser.');
  const optRes = await fetch('/auth/passkey/register/options', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: label || 'Passkey' })
  });
  const data = await optRes.json();
  if (!optRes.ok) throw new Error(data.message || 'Could not start passkey registration.');
  const opts = data.options;
  opts.challenge = b64ToBuf(opts.challenge);
  opts.user.id = b64ToBuf(opts.user.id);
  if (opts.excludeCredentials) opts.excludeCredentials = opts.excludeCredentials.map(c => ({ ...c, id: b64ToBuf(c.id) }));
  const cred = await navigator.credentials.create({ publicKey: opts });
  const payload = {
    id: cred.id,
    rawId: bufToB64(cred.rawId),
    type: cred.type,
    response: {
      attestationObject: bufToB64(cred.response.attestationObject),
      clientDataJSON: bufToB64(cred.response.clientDataJSON),
      transports: typeof cred.response.getTransports === 'function' ? cred.response.getTransports() : []
    }
  };
  const verRes = await fetch('/auth/passkey/register/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId: data.challengeId, name: label || 'Passkey', response: payload })
  });
  if (!verRes.ok) {
    const err = await verRes.json().catch(() => ({}));
    throw new Error(err.message || 'Passkey registration failed.');
  }
  return true;
}
`;
