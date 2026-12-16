import type { AppContext } from "../core/context.js";
import {
  deriveDefaultActivityPubHandle,
  getSiteSettings,
  isFreeSubdomainUrl,
  resolveActivityPubHandleDomain,
  resolvePdsDid,
  resolvePdsHandle,
} from "../db/site.js";
import { decodeHTML } from "entities";
import { listPosts, type PostRecord, type PostStatus } from "../db/posts.js";
import { countRemainingRecoveryCodes, getOwnerAuth, hasAnyOwnerLoginMethod, listActiveTokens, listPasskeys } from "../db/auth.js";
import { sentReplyPreviews } from "./reply-previews.js";
import { listProviderSummaries } from "../syndication/credentials.js";
import { listRecentJobs } from "../db/jobs.js";
import { BUILTIN_THEME_IDS, listAllThemes } from "../themes/registry.js";
import { resolveThemeDisplay } from "../themes/accent.js";
import { getGitHubConnectionSummary } from "../github/client.js";
import { getAllBackupsStatus, type BackupTargetSummary } from "../backups/engine.js";
import { getUpdateStatus } from "../updates/engine.js";
import { isOnboardingCompleted } from "../api/v1.js";
import { orderThreadedWebmentions, serializeWebmention } from "../render/engine.js";
import { listAllWebmentions, listInboxThreads, type WebmentionStatus } from "../webmentions/db.js";
import { embeddedPdsInactiveReason, ensurePdsAccount } from "../pds/keys.js";
import { getActivityPubMove } from "../activitypub/moved.js";
import { isActivityPubHandleLocked } from "../activitypub/federation.js";
import { resolveAdminAuth } from "../auth/middleware.js";
import { escapeHtml, PASSKEY_CLIENT_HELPERS, renderAdminShell, renderThemePreviewMarkup } from "./shell.js";
import { jsonForHtmlScript, safeHttpUrl } from "../content/safe-html.js";

function formatJobType(type: string): string {
  switch (type) {
    case "syndicate:post":
      return "Cross-post";
    case "syndicate:delete":
      return "Remove cross-post";
    case "pds:notify_relay":
      return "Notify Atmosphere relay";
    case "webmention:send":
      return "Send reply notifications";
    case "webmention:verify":
      return "Verify incoming reply";
    case "activitypub:task":
      return "Fediverse delivery";
    default: {
      const cleaned = type.replace(/[:_]+/g, " ").trim();
      return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "Background task";
    }
  }
}

function formatTokenScopes(scopes: string[]): string {
  if (scopes.includes("admin")) return "Full access";
  const labels: Record<string, string> = {
    create: "Publish",
    update: "Edit",
    delete: "Delete",
    media: "Upload media",
  };
  const mapped = scopes.map((s) => labels[s] ?? s);
  return mapped.length > 0 ? mapped.join(", ") : "Read only";
}

async function requireAdminPage(c: AppContext): Promise<
  | { redirect: Response }
  | {
      runtime: AppContext["var"]["runtime"];
      origin: string;
      site: Awaited<ReturnType<typeof getSiteSettings>>;
      pendingReplies: number;
      onboarded: boolean;
    }
> {
  const auth = await resolveAdminAuth(c);
  if (!auth) {
    const path = new URL(c.req.url).pathname;
    return { redirect: c.redirect(`/admin/login?returnTo=${encodeURIComponent(path)}`) };
  }
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const [site, pendingWm, onboarded] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listAllWebmentions(runtime.db, "pending"),
    isOnboardingCompleted(runtime.db),
  ]);
  return { runtime, origin, site, pendingReplies: pendingWm.length, onboarded };
}

// --- 1. Posts list (/admin) ---

function postListLabel(post: PostRecord): string {
  if (post.title?.trim()) return post.title;
  // Use the rendered text so inline links keep their labels and attached
  // images never leak their Markdown or media paths into the list.
  for (const line of post.html.split(/<br\s*\/?>|<\/p>|\r?\n/i)) {
    const text = decodeHTML(line.replace(/<[^>]*>/g, "")).trim();
    if (!text) continue;
    const chars = Array.from(text);
    return chars.length > 72 ? chars.slice(0, 71).join("").trimEnd() + "…" : text;
  }
  if (post.photos.length) {
    const alt = post.photos[0]?.alt?.trim();
    return alt && alt.toLowerCase() !== "image" ? alt : "Photo";
  }
  if (post.videos.length) return "Video";
  return post.slug;
}

export async function handleAdminPosts(c: AppContext): Promise<Response> {
  const ctx = await requireAdminPage(c);
  if ("redirect" in ctx) return ctx.redirect;

  const filterRaw = c.req.query("status") ?? "all";
  const filter: PostStatus | "all" =
    filterRaw === "published" || filterRaw === "draft" || filterRaw === "scheduled"
      ? filterRaw
      : "all";

  const [postsRes, hasLoginMethod] = await Promise.all([
    listPosts(ctx.runtime.db, { kind: "post", status: filter, limit: 100 }),
    hasAnyOwnerLoginMethod(ctx.runtime.db),
  ]);

  const showSetupReminder = !ctx.onboarded && postsRes.total === 0 && !hasLoginMethod;

  const tab = (key: string, label: string) =>
    `<a href="/admin${key === "all" ? "" : `?status=${key}`}" class="${filter === key ? "is-active" : ""}">${label}</a>`;

  const rows =
    postsRes.items.length === 0
      ? `<div class="empty-state">No posts here yet. <a href="/admin/write">Write your first post</a>.</div>`
      : `<ul class="entry-list">${postsRes.items
          .map((post) => {
            const label = postListLabel(post);
            const badge =
              post.status === "draft"
                ? `<span class="badge">Draft</span>`
                : post.status === "scheduled"
                  ? `<span class="badge badge-warn">Scheduled</span>`
                  : "";
            const dateStr = (post.publishedAt ?? post.updatedAt).slice(0, 10);
            const cats = post.categories.length > 0 ? `<span>${post.categories.map((cat) => `#${escapeHtml(cat)}`).join(" ")}</span>` : "";
            const mediaHint =
              post.videos.length > 0
                ? `<span>${post.videos.length} video</span>`
                : post.photos.length > 0
                  ? `<span>${post.photos.length} photo${post.photos.length === 1 ? "" : "s"}</span>`
                  : "";
            return `<li class="entry-row">
              <div class="entry-main">
                <div class="entry-title-line">
                  <a class="entry-title${post.title ? "" : " entry-note"}" href="/admin/edit/${escapeHtml(post.id)}">${escapeHtml(label)}</a>
                  ${badge}
                </div>
                <div class="entry-meta">
                  <span>${escapeHtml(dateStr)}</span>
                  ${cats}
                  ${mediaHint}
                </div>
              </div>
              <div class="entry-actions">
                ${post.status === "published" ? `<a class="btn btn-ghost btn-sm" href="${escapeHtml(post.urlPath)}" target="_blank" rel="noopener">View</a>` : ""}
                <a class="btn btn-sm" href="/admin/edit/${escapeHtml(post.id)}">Edit</a>
                <button class="btn btn-ghost btn-danger btn-sm" type="button" data-delete-post="${escapeHtml(post.id)}">Delete</button>
              </div>
            </li>`;
          })
          .join("")}</ul>`;

  const content = `
    <div class="page-head">
      <h1>Posts</h1>
      <div class="page-actions">
        <a class="btn btn-primary" href="/admin/write">New post</a>
      </div>
    </div>
    <nav class="tabs" aria-label="Filter posts">
      ${tab("all", "All")}
      ${tab("published", "Published")}
      ${tab("draft", "Drafts")}
      ${tab("scheduled", "Scheduled")}
    </nav>
    ${rows}
  `;

  const script = `
    document.querySelectorAll('[data-delete-post]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/posts/' + encodeURIComponent(btn.dataset.deletePost), { method: 'DELETE' });
        if (res.ok) window.sumiReload();
        else window.sumiToast('Could not delete post.');
      });
    });
  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "posts",
      pageTitle: "Posts",
      content,
      script,
      pendingReplies: ctx.pendingReplies,
      showSetupReminder,
    })
  );
}

// --- 2. Pages list (/admin/pages) ---

export async function handleAdminPages(c: AppContext): Promise<Response> {
  const ctx = await requireAdminPage(c);
  if ("redirect" in ctx) return ctx.redirect;

  const pagesRes = await listPosts(ctx.runtime.db, { kind: "page", status: "all", limit: 100 });

  const rows =
    pagesRes.items.length === 0
      ? `<div class="empty-state">No static pages yet. Create an About or Now page.</div>`
      : `<ul class="entry-list">${pagesRes.items
          .map((page) => {
            const badge = page.status !== "published" ? `<span class="badge">${escapeHtml(page.status)}</span>` : "";
            return `<li class="entry-row">
              <div class="entry-main">
                <div class="entry-title-line">
                  <a class="entry-title" href="/admin/edit/${escapeHtml(page.id)}">${escapeHtml(page.title || page.slug)}</a>
                  ${badge}
                </div>
                <div class="entry-meta">
                  <span class="mono">${escapeHtml(page.urlPath)}</span>
                </div>
              </div>
              <div class="entry-actions">
                ${page.status === "published" ? `<a class="btn btn-ghost btn-sm" href="${escapeHtml(page.urlPath)}" target="_blank" rel="noopener">View</a>` : ""}
                <a class="btn btn-sm" href="/admin/edit/${escapeHtml(page.id)}">Edit</a>
                <button class="btn btn-ghost btn-danger btn-sm" type="button" data-delete-post="${escapeHtml(page.id)}">Delete</button>
              </div>
            </li>`;
          })
          .join("")}</ul>`;

  const content = `
    <div class="page-head">
      <h1>Pages</h1>
      <div class="page-actions">
        <a class="btn btn-primary" href="/admin/write?kind=page">New page</a>
      </div>
    </div>
    ${rows}
  `;

  const script = `
    document.querySelectorAll('[data-delete-post]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/posts/' + encodeURIComponent(btn.dataset.deletePost), { method: 'DELETE' });
        if (res.ok) window.sumiReload();
      });
    });
  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "pages",
      pageTitle: "Pages",
      content,
      script,
      pendingReplies: ctx.pendingReplies,
      runtimeKind: ctx.runtime.runtime,
      mediaEnabled: Boolean(ctx.runtime.media),
    })
  );
}

// --- 3. Replies (/admin/replies) ---

export async function handleAdminReplies(c: AppContext): Promise<Response> {
  const ctx = await requireAdminPage(c);
  if ("redirect" in ctx) return ctx.redirect;

  const view = c.req.query("tab") === "sent" ? "sent" : "inbox";
  const statusParam = c.req.query("status");
  const filter: WebmentionStatus | undefined =
    statusParam === "pending" || statusParam === "approved" || statusParam === "rejected"
      ? statusParam
      : undefined;

  let listHtml = "";
  if (view === "sent") {
    const sent = await listPosts(ctx.runtime.db, { kind: "reply", status: "all", limit: 100 });
    const previews = await sentReplyPreviews(ctx.runtime, sent.items);
    listHtml =
      sent.items.length === 0
        ? `<div class="empty-state">No replies sent yet. Replies stay separate from your main posts and feeds.</div>`
        : `<ul class="entry-list">${sent.items
            .map((reply) => {
              const parent = previews.get(reply.id);
              const snippet = reply.markdown.replace(/\s+/g, " ").trim().slice(0, 140) || reply.slug;
              const synItems = Object.entries(reply.syndication);
              const synExceptionBadges = synItems
                .filter(([, info]) => info.status !== "published")
                .map(([name, info]) => {
                  const cls = info.status === "failed" ? "badge-danger" : "";
                  const reason = info.error ? ` title="${escapeHtml(info.error)}"` : "";
                  return `<span class="badge ${cls}"${reason}>${escapeHtml(name)} (${escapeHtml(info.status)})</span>`;
                })
                .join("");
              const synRetryTargets = synItems
                .filter(([, info]) => info.status === "skipped" || info.status === "failed")
                .map(([name]) => name);
              const synPublishedNames = synItems
                .filter(([, info]) => info.status === "published")
                .map(([name]) => name);
              return `<li class="entry-row">
                <div class="entry-main">
                  ${parent ? `<div class="entry-meta">To <a href="${escapeHtml(parent.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(parent.author)}</a></div>` : ""}
                  ${parent?.text ? `<blockquote style="margin:6px 0;padding-inline-start:10px;border-inline-start:2px solid var(--accent);color:var(--text-secondary)">${escapeHtml(parent.text)}</blockquote>` : ""}
                  <div class="entry-title-line">
                    <span style="font-size:14.5px">${escapeHtml(snippet)}</span>
                    ${synExceptionBadges}
                  </div>
                  <div class="entry-meta">
                    <span>${escapeHtml((reply.publishedAt ?? reply.updatedAt).slice(0, 10))}</span>
                    ${synPublishedNames.length > 0 ? `<span>Shared to ${escapeHtml(synPublishedNames.join(", "))}</span>` : ""}
                  </div>
                </div>
                <div class="entry-actions">
                  ${reply.meta.privateReply !== true ? `<a class="btn btn-ghost btn-sm" href="${escapeHtml(reply.urlPath)}" target="_blank" rel="noopener">View</a>` : ""}
                  ${synRetryTargets.length > 0 ? `<button type="button" class="btn btn-sm" data-retry-reply="${escapeHtml(reply.id)}" data-retry-targets="${escapeHtml(synRetryTargets.join(","))}">Retry</button>` : ""}
                  <button type="button" class="btn btn-ghost btn-danger btn-sm" data-del-reply="${escapeHtml(reply.id)}">Delete</button>
                </div>
              </li>`;
            })
            .join("")}</ul>`;
  } else {
    const inbox = await listInboxThreads(ctx.runtime.db, filter);
    const items = orderThreadedWebmentions(inbox.map((wm) => serializeWebmention(wm, ctx.site)), true);
    listHtml =
      items.length === 0
        ? `<div class="empty-state">No replies yet. Replies and mentions from other sites and the fediverse appear here.</div>`
        : `<ul class="entry-list">${items
            .map((wm) => {
              const statusBadge =
                wm.status === "pending"
                  ? `<span class="badge badge-warn">Pending</span>`
                  : wm.status === "rejected"
                    ? `<span class="badge badge-danger">Hidden</span>`
                    : "";
              const kindBadge = wm.kind === "mention" ? `<span class="badge">Mention</span>` : "";
              const safeAuthorHref = safeHttpUrl(wm.authorUrl ?? wm.sourceUrl);
              const safeTargetHref = safeHttpUrl(wm.targetUrl);
              return `<li class="entry-row"${wm.depth ? ` style="margin-inline-start:${wm.depth * 16}px;border-inline-start:2px solid var(--line);padding-inline-start:12px"` : ""}>
                <div class="entry-main">
                  <div class="entry-title-line">
                    ${safeAuthorHref ? `<a class="entry-title" href="${escapeHtml(safeAuthorHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(wm.authorName ?? wm.sourceUrl)}</a>` : `<span class="entry-title">${escapeHtml(wm.authorName ?? wm.sourceUrl)}</span>`}
                    ${kindBadge}
                    ${statusBadge}
                  </div>
                  ${wm.contentText ? `<p style="margin:6px 0 4px;font-size:13.5px;color:var(--text-secondary)">${escapeHtml(wm.contentText)}</p>` : ""}
                  <div class="entry-meta">
                    <span>On ${safeTargetHref ? `<a href="${escapeHtml(safeTargetHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(wm.targetUrl)}</a>` : escapeHtml(wm.targetUrl)}</span>
                  </div>
                </div>
                <div class="entry-actions">
                  <button type="button" class="btn btn-sm" data-reply-to="${escapeHtml(wm.sourceUrl)}">Reply</button>
                  ${wm.status !== "approved" ? `<button type="button" class="btn btn-sm" data-wm-status="approved" data-wm-id="${escapeHtml(wm.id)}">Approve</button>` : ""}
                  ${wm.status !== "rejected" ? `<button type="button" class="btn btn-ghost btn-sm" data-wm-status="rejected" data-wm-id="${escapeHtml(wm.id)}">Hide</button>` : ""}
                  <button type="button" class="btn btn-ghost btn-danger btn-sm" data-wm-del="${escapeHtml(wm.id)}">Delete</button>
                </div>
              </li>`;
            })
            .join("")}</ul>`;
  }

  const content = `
    <div class="page-head">
      <h1>Replies</h1>
      <div class="page-actions">
        <button type="button" class="btn" id="sync-replies-btn">Sync replies</button>
        <button type="button" class="btn btn-primary" id="toggle-reply-composer">New reply</button>
      </div>
    </div>

    <section class="panel" id="reply-composer" style="display:none">
      <h2>Send a reply</h2>
      <form id="reply-form" data-sumi-navigation="false">
        <div class="field">
          <label for="rp-url">In reply to (blog, Mastodon or Bluesky URL)</label>
          <input id="rp-url" type="url" placeholder="https://..." required>
        </div>
        <div class="field">
          <label for="rp-body">Reply</label>
          <textarea id="rp-body" style="min-height:96px" placeholder="Write your reply..." required></textarea>
          <div class="hint">Stored separately from your main posts and delivered via Webmention, ActivityPub, ATProto PDS or connected syndication.</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          <button type="submit" class="btn btn-primary">Send reply</button>
          <button type="button" class="btn btn-ghost" id="cancel-reply-composer">Cancel</button>
        </div>
      </form>
    </section>

    <nav class="tabs" aria-label="Replies tabs">
      <a href="/admin/replies" class="${view === "inbox" && !filter ? "is-active" : ""}">Inbox</a>
      <a href="/admin/replies?status=pending" class="${view === "inbox" && filter === "pending" ? "is-active" : ""}">Pending</a>
      <a href="/admin/replies?status=rejected" class="${view === "inbox" && filter === "rejected" ? "is-active" : ""}">Hidden</a>
      <a href="/admin/replies?tab=sent" class="${view === "sent" ? "is-active" : ""}">Sent</a>
    </nav>
    ${listHtml}
  `;

  const script = `
    var composer = document.getElementById('reply-composer');
    var urlInput = document.getElementById('rp-url');
    var bodyInput = document.getElementById('rp-body');
    function openComposer(targetUrl) {
      composer.style.display = 'block';
      if (targetUrl) urlInput.value = targetUrl;
      (targetUrl ? bodyInput : urlInput).focus();
    }
    document.getElementById('toggle-reply-composer').addEventListener('click', function() { openComposer(''); });
    document.getElementById('sync-replies-btn').addEventListener('click', async function() {
      var btn = document.getElementById('sync-replies-btn');
      btn.disabled = true;
      window.sumiToast('Syncing social replies...');
      var res = await fetch('/api/v1/replies/sync', { method: 'POST' });
      btn.disabled = false;
      if (res.ok) {
        var data = await res.json();
        window.sumiToast('Synced ' + (data.syncedReplies || 0) + ' replies.');
        if (data.syncedReplies > 0) setTimeout(function() { window.sumiReload(); }, 400);
      } else {
        window.sumiToast('Could not sync replies.');
      }
    });
    document.getElementById('cancel-reply-composer').addEventListener('click', function() { composer.style.display = 'none'; });
    document.querySelectorAll('[data-reply-to]').forEach(function(btn) {
      btn.addEventListener('click', function() { openComposer(btn.dataset.replyTo); });
    });
    document.getElementById('reply-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var res = await fetch('/api/v1/posts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'reply',
          inReplyTo: urlInput.value.trim(),
          markdown: bodyInput.value.trim(),
          status: 'published'
        })
      });
      if (res.ok) {
        window.sumiToast('Reply sent.');
        window.sumiVisit('/admin/replies?tab=sent');
      } else {
        window.sumiToast('Could not send reply.');
      }
    });
    document.querySelectorAll('[data-wm-status]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/webmentions/' + encodeURIComponent(btn.dataset.wmId), {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: btn.dataset.wmStatus })
        });
        if (res.ok) window.sumiReload();
      });
    });
    document.querySelectorAll('[data-wm-del]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/webmentions/' + encodeURIComponent(btn.dataset.wmDel), { method: 'DELETE' });
        if (res.ok) window.sumiReload();
      });
    });
    document.querySelectorAll('[data-retry-reply]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        btn.disabled = true;
        var res = await fetch('/api/v1/posts/' + encodeURIComponent(btn.dataset.retryReply) + '/syndicate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targets: btn.dataset.retryTargets.split(',') })
        });
        window.sumiToast(res.ok ? 'Retrying cross-posting.' : 'Could not retry cross-posting.');
        if (!res.ok) btn.disabled = false;
      });
    });
    document.querySelectorAll('[data-del-reply]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/posts/' + encodeURIComponent(btn.dataset.delReply), { method: 'DELETE' });
        if (res.ok) window.sumiReload();
      });
    });
  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "replies",
      pageTitle: "Replies",
      content,
      script,
      pendingReplies: ctx.pendingReplies,
      runtimeKind: ctx.runtime.runtime,
      mediaEnabled: Boolean(ctx.runtime.media),
    })
  );
}

// --- 5. Appearance (/admin/appearance) ---

export async function handleAdminAppearance(c: AppContext): Promise<Response> {
  const ctx = await requireAdminPage(c);
  if ("redirect" in ctx) return ctx.redirect;

  const [themes, github] = await Promise.all([
    listAllThemes(ctx.runtime.db),
    getGitHubConnectionSummary(ctx.runtime.db),
  ]);
  const rawAccent = typeof ctx.site.themeSettings.accentColor === "string" ? ctx.site.themeSettings.accentColor.trim() : "";
  const hasCustomAccent = /^#[0-9a-fA-F]{3,6}$/.test(rawAccent);
  const accentColor = hasCustomAccent ? rawAccent : "#9a3b26";
  const display = resolveThemeDisplay(ctx.site.themeSettings);

  const themeCards = themes
    .map((t) => {
      const selected = t.id === ctx.site.themeId ? " is-selected" : "";
      const ghMeta =
        t.source === "github" && t.githubRepo
          ? `<div style="margin-top:6px;font-size:12px;color:var(--muted);display:flex;flex-direction:column;gap:4px">
              <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(t.githubRepo)}${t.githubBranch ? `@${escapeHtml(t.githubBranch)}` : ""}${t.githubCommitSha ? ` · ${escapeHtml(t.githubCommitSha.slice(0, 7))}` : ""}</span>
              <span style="display:flex;align-items:center;gap:8px;flex-wrap:wrap" data-theme-controls>
                <span class="btn btn-ghost btn-sm" role="button" tabindex="0" data-sync-theme="${escapeHtml(t.id)}" style="padding:2px 7px;font-size:12px">Sync</span>
                <label style="display:inline-flex;align-items:center;gap:4px;margin:0;cursor:pointer;font-size:12px" data-auto-wrap>
                  <input type="checkbox" data-auto-update-theme="${escapeHtml(t.id)}"${t.githubAutoUpdate ? " checked" : ""}> Auto-update
                </label>
              </span>
              ${t.githubLastError ? `<span style="color:var(--danger);font-size:11.5px">${escapeHtml(t.githubLastError)}</span>` : ""}
            </div>`
          : "";
      return `<button type="button" class="theme-card${selected}" data-theme-id="${escapeHtml(t.id)}">
        ${renderThemePreviewMarkup(t.id, ctx.site.title, accentColor)}
        <div class="theme-card-meta">
          <div class="theme-card-name" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
            <span>${escapeHtml(t.name)}${t.source !== "builtin" ? ` <span class="badge">${escapeHtml(t.source)}</span>` : ""}</span>
            ${t.source !== "builtin" ? `<span class="btn btn-ghost btn-danger btn-sm" role="button" tabindex="0" data-delete-theme="${escapeHtml(t.id)}" style="padding:2px 7px;font-size:12px">Remove</span>` : ""}
          </div>
          <div class="theme-card-desc">${escapeHtml(t.manifest.description ?? "")}</div>
          ${ghMeta}
        </div>
      </button>`;
    })
    .join("");

  const accentPresets = [
    { name: "Terracotta", hex: "#9a3b26" },
    { name: "Slate", hex: "#2b5b84" },
    { name: "Forest", hex: "#2f6b4f" },
    { name: "Plum", hex: "#6c3d72" },
    { name: "Ochre", hex: "#a66a1e" },
    { name: "Charcoal", hex: "#2c2c2c" },
  ];
  const swatchesHtml = accentPresets
    .map((p) => {
      const active = hasCustomAccent && p.hex.toLowerCase() === accentColor.toLowerCase();
      return `<button type="button" class="ap-swatch" data-swatch="${p.hex}" title="${p.name}" style="width:28px;height:28px;border-radius:50%;border:2px solid ${active ? "var(--text)" : "transparent"};background:${p.hex};cursor:pointer;padding:0"></button>`;
    })
    .join("");

  const content = `
    <div class="page-head">
      <h1>Appearance</h1>
      <a class="btn btn-ghost" href="/" target="_blank" rel="noopener">View site</a>
    </div>

    <form id="appearance-form" data-sumi-navigation="false">
      <section class="panel">
        <h2>Theme &amp; colour</h2>
        <input type="hidden" id="ap-theme-id" value="${escapeHtml(ctx.site.themeId)}">
        <div class="theme-grid" id="ap-theme-grid">${themeCards}</div>
        <div class="field" style="margin-top:18px">
          <label for="ap-accent">Accent colour</label>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <button type="button" class="btn btn-sm ap-swatch-default" id="ap-accent-default" data-swatch="" style="border-color:${!hasCustomAccent ? "var(--text)" : "var(--line-strong)"};font-weight:${!hasCustomAccent ? "600" : "500"}">Theme default</button>
            ${swatchesHtml}
            <input id="ap-accent" type="color" value="${escapeHtml(accentColor)}" title="Custom colour" style="width:34px;height:28px;padding:2px;cursor:pointer">
          </div>
          <div class="hint">Custom colours are automatically adjusted for readable contrast in light and dark mode.</div>
        </div>
        <details style="margin-top:16px;border-top:1px solid var(--line);padding-top:12px">
          <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Install a custom theme</summary>
          ${
            !ctx.runtime.media
              ? `<div style="margin-top:14px">
                  <p class="muted" style="margin:0 0 10px">Custom themes require storage to be enabled on your site so stylesheets, fonts and static files can be served efficiently.</p>
                  <button type="button" class="btn btn-sm" id="ap-theme-storage-btn">Enable storage</button>
                </div>`
              : `<div style="margin-top:14px">
            <h3 style="margin:0 0 8px;font-size:14.5px">From GitHub</h3>
            <p class="muted" style="margin-top:0">Public repositories work right away. Connect GitHub below to install themes from private repositories.</p>
            <div style="padding:8px 0 12px;margin-bottom:14px;border-bottom:1px solid var(--line)">
              ${
                github.connected
                  ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
                      <span style="font-size:13px">GitHub connected as <strong>@${escapeHtml(github.accountLogin || "github")}</strong></span>
                      <div style="display:flex;gap:8px;align-items:center">
                        <button type="button" class="btn btn-sm" id="ap-gh-load-repos">Browse repositories</button>
                        <button type="button" class="btn btn-ghost btn-danger btn-sm" id="ap-gh-disconnect">Disconnect</button>
                      </div>
                    </div>
                    <div id="ap-gh-repo-picker-wrap" style="display:none;margin-top:10px">
                      <select id="ap-gh-repo-picker" style="max-width:360px"><option value="">Choose a repository...</option></select>
                    </div>`
                  : `<details>
                      <summary style="cursor:pointer;font-size:13px;color:var(--text)">Connect GitHub (for private repositories)</summary>
                      <div style="margin-top:10px">
                        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                          <input id="ap-gh-token" type="password" placeholder="Fine-grained personal access token" style="flex:1;min-width:220px">
                          <button type="button" class="btn btn-sm" id="ap-gh-connect">Connect</button>
                        </div>
                        <div class="hint">Create a fine-grained token with <strong>Contents (Read-only)</strong> on <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub</a>.</div>
                      </div>
                    </details>`
              }
            </div>
            <div class="field-row">
              <div class="field">
                <label for="ap-gh-repo">Repository</label>
                <input id="ap-gh-repo" type="text" placeholder="owner/theme-repo">
              </div>
              <div class="field">
                <label for="ap-gh-branch">Branch (optional)</label>
                <input id="ap-gh-branch" type="text" placeholder="main">
              </div>
              <div class="field">
                <label for="ap-gh-path">Subfolder (optional)</label>
                <input id="ap-gh-path" type="text" placeholder="theme">
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:16px">
              <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;font-size:13.5px">
                <input type="checkbox" id="ap-gh-auto-update"> Auto-update when the repository changes
              </label>
              <button type="button" class="btn btn-sm" id="ap-gh-install-btn">Install from GitHub</button>
            </div>

            <div style="border-top:1px solid var(--line);padding-top:14px">
              <h3 style="margin:0 0 8px;font-size:14.5px">From a local folder</h3>
              <p class="muted" style="margin-top:0">Choose a local folder containing theme templates (such as <code>layout.liquid</code>, <code>home.liquid</code>, <code>post.liquid</code>, <code>style.css</code> and an optional <code>theme.json</code>). Any template you leave out falls back to Editorial.</p>
              <div class="field-row">
                <div class="field">
                  <label for="ap-custom-theme-name">Theme name (optional)</label>
                  <input id="ap-custom-theme-name" type="text" placeholder="My custom theme">
                </div>
                <div class="field">
                  <label for="ap-custom-theme-files">Theme folder</label>
                  <input id="ap-custom-theme-files" type="file" webkitdirectory multiple>
                </div>
              </div>
              <button type="button" class="btn btn-sm" id="ap-upload-theme-btn">Upload theme</button>
            </div>
          </div>`
          }
        </details>
      </section>

      <section class="panel">
        <h2>Display</h2>
        <div class="field-row">
          <div class="field">
            <label for="ap-font-style">Typography</label>
            <select id="ap-font-style">
              <option value="theme"${display.fontStyle === "theme" ? " selected" : ""}>Theme default</option>
              <option value="serif"${display.fontStyle === "serif" ? " selected" : ""}>Serif</option>
              <option value="sans"${display.fontStyle === "sans" ? " selected" : ""}>Sans-serif</option>
              <option value="mono"${display.fontStyle === "mono" ? " selected" : ""}>Monospace</option>
            </select>
          </div>
          <div class="field">
            <label for="ap-home-post-style">Homepage posts</label>
            <select id="ap-home-post-style">
              <option value="excerpts"${display.homePostStyle === "excerpts" ? " selected" : ""}>Summaries</option>
              <option value="full"${display.homePostStyle === "full" ? " selected" : ""}>Full posts</option>
            </select>
          </div>
        </div>
        <div class="panel-rows" style="margin-top:6px">
          <div class="panel-row">
            <div>
              <strong>Show replies on posts</strong>
              <div class="hint">Display incoming replies and reply links below each post.</div>
            </div>
            <label class="toggle"><input type="checkbox" id="ap-show-replies"${display.showReplies ? " checked" : ""}><span class="toggle-track"></span></label>
          </div>
          <div class="panel-row">
            <div>
              <strong>Show "Also on" links</strong>
              <div class="hint">Display links to cross-posted copies below each post.</div>
            </div>
            <label class="toggle"><input type="checkbox" id="ap-show-syndication"${display.showSyndicationLinks ? " checked" : ""}><span class="toggle-track"></span></label>
          </div>
          <div class="panel-row">
            <div>
              <strong>Show feed links</strong>
              <div class="hint">Show RSS and JSON Feed links in the header and footer.</div>
            </div>
            <label class="toggle"><input type="checkbox" id="ap-show-feeds"${display.showFeedLinks ? " checked" : ""}><span class="toggle-track"></span></label>
          </div>
          <div class="panel-row">
            <div>
              <strong>Show categories</strong>
              <div class="hint">Display the topic bar and category tags on posts.</div>
            </div>
            <label class="toggle"><input type="checkbox" id="ap-show-categories"${display.showCategories ? " checked" : ""}><span class="toggle-track"></span></label>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2>Menu links</h2>
          <button type="button" class="btn btn-sm" id="ap-add-nav">Add link</button>
        </div>
        <div id="ap-nav-rows" style="display:flex;flex-direction:column;gap:8px;margin-bottom:8px"></div>
        <div class="hint">Leave empty to show your published pages automatically.</div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2>Profile links</h2>
          <button type="button" class="btn btn-sm" id="ap-add-social">Add link</button>
        </div>
        <div id="ap-social-rows" style="display:flex;flex-direction:column;gap:8px;margin-bottom:8px"></div>
        <div class="hint">Links to your other profiles across the web (automatically verified with rel="me").</div>
      </section>

      <button type="submit" class="btn btn-primary">Save links</button>
    </form>
  `;

  const script = `
    async function saveThemeSetting(patch, message) {
      var res = await fetch('/api/v1/site', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch)
      });
      window.sumiToast(res.ok ? message : 'Could not update appearance.');
    }
    function setAccent(hex, persist) {
      var isDefault = !hex;
      if (!isDefault) document.getElementById('ap-accent').value = hex;
      document.querySelectorAll('.theme-preview').forEach(function(p) {
        if (isDefault) p.style.removeProperty('--preview-accent');
        else p.style.setProperty('--preview-accent', hex);
      });
      document.querySelectorAll('.ap-swatch').forEach(function(s) {
        s.style.borderColor = !isDefault && s.dataset.swatch.toLowerCase() === hex.toLowerCase() ? 'var(--text)' : 'transparent';
      });
      var defBtn = document.getElementById('ap-accent-default');
      if (defBtn) {
        defBtn.style.borderColor = isDefault ? 'var(--text)' : 'var(--line-strong)';
        defBtn.style.fontWeight = isDefault ? '600' : '500';
      }
      if (persist) {
        saveThemeSetting({ themeSettings: { accentColor: hex } }, isDefault ? 'Reset to theme default colour.' : 'Accent colour updated.');
      }
    }
    document.querySelectorAll('#ap-theme-grid .theme-card').forEach(function(card) {
      card.addEventListener('click', function() {
        var nextTheme = card.dataset.themeId;
        var currentTheme = document.getElementById('ap-theme-id').value;
        document.querySelectorAll('#ap-theme-grid .theme-card').forEach(function(c) { c.classList.remove('is-selected'); });
        card.classList.add('is-selected');
        document.getElementById('ap-theme-id').value = nextTheme;
        if (nextTheme !== currentTheme) {
          saveThemeSetting({ themeId: nextTheme }, 'Theme updated.');
        }
      });
    });
    document.querySelectorAll('.ap-swatch').forEach(function(btn) {
      btn.addEventListener('click', function() { setAccent(btn.dataset.swatch, true); });
    });
    var apAccentDefault = document.getElementById('ap-accent-default');
    if (apAccentDefault) {
      apAccentDefault.addEventListener('click', function() { setAccent('', true); });
    }
    document.getElementById('ap-accent').addEventListener('input', function(e) { setAccent(e.target.value, false); });
    document.getElementById('ap-accent').addEventListener('change', function(e) { setAccent(e.target.value, true); });
    document.getElementById('ap-font-style').addEventListener('change', function(e) {
      saveThemeSetting({ themeSettings: { fontStyle: e.target.value } }, 'Typography updated.');
    });
    document.getElementById('ap-home-post-style').addEventListener('change', function(e) {
      saveThemeSetting({ themeSettings: { homePostStyle: e.target.value } }, 'Homepage display updated.');
    });
    [
      ['ap-show-replies', 'showReplies'],
      ['ap-show-syndication', 'showSyndicationLinks'],
      ['ap-show-feeds', 'showFeedLinks'],
      ['ap-show-categories', 'showCategories']
    ].forEach(function(pair) {
      var el = document.getElementById(pair[0]);
      if (!el) return;
      el.addEventListener('change', function() {
        var patch = {};
        patch[pair[1]] = el.checked;
        saveThemeSetting({ themeSettings: patch }, 'Display settings updated.');
      });
    });

    function createLinkRow(container, name, url, urlPlaceholder) {
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
      row.innerHTML =
        '<input type="text" data-link-name placeholder="Label" style="flex:1;min-width:130px">' +
        '<input type="text" data-link-url placeholder="' + urlPlaceholder + '" style="flex:2;min-width:200px">' +
        '<button type="button" class="btn btn-ghost btn-sm" data-remove-row>Remove</button>';
      row.querySelector('[data-link-name]').value = name || '';
      row.querySelector('[data-link-url]').value = url || '';
      row.querySelector('[data-remove-row]').addEventListener('click', function() { row.remove(); });
      container.appendChild(row);
    }

    var navContainer = document.getElementById('ap-nav-rows');
    var socialContainer = document.getElementById('ap-social-rows');
    ${jsonForHtmlScript(ctx.site.navigation)}.forEach(function(item) {
      createLinkRow(navContainer, item.name, item.url, '/about/');
    });
    ${jsonForHtmlScript(ctx.site.social)}.forEach(function(item) {
      createLinkRow(socialContainer, item.name, item.url, 'https://...');
    });
    document.getElementById('ap-add-nav').addEventListener('click', function() {
      createLinkRow(navContainer, '', '', '/about/');
    });
    document.getElementById('ap-add-social').addEventListener('click', function() {
      createLinkRow(socialContainer, '', '', 'https://...');
    });

    function collectLinks(container, relMe) {
      return Array.from(container.children).map(function(row) {
        var name = row.querySelector('[data-link-name]').value.trim();
        var url = row.querySelector('[data-link-url]').value.trim();
        if (!name || !url) return null;
        return relMe ? { name: name, url: url, relMe: true } : { name: name, url: url };
      }).filter(Boolean);
    }

    document.querySelectorAll('[data-theme-controls], [data-auto-wrap]').forEach(function(el) {
      el.addEventListener('click', function(e) { e.stopPropagation(); });
    });

    document.querySelectorAll('[data-sync-theme]').forEach(function(btn) {
      btn.addEventListener('click', async function(e) {
        e.stopPropagation();
        e.preventDefault();
        var themeId = btn.dataset.syncTheme;
        window.sumiToast('Syncing theme from GitHub...');
        var res = await fetch('/api/v1/themes/' + encodeURIComponent(themeId) + '/sync', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: false })
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast(data.updated ? 'Theme updated from GitHub.' : 'Theme is already up to date.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'Could not sync theme.');
        }
      });
    });

    document.querySelectorAll('[data-auto-update-theme]').forEach(function(cb) {
      cb.addEventListener('change', async function(e) {
        e.stopPropagation();
        var themeId = cb.dataset.autoUpdateTheme;
        var res = await fetch('/api/v1/themes/' + encodeURIComponent(themeId), {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoUpdate: cb.checked })
        });
        if (res.ok) {
          window.sumiToast(cb.checked ? 'Auto-update enabled.' : 'Auto-update paused.');
        } else {
          cb.checked = !cb.checked;
          window.sumiToast('Could not update setting.');
        }
      });
    });

    var themeStorageBtn = document.getElementById('ap-theme-storage-btn');
    if (themeStorageBtn) {
      themeStorageBtn.addEventListener('click', function() {
        window.sumiShowStorageGuide();
      });
    }

    var ghConnectBtn = document.getElementById('ap-gh-connect');
    if (ghConnectBtn) {
      ghConnectBtn.addEventListener('click', async function() {
        var token = (document.getElementById('ap-gh-token').value || '').trim();
        if (!token) { window.sumiToast('Enter a GitHub token first.'); return; }
        window.sumiToast('Verifying GitHub token...');
        var res = await fetch('/api/v1/integrations/github', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accessToken: token, authKind: 'pat' })
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Connected GitHub.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'Could not connect GitHub.');
        }
      });
    }

    var ghDisconnectBtn = document.getElementById('ap-gh-disconnect');
    if (ghDisconnectBtn) {
      ghDisconnectBtn.addEventListener('click', async function() {
        if (!confirm('Disconnect GitHub from this site?')) return;
        var res = await fetch('/api/v1/integrations/github', { method: 'DELETE' });
        if (res.ok) {
          window.sumiToast('GitHub disconnected.');
          setTimeout(function() { window.sumiReload(); }, 300);
        }
      });
    }

    var ghLoadReposBtn = document.getElementById('ap-gh-load-repos');
    if (ghLoadReposBtn) {
      ghLoadReposBtn.addEventListener('click', async function() {
        window.sumiToast('Loading GitHub repositories...');
        var res = await fetch('/api/v1/integrations/github/repos');
        var data = await res.json().catch(function() { return {}; });
        if (!res.ok) {
          window.sumiToast(data.message || 'Could not load repositories.');
          return;
        }
        var picker = document.getElementById('ap-gh-repo-picker');
        var wrap = document.getElementById('ap-gh-repo-picker-wrap');
        picker.innerHTML = '<option value="">Choose a repository...</option>';
        (data.repos || []).forEach(function(r) {
          var opt = document.createElement('option');
          opt.value = r.fullName;
          opt.dataset.branch = r.defaultBranch || 'main';
          opt.textContent = r.fullName + (r.private ? ' (private)' : '');
          picker.appendChild(opt);
        });
        wrap.style.display = 'block';
        picker.onchange = function() {
          if (!picker.value) return;
          document.getElementById('ap-gh-repo').value = picker.value;
          var sel = picker.options[picker.selectedIndex];
          if (sel && sel.dataset.branch && !document.getElementById('ap-gh-branch').value) {
            document.getElementById('ap-gh-branch').value = sel.dataset.branch;
          }
        };
      });
    }

    var ghInstallBtn = document.getElementById('ap-gh-install-btn');
    if (ghInstallBtn) {
      ghInstallBtn.addEventListener('click', async function() {
        var repo = (document.getElementById('ap-gh-repo').value || '').trim();
        if (!repo) { window.sumiToast('Enter a GitHub repository (owner/repo).'); return; }
        window.sumiToast('Installing theme from GitHub...');
        var res = await fetch('/api/v1/themes/github', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            repo: repo,
            branch: (document.getElementById('ap-gh-branch').value || '').trim() || undefined,
            path: (document.getElementById('ap-gh-path').value || '').trim() || undefined,
            autoUpdate: Boolean(document.getElementById('ap-gh-auto-update').checked)
          })
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Installed theme "' + (data.name || repo) + '".');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'Could not install theme from GitHub.');
        }
      });
    }

    document.querySelectorAll('[data-delete-theme]').forEach(function(rm) {
      rm.addEventListener('click', async function(e) {
        e.stopPropagation();
        e.preventDefault();
        var themeId = rm.dataset.deleteTheme;
        if (!confirm('Remove the custom theme "' + themeId + '"?')) return;
        var res = await fetch('/api/v1/themes/' + encodeURIComponent(themeId), { method: 'DELETE' });
        if (res.ok) {
          if (document.getElementById('ap-theme-id').value === themeId) {
            await fetch('/api/v1/site', {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ themeId: 'editorial' })
            });
          }
          window.sumiToast('Theme removed.');
          setTimeout(function() { window.sumiReload(); }, 300);
        } else {
          window.sumiToast('Could not remove theme.');
        }
      });
    });

    var uploadThemeBtn = document.getElementById('ap-upload-theme-btn');
    if (uploadThemeBtn) {
      uploadThemeBtn.addEventListener('click', async function() {
        var input = document.getElementById('ap-custom-theme-files');
        if (!input || !input.files || input.files.length === 0) {
          window.sumiToast('Choose a theme folder first.');
          return;
        }
        var filesMap = {};
        var manifest = {};
        var folderName = '';
        var binaryExtRe = /\\.(png|jpe?g|webp|gif|ico|woff2?|ttf|otf|avif)$/i;
        var textExtRe = /\\.(liquid|css|js|json|html|svg|txt|xml|webmanifest)$/i;
        for (var i = 0; i < input.files.length; i++) {
          var f = input.files[i];
          var rel = (f.webkitRelativePath || f.name);
          if (!folderName && rel.indexOf('/') !== -1) folderName = rel.split('/')[0];
          var clean = rel.replace(/^[^/]+\\//, '');
          if (!clean) continue;
          var segs = clean.split('/');
          if (segs.some(function(s) { return !s || s === 'node_modules' || s === 'dist' || (s.startsWith('.') && s !== '.well-known'); })) continue;
          if (f.size > 1024 * 1024) continue;
          var isAasa = segs.length >= 3 && segs[0] === 'public' && segs[segs.length - 2] === '.well-known' && segs[segs.length - 1].toLowerCase() === 'apple-app-site-association';
          if (binaryExtRe.test(clean)) {
            var dataUrl = await new Promise(function(resolve, reject) {
              var reader = new FileReader();
              reader.onload = function() { resolve(String(reader.result || '')); };
              reader.onerror = function() { reject(reader.error); };
              reader.readAsDataURL(f);
            });
            var comma = dataUrl.indexOf(',');
            if (comma !== -1) filesMap[clean] = 'base64:' + dataUrl.slice(comma + 1);
            continue;
          }
          if (!textExtRe.test(clean) && !isAasa) continue;
          var text = await f.text();
          if (clean === 'theme.json') {
            try { manifest = JSON.parse(text); } catch (_) {}
          } else {
            filesMap[clean] = text;
          }
        }
        if (Object.keys(filesMap).length === 0) {
          window.sumiToast('No .liquid or .css files found in that folder.');
          return;
        }
        var nameInput = document.getElementById('ap-custom-theme-name').value.trim();
        var themeName = nameInput || manifest.name || folderName || 'Custom Theme';
        var themeId = (manifest.id || themeName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom-theme';
        var builtinIds = ${jsonForHtmlScript(Array.from(BUILTIN_THEME_IDS))};
        if (builtinIds.indexOf(themeId) !== -1) themeId = themeId + '-custom';
        var res = await fetch('/api/v1/themes/' + encodeURIComponent(themeId), {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: themeName, manifest: manifest, files: filesMap })
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Theme "' + themeName + '" installed.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'Could not install theme.');
        }
      });
    }

    document.getElementById('appearance-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var res = await fetch('/api/v1/site', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          navigation: collectLinks(navContainer, false),
          social: collectLinks(socialContainer, true)
        })
      });
      window.sumiToast(res.ok ? 'Links saved.' : 'Could not save links.');
    });
  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "appearance",
      pageTitle: "Appearance",
      content,
      script,
      pendingReplies: ctx.pendingReplies,
      runtimeKind: ctx.runtime.runtime,
      mediaEnabled: Boolean(ctx.runtime.media),
    })
  );
}

// --- 6. Social & Federation (/admin/social) ---

export async function handleAdminSocial(c: AppContext): Promise<Response> {
  const ctx = await requireAdminPage(c);
  if ("redirect" in ctx) return ctx.redirect;

  const [pdsAccount, pdsInactiveReason, apHandleLocked, apMove] = await Promise.all([
    ctx.site.features.atprotoPds
      ? ensurePdsAccount(ctx.runtime.db, ctx.site, ctx.origin)
      : Promise.resolve(null),
    embeddedPdsInactiveReason(ctx.runtime.db),
    isActivityPubHandleLocked(ctx.runtime.db),
    getActivityPubMove(ctx.runtime.db),
  ]);
  const apHandleIsLocked = apHandleLocked;

  const siteHost = new URL(ctx.site.url || ctx.origin).hostname;
  const onFreeSubdomain = isFreeSubdomainUrl(ctx.site.url || ctx.origin);
  const apRequiresCustomDomain = onFreeSubdomain && !ctx.site.features.activitypub;
  const pdsRequiresCustomDomain = onFreeSubdomain && !ctx.site.features.atprotoPds;
  const fallbackApHandle = deriveDefaultActivityPubHandle(ctx.site.url || ctx.origin);
  const apHandle = ctx.site.activitypubConfig.handle || fallbackApHandle;
  const apDomain = ctx.site.activitypubConfig.domain || "";
  const effectiveApDomain = resolveActivityPubHandleDomain(ctx.site, ctx.origin) || siteHost;
  const effectivePdsHandle = resolvePdsHandle(ctx.site, ctx.origin) || siteHost;
  const defaultPdsDidPlaceholder = resolvePdsDid({ url: ctx.site.url, pdsConfig: { ...ctx.site.pdsConfig, did: null } }, ctx.origin) || `did:web:${siteHost}`;
  const mediaEnabled = Boolean(ctx.runtime.media);
  const storageHeading =
    ctx.runtime.runtime === "cloudflare"
      ? "Photo and video storage (Cloudflare R2) is not enabled"
      : "Photo and video storage is not enabled";

  const { summaries: providerSummaries, bufferFreshness } = await listProviderSummaries(ctx.runtime, ctx.site);
  const providerByName = new Map(providerSummaries.map((p) => [p.provider, p]));
  const activeTargets = new Set(ctx.site.syndicationConfig.targets.map((t) => t.trim().toLowerCase()));
  const oauthConnected = c.req.query("connected") ?? "";
  const oauthError = c.req.query("oauthError") ?? "";
  const mastoMigrated = c.req.query("masto_migrated") === "1";
  const mastoMigrateError = c.req.query("masto_migrate_error") ?? "";
  const mastoMigLinked = Number(c.req.query("linked") ?? 0);
  const mastoMigPosts = Number(c.req.query("posts") ?? 0);
  const mastoMigReplies = Number(c.req.query("replies") ?? 0);
  const mastoMigFollows = Number(c.req.query("follows") ?? 0);
  const mastoMigSkippedMedia = Number(c.req.query("skipped_media") ?? 0);

  const linkedAliases = ctx.site.activitypubConfig.alsoKnownAs ?? [];
  let linkedMastoOrigin = "";
  let linkedMastoHost = "";
  if (linkedAliases[0]) {
    try {
      const u = new URL(linkedAliases[0]);
      linkedMastoOrigin = u.origin;
      linkedMastoHost = u.hostname;
    } catch {
      // ignore malformed alias
    }
  }
  const fullApHandle = `@${apHandle}@${effectiveApDomain}`;
  const mastoDetailsOpen = mastoMigrated || Boolean(mastoMigrateError) ? " open" : "";
  const pdsAlreadyMigrated = Boolean(pdsAccount?.did.startsWith("did:plc:") && pdsAccount.active);
  const pdsInactiveLabels = { transfer: "Pending transfer", moved: "Moved", deactivated: "Deactivated" } as const;
  const pdsStatusBadge =
    pdsAccount && pdsInactiveReason
      ? `<span class="badge badge-warn" style="margin-left:8px">${pdsInactiveLabels[pdsInactiveReason]}</span>`
      : "";

  const mastoInfo = providerByName.get("mastodon");
  const bskyInfo = providerByName.get("bluesky");
  const pixInfo = providerByName.get("pixelfed");
  const flickrInfo = providerByName.get("flickr");
  const bufferInfo = providerByName.get("buffer");

  const bufferExpiryBanner =
    bufferFreshness?.status === "reconnect_required"
      ? `<div class="hint" style="color:var(--danger);margin:8px 0">Reconnect Buffer to load your channels.</div>`
    : bufferFreshness?.status === "expired"
      ? `<div class="hint" style="color:var(--danger);margin:8px 0">Your Buffer API key has expired (older than 1 year). Generate a fresh key in Buffer and update it below.</div>`
      : bufferFreshness?.status === "expiring_soon"
        ? `<div class="hint" style="color:var(--accent);margin:8px 0">Your Buffer API key expires in ${bufferFreshness.daysRemaining ?? 0} day${bufferFreshness.daysRemaining === 1 ? "" : "s"}. Rotate it soon so cross-posting keeps running.</div>`
        : "";

  const content = `
    <div class="page-head">
      <h1>Social</h1>
    </div>

    <form id="social-form" data-sumi-navigation="false">
      <!-- Fediverse -->
      <section class="panel">
        <div class="toggle-row" style="padding-top:0;${ctx.site.features.activitypub ? "" : "border-bottom:0"}">
          <div>
            <div class="toggle-title">Fediverse</div>
            <div class="toggle-desc">${
              apRequiresCustomDomain
                ? "Requires a custom domain. Connect your own domain in Cloudflare before enabling Fediverse hosting so your identity is never tied to a workers.dev address."
                : "Let people follow your website from Mastodon and the rest of the Fediverse."
            }</div>
          </div>
          <input class="switch" type="checkbox" id="soc-ap"${ctx.site.features.activitypub ? " checked" : ""}${apRequiresCustomDomain ? " disabled" : ""}>
        </div>
        <div id="soc-ap-body" style="margin-top:14px;display:${ctx.site.features.activitypub ? "block" : "none"}">
          <div class="code-box">
            <span>@${escapeHtml(apHandle)}@${escapeHtml(effectiveApDomain)}${apMove ? `<span class="badge badge-warn" style="margin-left:8px">Moved</span>` : ""}</span>
            <button type="button" class="btn btn-sm" data-copy-text="@${escapeHtml(apHandle)}@${escapeHtml(effectiveApDomain)}">Copy handle</button>
          </div>
          ${
            apHandleIsLocked
              ? `<div class="hint" style="margin-top:8px">Your Fediverse handle is locked once posts or followers exist so federation stays intact.</div>`
              : `<div class="field" style="margin-top:12px">
                  <label for="soc-ap-handle">Handle</label>
                  <input id="soc-ap-handle" type="text" value="${escapeHtml(apHandle)}" placeholder="you" style="max-width:260px">
                  <div class="hint">You can change this while you have no followers or federated posts. Once federated, it is locked.</div>
                </div>`
          }
          ${
            !apHandleIsLocked
              ? `<details style="margin-top:14px;border-top:1px solid var(--line);padding-top:10px">
            <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Advanced</summary>
            <div class="field" style="margin-top:10px">
              <label for="soc-ap-domain">Custom handle domain (optional)</label>
              <input id="soc-ap-domain" type="text" value="${escapeHtml(apDomain)}" placeholder="${escapeHtml(siteHost)}">
              <div class="hint">Serve your handle on a second domain (for example @you@example.com) by pointing it at this site. Locked once federated.</div>
            </div>
          </details>`
              : ""
          }
          <details style="margin-top:10px;border-top:1px solid var(--line);padding-top:10px" id="mig-masto-details"${mastoDetailsOpen}>
            <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Move an existing Fediverse account here</summary>
            <div style="margin-top:12px;display:flex;flex-direction:column;gap:14px">
              ${
                mastoMigrated
                  ? `<div class="hint" style="color:var(--ok);margin:0">Fediverse import complete: linked ${mastoMigLinked}, imported ${mastoMigPosts} posts, ${mastoMigReplies} replies and ${mastoMigFollows} follows${mastoMigSkippedMedia > 0 ? ` (${mastoMigSkippedMedia} media item${mastoMigSkippedMedia === 1 ? "" : "s"} skipped because storage is disabled)` : ""}.</div>`
                  : ""
              }
              ${
                mastoMigrateError
                  ? `<div class="hint" style="color:var(--danger);margin:0">${escapeHtml(mastoMigrateError)}</div>`
                  : ""
              }
              <div>
                <div style="font-size:13px;font-weight:600;margin-bottom:6px">1. Import and link your old account (do this first)</div>
                <div class="hint" style="margin:0 0 8px">Sign in with read-only access to pull your recent posts, media and follows, and link your old account automatically. Works with Mastodon, GoToSocial, Pixelfed, Pleroma and Akkoma.</div>
                ${
                  !mediaEnabled
                    ? `<div id="mig-masto-storage-warn" style="border:1px solid var(--danger);background:color-mix(in srgb, var(--danger) 6%, transparent);border-radius:10px;padding:12px 14px;margin:0 0 12px">
                        <div style="font-size:13px;font-weight:600;color:var(--danger);margin-bottom:4px">${escapeHtml(storageHeading)}</div>
                        <div style="font-size:13px;line-height:1.5;color:var(--text-secondary)">Without storage enabled, any photos, videos and your avatar from your old server will be skipped and not copied to this site. Posts that only contain media will not be imported.</div>
                        <div style="margin-top:10px">
                          <button type="button" class="btn btn-sm" data-migration-storage-setup>Set up storage</button>
                        </div>
                        <label style="display:flex;align-items:flex-start;gap:8px;margin:10px 0 0;padding-top:10px;border-top:1px solid var(--line);font-size:13px;line-height:1.45;cursor:pointer">
                          <input type="checkbox" id="mig-masto-skip-media-ack" style="margin-top:2px;flex-shrink:0">
                          <span>I understand that photos, videos and my avatar will be skipped and not migrated to this site.</span>
                        </label>
                      </div>`
                    : ""
                }
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                  <input id="mig-masto-server" type="text" autocomplete="off" value="${escapeHtml(linkedMastoHost)}" placeholder="mastodon.social or @you@example.social" style="flex:1;min-width:200px">
                  <button type="button" class="btn btn-primary btn-sm" id="mig-masto-oauth"${!mediaEnabled ? " disabled" : ""}>Sign in to import</button>
                </div>
                <div id="mig-masto-oauth-msg" class="hint" style="margin-top:6px"></div>

                <details style="margin-top:10px">
                  <summary class="hint" style="cursor:pointer">Or upload an ActivityPub export archive (full history or other servers)</summary>
                  <div style="margin-top:10px">
                    <div class="field">
                      <label for="mig-masto-zip">Export .zip (includes posts, media and follows)</label>
                      <input id="mig-masto-zip" type="file" accept=".zip,application/zip" style="padding:6px">
                    </div>
                    <div class="field-row">
                      <div class="field">
                        <label for="mig-masto-outbox">Or outbox.json</label>
                        <input id="mig-masto-outbox" type="file" accept=".json,application/json" style="padding:6px">
                      </div>
                      <div class="field">
                        <label for="mig-masto-following">Or following_accounts.csv</label>
                        <input id="mig-masto-following" type="file" accept=".csv,text/csv" style="padding:6px">
                      </div>
                    </div>
                    <div class="hint" style="margin:-4px 0 10px">Direct messages and followers-only posts are skipped automatically and never published publicly.</div>
                    <div style="display:flex;gap:10px;align-items:center">
                      <button type="button" class="btn btn-sm" id="mig-masto-archive-run"${!mediaEnabled ? " disabled" : ""}>Import archive</button>
                      <span id="mig-masto-msg" class="muted"></span>
                    </div>
                  </div>
                </details>

                <details style="margin-top:8px">
                  <summary class="hint" style="cursor:pointer">Or link a Fediverse handle without importing posts (any ActivityPub server)</summary>
                  <div style="margin-top:10px">
                    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                      <input id="mig-masto-aka" type="text" autocomplete="off" value="" placeholder="@you@example.social" style="flex:1;min-width:220px">
                      <button type="button" class="btn btn-sm" id="mig-masto-link">Link account</button>
                    </div>
                    <div id="mig-masto-link-msg" class="hint" style="margin-top:6px"></div>
                  </div>
                </details>
              </div>

              <div style="border-top:1px solid var(--line);padding-top:12px">
                <div style="font-size:13px;font-weight:600;margin-bottom:6px">2. Transfer your followers (final step)</div>
                ${
                  linkedAliases.length > 0
                    ? `<div style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px">
                        ${linkedAliases
                          .map(
                            (uri) => `<div class="code-box" style="margin:0">
                              <span style="overflow:hidden;text-overflow:ellipsis">${escapeHtml(uri)}</span>
                              <button type="button" class="btn btn-ghost btn-sm" data-unlink-alias="${escapeHtml(uri)}">Remove</button>
                            </div>`
                          )
                          .join("")}
                      </div>
                      <div class="hint" style="margin:2px 0 0">
                        Finish any imports in Step 1 first, because moving locks your old account. Then open your old server's account migration settings${
                          linkedMastoOrigin
                            ? ` (<a href="${escapeHtml(linkedMastoOrigin)}/settings/migration" target="_blank" rel="noopener">open on ${escapeHtml(linkedMastoHost)}</a> for Mastodon)`
                            : ""
                        } and enter <code>${escapeHtml(fullApHandle)}</code>.
                        <button type="button" class="btn btn-ghost btn-sm" style="margin-left:4px;padding:2px 7px" data-copy-text="${escapeHtml(fullApHandle)}">Copy handle</button>
                      </div>`
                    : `<div class="hint" style="margin:0">Complete Step 1 first so your old server can verify this website before moving your followers. Moving locks your old account, so always import posts and follows before triggering the transfer.</div>`
                }
              </div>
            </div>
          </details>
          <details style="margin-top:10px;border-top:1px solid var(--line);padding-top:10px" id="ap-move-out"${apMove ? " open" : ""}>
            <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Move this account somewhere else</summary>
            <div style="margin-top:12px;display:flex;flex-direction:column;gap:12px">
              ${
                apMove
                  ? `<div class="hint" style="margin:0">Moved to <a href="${escapeHtml(safeHttpUrl(apMove.actorUri) ?? "#")}" target="_blank" rel="noopener noreferrer">${escapeHtml(apMove.handle ? `@${apMove.handle}` : apMove.actorUri)}</a>. Followers' servers move them to the new account, and your posts stay here. To keep sharing new posts there, connect Mastodon under cross-posting below.</div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                      <a class="btn btn-sm" href="/api/v1/activitypub/following.csv" download>Download following list</a>
                      <button type="button" class="btn btn-ghost btn-sm" id="ap-move-undo">Undo move</button>
                    </div>
                    <div class="hint" style="margin:0">Undoing removes the redirect from your profile. Followers who already moved stay with the new account.</div>`
                  : `<div class="hint" style="margin:0">First add <code>${escapeHtml(fullApHandle)}</code> as an alias on the new account (in Mastodon: Preferences, Account, Moving from a different account). Your followers move to the new account; your posts stay here.</div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                      <input id="ap-move-target" type="text" autocomplete="off" placeholder="@you@mastodon.social" style="flex:1;min-width:220px">
                      <button type="button" class="btn btn-sm" id="ap-move-run">Move account</button>
                    </div>
                    <div id="ap-move-msg" class="hint" style="margin:0"></div>
                    <div><a class="btn btn-ghost btn-sm" href="/api/v1/activitypub/following.csv" download>Download following list</a> <span class="hint">to import on the new account</span></div>`
              }
            </div>
          </details>
        </div>
      </section>

      <!-- Atmosphere -->
      <section class="panel">
        <div class="toggle-row" style="padding-top:0;${ctx.site.features.atprotoPds ? "" : "border-bottom:0"}">
          <div>
            <div class="toggle-title">Atmosphere</div>
            <div class="toggle-desc">${
              pdsRequiresCustomDomain
                ? "Requires a custom domain. Connect your own domain in Cloudflare before enabling Atmosphere hosting so your identity is tied to your domain."
                : "Host your own account for Bluesky and the Atmosphere ecosystem under your own domain."
            }</div>
          </div>
          <input class="switch" type="checkbox" id="soc-pds"${ctx.site.features.atprotoPds ? " checked" : ""}${pdsRequiresCustomDomain ? " disabled" : ""}>
        </div>
        <div id="soc-pds-body" style="margin-top:14px;display:${ctx.site.features.atprotoPds ? "block" : "none"}">
          ${pdsAlreadyMigrated ? `<div id="soc-transfer" hidden role="status">
            <strong>Account transfer code</strong>
            <p>Only enter this code at the provider you chose to move your account to. If you didn’t start a move, don’t share it.</p>
            <div class="code-box"><span class="mono"></span>
              <button type="button" class="btn btn-sm" data-copy-text="">Copy code</button>
            </div>
          </div>` : ""}
          <div class="field">
            <label for="soc-pds-handle">Handle</label>
            <input id="soc-pds-handle" type="text" value="${escapeHtml(effectivePdsHandle)}" placeholder="${escapeHtml(effectivePdsHandle)}" style="max-width:300px">
          </div>
          <div class="code-box">
            <span>@${escapeHtml(effectivePdsHandle)}${pdsStatusBadge}</span>
            <button type="button" class="btn btn-sm" data-copy-text="@${escapeHtml(effectivePdsHandle)}">Copy handle</button>
          </div>
          <details style="margin-top:14px;border-top:1px solid var(--line);padding-top:10px">
            <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Advanced</summary>
            <div style="margin-top:10px">
              ${
                pdsAccount
                  ? `<div class="code-box" style="margin-bottom:12px">
                      <span class="mono">${escapeHtml(pdsAccount.did)}</span>
                      <a class="btn btn-sm" href="/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(pdsAccount.did)}" download="repo.car">Download backup</a>
                    </div>`
                  : ""
              }
              <div class="field-row">
                <div class="field">
                  <label for="soc-pds-did">Custom DID (optional)</label>
                  <input id="soc-pds-did" type="text" value="${escapeHtml(ctx.site.pdsConfig.did ?? "")}" placeholder="${escapeHtml(defaultPdsDidPlaceholder)}">
                </div>
                <div class="field">
                  <label for="soc-pds-relay">Relay URL</label>
                  <input id="soc-pds-relay" type="url" value="${escapeHtml(ctx.site.pdsConfig.relayUrl)}" placeholder="https://bsky.network">
                </div>
              </div>
              <div style="display:flex;gap:18px;flex-wrap:wrap;font-size:13px">
                <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer">
                  <input type="checkbox" id="soc-pds-bsky"${ctx.site.pdsConfig.publishBskyPost ? " checked" : ""}> Publish Bluesky posts
                </label>
                <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer">
                  <input type="checkbox" id="soc-pds-doc"${ctx.site.pdsConfig.publishStandardDocument ? " checked" : ""}> Publish full long-form documents
                </label>
              </div>
            </div>
          </details>
          <details style="margin-top:10px;border-top:1px solid var(--line);padding-top:10px" id="mig-bsky-details">
            <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Move an existing Bluesky account here</summary>
            <div style="margin-top:12px;display:flex;flex-direction:column;gap:14px">
              ${
                pdsAlreadyMigrated
                  ? `<div class="hint" style="color:var(--ok);margin:0">Account <code>${escapeHtml(pdsAccount!.did)}</code> (${escapeHtml(pdsAccount!.handle)}) is active on this site.</div>`
                  : ""
              }
              ${
                !mediaEnabled
                  ? `<div id="mig-bsky-storage-warn" style="border:1px solid var(--danger);background:color-mix(in srgb, var(--danger) 6%, transparent);border-radius:10px;padding:12px 14px;margin:0">
                      <div style="font-size:13px;font-weight:600;color:var(--danger);margin-bottom:4px">${escapeHtml(storageHeading)}</div>
                      <div style="font-size:13px;line-height:1.5;color:var(--text-secondary)">Without storage enabled, your Bluesky photos, videos, avatar and banner will be skipped. Once you finish the transfer in Step 2 and your old PDS is deactivated, existing images and videos on your Bluesky profile and posts will stop loading.</div>
                      <div style="margin-top:10px">
                        <button type="button" class="btn btn-sm" data-migration-storage-setup>Set up storage</button>
                      </div>
                      <label style="display:flex;align-items:flex-start;gap:8px;margin:10px 0 0;padding-top:10px;border-top:1px solid var(--line);font-size:13px;line-height:1.45;cursor:pointer">
                        <input type="checkbox" id="mig-bsky-skip-media-ack" style="margin-top:2px;flex-shrink:0">
                        <span>I understand that my Bluesky photos, videos, avatar and banner will be skipped and will stop loading once my account is transferred.</span>
                      </label>
                    </div>`
                  : ""
              }
              <div>
                <div style="font-size:13px;font-weight:600;margin-bottom:6px">1. Sign in and import your account</div>
                <div class="field-row">
                  <div class="field">
                    <label for="mig-bsky-id">Current handle or email</label>
                    <input id="mig-bsky-id" type="text" autocomplete="off" placeholder="you.bsky.social">
                  </div>
                  <div class="field">
                    <label for="mig-bsky-pass">Account password</label>
                    <input id="mig-bsky-pass" type="password" autocomplete="new-password" placeholder="Main account password">
                  </div>
                </div>
                <div class="hint" style="margin:-4px 0 10px">Use your main Bluesky password (not an app password). Sumi uses it once to import your repo, media and follows, and never stores it. Your old account stays untouched until Step 2.</div>
                <div id="mig-bsky-2fa-wrap" class="field" style="display:none;max-width:280px">
                  <label for="mig-bsky-2fa">Bluesky email sign-in code</label>
                  <input id="mig-bsky-2fa" type="text" autocomplete="one-time-code" placeholder="Enter 2FA code from email">
                </div>
                <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
                  <button type="button" class="btn btn-primary btn-sm" id="mig-bsky-import"${!mediaEnabled ? " disabled" : ""}>Import account and send transfer code</button>
                  <button type="button" class="btn btn-ghost btn-sm" id="mig-bsky-show-step2" style="font-size:12px">Already have a transfer code?</button>
                </div>
                <div id="mig-bsky-msg" class="hint" style="margin-top:8px"></div>
              </div>

              <div id="mig-bsky-step2" style="display:none;border-top:1px solid var(--line);padding-top:12px">
                <div style="font-size:13px;font-weight:600;margin-bottom:6px">2. Confirm transfer</div>
                <div class="hint" style="margin:0 0 10px">Check your email or your current provider’s Atmosphere settings. Enter the transfer code below to move your account and followers to this site.</div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  <input id="mig-bsky-token" type="text" autocomplete="one-time-code" placeholder="Transfer code" style="max-width:220px">
                  <button type="button" class="btn btn-primary btn-sm" id="mig-bsky-plc-sub">Finish transfer</button>
                  <button type="button" class="btn btn-ghost btn-sm" id="mig-bsky-plc-req">Resend code</button>
                </div>
                <div id="mig-bsky-step2-msg" class="hint" style="margin-top:8px"></div>
              </div>
            </div>
          </details>
        </div>
      </section>

      <!-- Outbound Syndication -->
      <section class="panel" id="cross-posting">
        <div class="toggle-row" style="padding-top:0">
          <div>
            <div class="toggle-title">Cross-posting</div>
            <div class="toggle-desc">Automatically share new posts to connected external social accounts.</div>
          </div>
          <input class="switch" type="checkbox" id="soc-syn"${ctx.site.features.syndication ? " checked" : ""}>
        </div>
        ${oauthConnected ? `<div class="hint" style="color:var(--ok);margin-top:10px">Connected ${escapeHtml(oauthConnected)} successfully.</div>` : ""}
        ${oauthError ? `<div class="hint" style="color:var(--danger);margin-top:10px">${escapeHtml(oauthError)}</div>` : ""}
        ${bufferExpiryBanner}

        <input id="soc-syn-targets" type="hidden" value="${escapeHtml(ctx.site.syndicationConfig.targets.join(", "))}">

        <div class="panel-rows">
          ${
            !ctx.site.features.activitypub || apMove
              ? `<details class="panel-row" id="syn-card-mastodon">
            <summary>
              <div>
                <strong>Mastodon</strong>
                <span class="muted" style="margin-left:8px;font-size:13px">${mastoInfo?.configured ? escapeHtml(mastoInfo.accountLabel || "Connected") : "Not connected"}</span>
              </div>
              <span class="btn btn-ghost btn-sm">${mastoInfo?.configured ? "Manage" : "Connect"}</span>
            </summary>
            <div class="panel-row-body">
              ${
                mastoInfo?.configured
                  ? `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
                       <label style="display:inline-flex;align-items:center;gap:6px;margin:0;font-size:13.5px"><input type="checkbox" data-syn-target="mastodon"${activeTargets.has("mastodon") ? " checked" : ""}> Auto-post new entries to Mastodon</label>
                       <button type="button" class="btn btn-sm" data-test-provider="mastodon">Test</button>
                       <button type="button" class="btn btn-ghost btn-danger btn-sm" data-disconnect-provider="mastodon">Disconnect</button>
                     </div>`
                  : ""
              }
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <input id="syn-masto-instance" type="text" value="${escapeHtml(mastoInfo?.instanceUrl ?? ctx.site.syndicationConfig.settings.mastodon_instance ?? "")}" placeholder="mastodon.social" style="flex:1;min-width:200px">
                <button type="button" class="btn btn-primary btn-sm" id="syn-masto-oauth">Sign in with Mastodon</button>
              </div>
              <details style="margin-top:8px">
                <summary class="hint" style="cursor:pointer">Or paste an access token</summary>
                <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
                  <input id="syn-masto-token" type="password" placeholder="Access token" style="flex:1;min-width:180px">
                  <button type="button" class="btn btn-sm" id="syn-masto-save">Save token</button>
                </div>
              </details>
            </div>
          </details>`
              : ""
          }

          ${
            !(pdsAccount?.active ?? false)
              ? `<details class="panel-row" id="syn-card-bluesky">
            <summary>
              <div>
                <strong>Bluesky</strong>
                <span class="muted" style="margin-left:8px;font-size:13px">${bskyInfo?.configured ? escapeHtml(bskyInfo.accountLabel || "Connected") : "Not connected"}</span>
              </div>
              <span class="btn btn-ghost btn-sm">${bskyInfo?.configured ? "Manage" : "Connect"}</span>
            </summary>
            <div class="panel-row-body">
              ${
                bskyInfo?.configured
                  ? `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
                       <label style="display:inline-flex;align-items:center;gap:6px;margin:0;font-size:13.5px"><input type="checkbox" data-syn-target="bluesky"${activeTargets.has("bluesky") ? " checked" : ""}> Auto-post new entries to Bluesky</label>
                       <button type="button" class="btn btn-sm" data-test-provider="bluesky">Test</button>
                       <button type="button" class="btn btn-ghost btn-danger btn-sm" data-disconnect-provider="bluesky">Disconnect</button>
                     </div>`
                  : ""
              }
              <div class="field-row" style="margin-bottom:8px">
                <div class="field" style="margin-bottom:0">
                  <label for="syn-bsky-handle">Handle</label>
                  <input id="syn-bsky-handle" type="text" value="${escapeHtml(bskyInfo?.handle ?? ctx.site.syndicationConfig.settings.bluesky_handle ?? "")}" placeholder="you.bsky.social">
                </div>
                <div class="field" style="margin-bottom:0">
                  <label for="syn-bsky-pass">App password</label>
                  <input id="syn-bsky-pass" type="password" placeholder="xxxx-xxxx-xxxx-xxxx">
                </div>
              </div>
              <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
                <button type="button" class="btn btn-primary btn-sm" id="syn-bsky-save">Connect Bluesky</button>
                <a class="hint" href="https://bsky.app/settings/app-passwords" target="_blank" rel="noopener">Create a Bluesky app password</a>
              </div>
            </div>
          </details>`
              : ""
          }

          <details class="panel-row" id="syn-card-pixelfed">
            <summary>
              <div>
                <strong>Pixelfed</strong>
                <span class="muted" style="margin-left:8px;font-size:13px">${pixInfo?.configured ? escapeHtml(pixInfo.accountLabel || "Connected") : "Not connected"}</span>
              </div>
              <span class="btn btn-ghost btn-sm">${pixInfo?.configured ? "Manage" : "Connect"}</span>
            </summary>
            <div class="panel-row-body">
              ${
                pixInfo?.configured
                  ? `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
                       <label style="display:inline-flex;align-items:center;gap:6px;margin:0;font-size:13.5px"><input type="checkbox" data-syn-target="pixelfed"${activeTargets.has("pixelfed") ? " checked" : ""}> Auto-post photo entries to Pixelfed</label>
                       <button type="button" class="btn btn-sm" data-test-provider="pixelfed">Test</button>
                       <button type="button" class="btn btn-ghost btn-danger btn-sm" data-disconnect-provider="pixelfed">Disconnect</button>
                     </div>`
                  : ""
              }
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <input id="syn-pix-instance" type="text" value="${escapeHtml(pixInfo?.instanceUrl ?? "")}" placeholder="pixelfed.social" style="flex:1;min-width:200px">
                <button type="button" class="btn btn-primary btn-sm" id="syn-pix-oauth">Sign in with Pixelfed</button>
              </div>
              <details style="margin-top:8px">
                <summary class="hint" style="cursor:pointer">Or paste an access token</summary>
                <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
                  <input id="syn-pix-token" type="password" placeholder="Access token" style="flex:1;min-width:180px">
                  <button type="button" class="btn btn-sm" id="syn-pix-save">Save token</button>
                </div>
              </details>
            </div>
          </details>

          <details class="panel-row" id="syn-card-flickr">
            <summary>
              <div>
                <strong>Flickr</strong>
                <span class="muted" style="margin-left:8px;font-size:13px">${flickrInfo?.configured ? escapeHtml(flickrInfo.accountLabel || "Connected") : "Not connected"}</span>
              </div>
              <span class="btn btn-ghost btn-sm">${flickrInfo?.configured ? "Manage" : "Connect"}</span>
            </summary>
            <div class="panel-row-body">
              ${
                flickrInfo?.configured
                  ? `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
                       <label style="display:inline-flex;align-items:center;gap:6px;margin:0;font-size:13.5px"><input type="checkbox" data-syn-target="flickr"${activeTargets.has("flickr") ? " checked" : ""}> Auto-post photo entries to Flickr</label>
                       <button type="button" class="btn btn-sm" data-test-provider="flickr">Test</button>
                       <button type="button" class="btn btn-ghost btn-danger btn-sm" data-disconnect-provider="flickr">Disconnect</button>
                     </div>`
                  : ""
              }
              <div class="field-row" style="margin-bottom:8px">
                <div class="field" style="margin-bottom:0">
                  <label for="syn-flickr-key">App key</label>
                  <input id="syn-flickr-key" type="text" placeholder="Flickr API key">
                </div>
                <div class="field" style="margin-bottom:0">
                  <label for="syn-flickr-secret">App secret</label>
                  <input id="syn-flickr-secret" type="password" placeholder="Flickr API secret">
                </div>
              </div>
              <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
                <button type="button" class="btn btn-primary btn-sm" id="syn-flickr-oauth">Sign in with Flickr</button>
                <a class="hint" href="https://www.flickr.com/services/apps/create/apply/" target="_blank" rel="noopener">Create a Flickr app key</a>
              </div>
              <details style="margin-top:8px">
                <summary class="hint" style="cursor:pointer">Or paste access token and secret</summary>
                <div class="field-row" style="margin-top:8px">
                  <div class="field" style="margin-bottom:0"><input id="syn-flickr-at" type="password" placeholder="Access token"></div>
                  <div class="field" style="margin-bottom:0"><input id="syn-flickr-ats" type="password" placeholder="Access token secret"></div>
                </div>
                <button type="button" class="btn btn-sm" id="syn-flickr-save" style="margin-top:8px">Save Flickr keys</button>
              </details>
            </div>
          </details>

          <details class="panel-row" id="syn-card-buffer"${bufferInfo?.configured ? " open" : ""}>
            <summary>
              <div>
                <strong>Buffer</strong>
                <span class="muted" style="font-size:12.5px;margin-left:6px">X, LinkedIn, Threads, Instagram, TikTok, YouTube</span>
                ${
                  bufferInfo?.configured
                    ? bufferFreshness?.status === "reconnect_required"
                      ? `<span class="badge badge-danger" style="margin-left:8px">Reconnect Buffer</span>`
                    : bufferFreshness?.status === "expired"
                      ? `<span class="badge badge-danger" style="margin-left:8px">Key expired</span>`
                      : bufferFreshness?.status === "expiring_soon"
                        ? `<span class="badge badge-warn" style="margin-left:8px">Expires in ${bufferFreshness.daysRemaining ?? 0}d</span>`
                        : `<span class="muted" style="margin-left:8px;font-size:13px">${escapeHtml(bufferInfo.accountLabel || "Connected")}</span>`
                    : ""
                }
              </div>
              <span class="btn btn-ghost btn-sm">${bufferInfo?.configured ? "Manage" : "Connect"}</span>
            </summary>
            <div class="panel-row-body">
              <div id="syn-buffer-channels" style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px"></div>
              ${
                ctx.runtime.config.secrets.BUFFER_CLIENT_ID
                  ? `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
                      <button type="button" class="btn btn-primary btn-sm" id="syn-buffer-oauth">${bufferInfo?.configured ? "Reconnect with Buffer" : "Sign in with Buffer"}</button>
                      ${bufferInfo?.configured ? `<button type="button" class="btn btn-ghost btn-danger btn-sm" data-disconnect-provider="buffer">Disconnect</button>` : ""}
                    </div>`
                  : ""
              }
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <input id="syn-buffer-key" type="password" placeholder="${bufferInfo?.configured ? "Paste a new Buffer API key" : "Paste your Buffer API key"}" style="flex:1;min-width:200px">
                <button type="button" class="btn ${ctx.runtime.config.secrets.BUFFER_CLIENT_ID ? "btn-sm" : "btn-primary btn-sm"}" id="syn-buffer-save">${bufferInfo?.configured ? "Update key" : "Connect with API key"}</button>
                ${bufferInfo?.configured && !ctx.runtime.config.secrets.BUFFER_CLIENT_ID ? `<button type="button" class="btn btn-ghost btn-danger btn-sm" data-disconnect-provider="buffer">Disconnect</button>` : ""}
              </div>
              <div class="hint" style="margin-top:6px">${
                bufferInfo?.authType === "oauth"
                  ? "Connected via Buffer OAuth. Sumi refreshes tokens automatically in the background."
                  : "Personal API keys last 1 year; Sumi warns you 30 days before expiry. Buffer OAuth refreshes automatically."
              }</div>
            </div>
          </details>
        </div>
      </section>

      <!-- Webmentions -->
      <section class="panel">
        <div class="toggle-row" style="padding-top:0;border-bottom:0">
          <div>
            <div class="toggle-title">Replies from other sites</div>
            <div class="toggle-desc">Notify linked sites when you publish and accept verified replies back.</div>
          </div>
          <input class="switch" type="checkbox" id="soc-wm"${ctx.site.features.webmentions ? " checked" : ""}>
        </div>
      </section>

      <button type="submit" class="btn btn-primary">Save social settings</button>
    </form>
  `;

  const script = `
    document.querySelectorAll('[data-copy-text]').forEach(function(btn) {
      btn.addEventListener('click', function() { window.sumiCopy(btn.dataset.copyText, 'Copied.'); });
    });

    var transfer = document.getElementById('soc-transfer');
    if (transfer) {
      var transferTimer, transferExpiry, transferRequest;
      var clearTransfer = function() {
        transfer.hidden = true;
        transfer.querySelector('span').textContent = '';
        transfer.querySelector('button').dataset.copyText = '';
      };
      var checkTransfer = async function() {
        clearTimeout(transferTimer);
        if (transferRequest) transferRequest.abort();
        if (document.hidden || !document.getElementById('soc-pds').checked) {
          clearTransfer();
          return;
        }
        var request = transferRequest = new AbortController();
        try {
          var response = await fetch('/api/v1/migrate/bluesky/plc/code', {
            cache: 'no-store', signal: request.signal
          });
          var data = response.ok ? await response.json() : null;
          if (request.signal.aborted) return;
          var remaining = data && Date.parse(data.expiresAt) - Date.now();
          if (data && data.code && remaining > 0) {
            transfer.querySelector('span').textContent = data.code;
            transfer.querySelector('button').dataset.copyText = data.code;
            transfer.hidden = false;
            clearTimeout(transferExpiry);
            transferExpiry = setTimeout(clearTransfer, remaining);
          } else clearTransfer();
        } catch {
          if (!request.signal.aborted) clearTransfer();
        }
        if (!request.signal.aborted) transferTimer = setTimeout(checkTransfer, 15000);
      };
      document.addEventListener('visibilitychange', checkTransfer);
      document.getElementById('soc-pds').addEventListener('change', checkTransfer);
      checkTransfer();
    }

    var socMediaEnabled = ${mediaEnabled ? "true" : "false"};
    document.querySelectorAll('[data-migration-storage-setup]').forEach(function(btn) {
      btn.addEventListener('click', function() { window.sumiShowStorageGuide(); });
    });

    function syncMastoStorageGate() {
      if (socMediaEnabled) return;
      var ack = document.getElementById('mig-masto-skip-media-ack');
      var acknowledged = Boolean(ack && ack.checked);
      var oauthBtn = document.getElementById('mig-masto-oauth');
      var archiveBtn = document.getElementById('mig-masto-archive-run');
      if (oauthBtn) oauthBtn.disabled = !acknowledged;
      if (archiveBtn) {
        var zipFile = document.getElementById('mig-masto-zip').files[0];
        var outboxFile = document.getElementById('mig-masto-outbox').files[0];
        var followingFile = document.getElementById('mig-masto-following').files[0];
        var followingOnly = Boolean(followingFile && !zipFile && !outboxFile);
        archiveBtn.disabled = !acknowledged && !followingOnly;
      }
    }
    function syncBskyStorageGate() {
      if (socMediaEnabled) return;
      var ack = document.getElementById('mig-bsky-skip-media-ack');
      var importBtn = document.getElementById('mig-bsky-import');
      if (importBtn) importBtn.disabled = !Boolean(ack && ack.checked);
    }
    var mastoAckEl = document.getElementById('mig-masto-skip-media-ack');
    if (mastoAckEl) mastoAckEl.addEventListener('change', syncMastoStorageGate);
    ['mig-masto-zip', 'mig-masto-outbox', 'mig-masto-following'].forEach(function(id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('change', syncMastoStorageGate);
    });
    var bskyAckEl = document.getElementById('mig-bsky-skip-media-ack');
    if (bskyAckEl) bskyAckEl.addEventListener('change', syncBskyStorageGate);
    syncMastoStorageGate();
    syncBskyStorageGate();

    // Mastodon migration (Step 1: link handle; Step 2: OAuth or archive import)
    document.getElementById('mig-masto-link').addEventListener('click', async function() {
      var akaInput = document.getElementById('mig-masto-aka');
      var msg = document.getElementById('mig-masto-link-msg');
      var handle = akaInput.value.trim();
      if (!handle) {
        msg.textContent = 'Enter your old Mastodon handle (for example @you@mastodon.social).';
        return;
      }
      msg.textContent = 'Linking account...';
      var apHandleEl = document.getElementById('soc-ap-handle');
      var apDomainEl = document.getElementById('soc-ap-domain');
      var res = await fetch('/api/v1/migrate/mastodon', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'identity_only',
          alsoKnownAs: handle,
          handle: apHandleEl ? (apHandleEl.value.trim() || undefined) : undefined,
          domain: apDomainEl ? (apDomainEl.value.trim() || null) : undefined
        })
      });
      var data = await res.json().catch(function(){ return {}; });
      if (res.ok) {
        window.sumiToast('Old Mastodon account linked.');
        setTimeout(function(){ window.sumiReload(); }, 250);
      } else {
        msg.textContent = data.message || 'Could not link account.';
      }
    });

    var apMoveRun = document.getElementById('ap-move-run');
    if (apMoveRun) {
      apMoveRun.addEventListener('click', async function() {
        var target = document.getElementById('ap-move-target').value.trim();
        var msg = document.getElementById('ap-move-msg');
        if (!target) {
          msg.textContent = 'Enter the account you are moving to, such as @you@mastodon.social.';
          return;
        }
        if (!confirm('Move your followers to ' + target + '? Followers who move stay with the new account, even if you undo this later.')) return;
        apMoveRun.disabled = true;
        msg.textContent = 'Moving...';
        var res = await fetch('/api/v1/activitypub/move', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: target })
        });
        if (res.ok) {
          window.sumiReload();
          return;
        }
        var data = await res.json().catch(function() { return {}; });
        msg.textContent = data.message || 'Could not move your account.';
        apMoveRun.disabled = false;
      });
    }
    var apMoveUndo = document.getElementById('ap-move-undo');
    if (apMoveUndo) {
      apMoveUndo.addEventListener('click', async function() {
        var res = await fetch('/api/v1/activitypub/move', { method: 'DELETE' });
        if (res.ok) window.sumiReload();
        else window.sumiToast('Could not undo the move.');
      });
    }

    document.querySelectorAll('[data-unlink-alias]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/migrate/mastodon/link', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ actorUri: btn.dataset.unlinkAlias })
        });
        if (res.ok) {
          window.sumiToast('Removed linked account.');
          setTimeout(function(){ window.sumiReload(); }, 250);
        }
      });
    });

    document.getElementById('mig-masto-oauth').addEventListener('click', async function() {
      var msg = document.getElementById('mig-masto-oauth-msg');
      var allowSkipMedia = socMediaEnabled ? false : Boolean(document.getElementById('mig-masto-skip-media-ack')?.checked);
      if (!socMediaEnabled && !allowSkipMedia) {
        msg.textContent = 'Set up storage or confirm that you understand media will be skipped.';
        return;
      }
      var target = document.getElementById('mig-masto-server').value.trim() || document.getElementById('mig-masto-aka').value.trim();
      if (!target) {
        msg.textContent = 'Enter your Mastodon server (for example mastodon.social).';
        return;
      }
      msg.textContent = 'Starting Mastodon sign-in...';
      var res = await fetch('/api/v1/migrate/mastodon/oauth/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handleOrInstance: target, returnTo: '/admin/social', allowSkipMedia: allowSkipMedia })
      });
      var data = await res.json().catch(function(){ return {}; });
      if (res.ok && data.authorizeUrl) {
        window.location.href = data.authorizeUrl;
      } else {
        msg.textContent = data.message || 'Could not start Mastodon sign-in.';
      }
    });

    document.getElementById('mig-masto-archive-run').addEventListener('click', async function() {
      var msg = document.getElementById('mig-masto-msg');
      var zipFile = document.getElementById('mig-masto-zip').files[0];
      var outboxFile = document.getElementById('mig-masto-outbox').files[0];
      var followingFile = document.getElementById('mig-masto-following').files[0];
      if (!zipFile && !outboxFile && !followingFile) {
        msg.textContent = 'Select a Mastodon export .zip, outbox.json or following_accounts.csv first.';
        return;
      }
      var needsMediaAck = !socMediaEnabled && Boolean(zipFile || outboxFile);
      var allowSkipMedia = socMediaEnabled ? false : Boolean(document.getElementById('mig-masto-skip-media-ack')?.checked);
      if (needsMediaAck && !allowSkipMedia) {
        msg.textContent = 'Set up storage or confirm that you understand media will be skipped.';
        return;
      }
      msg.textContent = 'Importing archive...';
      var res;
      if (zipFile) {
        var form = new FormData();
        form.append('archive', zipFile);
        var aka = document.getElementById('mig-masto-aka').value.trim();
        if (aka) form.append('alsoKnownAs', aka);
        if (allowSkipMedia) form.append('allowSkipMedia', 'true');
        res = await fetch('/api/v1/migrate/mastodon/archive-zip', { method: 'POST', body: form });
      } else {
        var payload = {
          mode: outboxFile ? 'archive' : 'identity_only',
          alsoKnownAs: document.getElementById('mig-masto-aka').value.trim() || undefined,
          allowSkipMedia: allowSkipMedia
        };
        if (followingFile) {
          payload.followingCsv = await followingFile.text();
        }
        if (outboxFile) {
          try { payload.outboxJson = JSON.parse(await outboxFile.text()); }
          catch { msg.textContent = 'Invalid JSON file.'; return; }
        }
        res = await fetch('/api/v1/migrate/mastodon', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        });
      }
      var data = await res.json().catch(function(){ return {}; });
      if (res.ok) {
        var followNote = data.importedFollows ? ', ' + data.importedFollows + ' follows queued' : '';
        var privNote = data.skippedPrivate ? ' (' + data.skippedPrivate + ' private/direct posts skipped)' : '';
        var skipMediaNote = data.skippedMedia ? ' (' + data.skippedMedia + ' media item' + (data.skippedMedia === 1 ? '' : 's') + ' skipped)' : '';
        msg.textContent = 'Linked ' + data.linkedPosts + ', imported ' + data.importedPosts + ' posts and ' + data.importedReplies + ' replies' + followNote + privNote + skipMediaNote + '.';
        window.sumiToast('Mastodon archive imported.');
      } else {
        msg.textContent = data.message || 'Import failed.';
      }
    });

    // Bluesky migration (2-step guided flow with auto-PDS discovery, 2FA, chunked blobs & session reuse)
    var bskyMigrationSessionId = '';
    function bskyCreds() {
      var authFactor = document.getElementById('mig-bsky-2fa').value.trim();
      var base = {
        identifier: document.getElementById('mig-bsky-id').value.trim(),
        password: document.getElementById('mig-bsky-pass').value.trim()
      };
      if (authFactor) base.authFactorToken = authFactor;
      return base;
    }

    document.getElementById('mig-bsky-show-step2').addEventListener('click', function() {
      document.getElementById('mig-bsky-step2').style.display = 'block';
    });

    document.getElementById('mig-bsky-import').addEventListener('click', async function() {
      var btn = this;
      var msg = document.getElementById('mig-bsky-msg');
      var allowSkipMedia = socMediaEnabled ? false : Boolean(document.getElementById('mig-bsky-skip-media-ack')?.checked);
      if (!socMediaEnabled && !allowSkipMedia) {
        msg.textContent = 'Set up storage or confirm that you understand media will be skipped.';
        return;
      }
      var creds = bskyCreds();
      if (!creds.identifier || !creds.password) {
        msg.textContent = 'Enter your Bluesky handle (or email) and main account password.';
        return;
      }
      btn.disabled = true;
      msg.textContent = 'Signing in and importing repository...';
      try {
        var totalImportedBlobs = 0;
        var lastData = null;
        var sessionId = '';
        for (var round = 0; round < 40; round++) {
          var body = sessionId
            ? { migrationSessionId: sessionId, requestPlc: true, allowSkipMedia: allowSkipMedia }
            : { ...creds, requestPlc: true, allowSkipMedia: allowSkipMedia };
          var res = await fetch('/api/v1/migrate/bluesky/import', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
          });
          var data = await res.json().catch(function(){ return {}; });
          if (res.status === 401 && data.error === 'auth_factor_required') {
            document.getElementById('mig-bsky-2fa-wrap').style.display = 'block';
            msg.textContent = data.message || 'Bluesky sent a sign-in code to your email. Enter it above and click again.';
            return;
          }
          if (!res.ok) {
            msg.textContent = data.message || 'Import failed.';
            return;
          }
          lastData = data;
          sessionId = data.migrationSessionId || sessionId;
          bskyMigrationSessionId = sessionId;
          totalImportedBlobs += Number(data.importedBlobs || 0);
          if (data.hasMoreBlobs) {
            var doneCount = Math.max(0, Number(data.totalBlobs || 0) - Number(data.remainingBlobs || 0));
            msg.textContent = 'Importing media (' + doneCount + ' of ' + data.totalBlobs + ')...';
            continue;
          }
          break;
        }
        if (lastData) {
          var followTxt = lastData.importedFollows ? ', ' + lastData.importedFollows + ' follows' : '';
          var skipMediaTxt = lastData.skippedMedia ? ' (' + lastData.skippedMedia + ' media file' + (lastData.skippedMedia === 1 ? '' : 's') + ' skipped)' : '';
          var handleNote = lastData.handleChangedFrom
            ? ' Handle will update from ' + lastData.handleChangedFrom + ' to ' + lastData.handle + ' on transfer.'
            : '';
          var summaryTxt = 'Imported ' + lastData.importedRecords + ' records, ' + totalImportedBlobs + ' media files' + followTxt + skipMediaTxt + '. Linked ' + lastData.linkedPosts + ', added ' + lastData.importedPosts + ' posts and ' + lastData.importedReplies + ' replies.' + handleNote;
          if (lastData.plcTokenSent) {
            msg.textContent = summaryTxt + ' Transfer code requested.';
            document.getElementById('mig-bsky-step2').style.display = 'block';
            window.sumiToast('Account imported. Check your email or your current provider’s settings for the transfer code.');
          } else if (lastData.plcTokenError) {
            msg.textContent = summaryTxt + ' ' + lastData.plcTokenError;
          } else {
            msg.textContent = summaryTxt;
            document.getElementById('mig-bsky-step2').style.display = 'block';
          }
        }
      } finally {
        btn.disabled = false;
        syncBskyStorageGate();
      }
    });

    document.getElementById('mig-bsky-plc-req').addEventListener('click', async function() {
      var msg = document.getElementById('mig-bsky-step2-msg');
      msg.textContent = 'Sending confirmation email...';
      var body = bskyMigrationSessionId ? { migrationSessionId: bskyMigrationSessionId } : bskyCreds();
      var res = await fetch('/api/v1/migrate/bluesky/plc/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      var data = await res.json().catch(function(){ return {}; });
      msg.textContent = res.ok ? 'New transfer code requested.' : (data.message || 'Could not send code.');
    });

    document.getElementById('mig-bsky-plc-sub').addEventListener('click', async function() {
      var btn = this;
      var msg = document.getElementById('mig-bsky-step2-msg');
      var code = document.getElementById('mig-bsky-token').value.trim();
      if (!code) {
        msg.textContent = 'Enter the confirmation code from your Bluesky email.';
        return;
      }
      btn.disabled = true;
      msg.textContent = 'Transferring account and activating PDS...';
      try {
        var body = bskyMigrationSessionId
          ? { migrationSessionId: bskyMigrationSessionId, plcToken: code }
          : { ...bskyCreds(), plcToken: code };
        var res = await fetch('/api/v1/migrate/bluesky/plc/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        });
        var data = await res.json().catch(function(){ return {}; });
        if (res.ok) {
          bskyMigrationSessionId = '';
          msg.textContent = 'Done! ' + data.did + ' is now live on this site.';
          window.sumiToast('Bluesky account transferred.');
          setTimeout(function(){ window.sumiReload(); }, 700);
        } else {
          msg.textContent = data.message || 'Transfer failed.';
        }
      } finally {
        btn.disabled = false;
      }
    });
    // Cross-posting provider connection helpers
    function syncTargetCheckboxToRaw(target, checked) {
      var input = document.getElementById('soc-syn-targets');
      var list = input.value.split(',').map(function(s){ return s.trim(); }).filter(Boolean);
      var lower = target.toLowerCase();
      list = list.filter(function(s){ return s.toLowerCase() !== lower; });
      if (checked) list.push(target);
      input.value = list.join(', ');
    }
    document.querySelectorAll('[data-syn-target]').forEach(function(cb) {
      cb.addEventListener('change', function() { syncTargetCheckboxToRaw(cb.dataset.synTarget, cb.checked); });
    });

    async function startOAuth(provider, payload) {
      var res = await fetch('/api/v1/syndication/oauth/' + encodeURIComponent(provider) + '/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      var data = await res.json().catch(function(){ return {}; });
      if (res.ok && data.authorizeUrl) {
        window.location.href = data.authorizeUrl;
      } else {
        window.sumiToast(data.message || 'Could not start sign-in.');
      }
    }

    async function saveProviderCreds(provider, payload) {
      window.sumiToast('Verifying ' + provider + '...');
      var res = await fetch('/api/v1/syndication/providers/' + encodeURIComponent(provider), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      var data = await res.json().catch(function(){ return {}; });
      if (res.ok) {
        window.sumiToast('Connected ' + provider + '.');
        if (provider === 'buffer' && Array.isArray(data.channels)) {
          renderBufferChannels(data.channels);
        } else {
          setTimeout(function(){ window.sumiReload(); }, 350);
        }
      } else {
        window.sumiToast(data.message || 'Verification failed.');
      }
    }

    function renderBufferChannels(channels) {
      var container = document.getElementById('syn-buffer-channels');
      if (!container) return;
      var current = document.getElementById('soc-syn-targets').value.split(',').map(function(s){ return s.trim().toLowerCase(); }).filter(Boolean);
      if (!channels || channels.length === 0) {
        container.innerHTML = '<span class="muted">No eligible channels found in Buffer.</span>';
        return;
      }
      container.textContent = '';
      channels.forEach(function(ch) {
        var label = document.createElement('label');
        label.style.cssText = 'display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;font-size:13px;cursor:pointer';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.bufferTarget = String(ch.target || '');
        var legacy = 'buffer:' + ch.canonicalService;
        var unique = channels.filter(function(other){ return other.canonicalService === ch.canonicalService; }).length === 1;
        var migrate = unique && current.indexOf(legacy) !== -1 && !ch.isDisconnected;
        if (migrate) {
          syncTargetCheckboxToRaw(legacy, false);
          syncTargetCheckboxToRaw(cb.dataset.bufferTarget, true);
        }
        cb.disabled = !!ch.isDisconnected;
        cb.checked = migrate || current.indexOf(cb.dataset.bufferTarget.toLowerCase()) !== -1;
        cb.addEventListener('change', function() {
          syncTargetCheckboxToRaw(legacy, false);
          syncTargetCheckboxToRaw(cb.dataset.bufferTarget, cb.checked);
        });
        var span = document.createElement('span');
        span.textContent = String(ch.displayName || '') + ' (' + String(ch.canonicalService || '') + ')';
        label.appendChild(cb);
        label.appendChild(span);
        container.appendChild(label);
      });
    }

    var bufferOAuth = document.getElementById('syn-buffer-oauth');
    if (bufferOAuth) bufferOAuth.addEventListener('click', function() {
      startOAuth('buffer', {});
    });

    var mastoOAuth = document.getElementById('syn-masto-oauth');
    if (mastoOAuth) mastoOAuth.addEventListener('click', function() {
      startOAuth('mastodon', { instanceUrl: document.getElementById('syn-masto-instance').value.trim() });
    });
    var mastoSave = document.getElementById('syn-masto-save');
    if (mastoSave) mastoSave.addEventListener('click', function() {
      saveProviderCreds('mastodon', {
        instanceUrl: document.getElementById('syn-masto-instance').value.trim(),
        accessToken: document.getElementById('syn-masto-token').value.trim()
      });
    });

    var bskySave = document.getElementById('syn-bsky-save');
    if (bskySave) bskySave.addEventListener('click', function() {
      saveProviderCreds('bluesky', {
        identifier: document.getElementById('syn-bsky-handle').value.trim(),
        appPassword: document.getElementById('syn-bsky-pass').value.trim()
      });
    });

    document.getElementById('syn-pix-oauth').addEventListener('click', function() {
      startOAuth('pixelfed', { instanceUrl: document.getElementById('syn-pix-instance').value.trim() });
    });
    document.getElementById('syn-pix-save').addEventListener('click', function() {
      saveProviderCreds('pixelfed', {
        instanceUrl: document.getElementById('syn-pix-instance').value.trim(),
        accessToken: document.getElementById('syn-pix-token').value.trim()
      });
    });

    document.getElementById('syn-flickr-oauth').addEventListener('click', function() {
      startOAuth('flickr', {
        consumerKey: document.getElementById('syn-flickr-key').value.trim(),
        consumerSecret: document.getElementById('syn-flickr-secret').value.trim()
      });
    });
    document.getElementById('syn-flickr-save').addEventListener('click', function() {
      saveProviderCreds('flickr', {
        consumerKey: document.getElementById('syn-flickr-key').value.trim(),
        consumerSecret: document.getElementById('syn-flickr-secret').value.trim(),
        accessToken: document.getElementById('syn-flickr-at').value.trim(),
        tokenSecret: document.getElementById('syn-flickr-ats').value.trim()
      });
    });

    async function saveFeatureToggle(featurePatch, okMsg) {
      var res = await fetch('/api/v1/site', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ features: featurePatch })
      });
      window.sumiToast(res.ok ? okMsg : 'Could not update setting.');
    }
    document.getElementById('soc-ap').addEventListener('change', function(e) {
      var on = e.target.checked;
      document.getElementById('soc-ap-body').style.display = on ? 'block' : 'none';
      saveFeatureToggle({ activitypub: on }, on ? 'Fediverse enabled.' : 'Fediverse turned off.');
    });
    document.getElementById('soc-pds').addEventListener('change', function(e) {
      var on = e.target.checked;
      document.getElementById('soc-pds-body').style.display = on ? 'block' : 'none';
      saveFeatureToggle({ atprotoPds: on }, on ? 'Atmosphere enabled.' : 'Atmosphere turned off.');
    });
    document.getElementById('soc-syn').addEventListener('change', function(e) {
      var on = e.target.checked;
      saveFeatureToggle({ syndication: on }, on ? 'Cross-posting enabled.' : 'Cross-posting turned off.');
    });
    document.getElementById('soc-wm').addEventListener('change', function(e) {
      var on = e.target.checked;
      saveFeatureToggle({ webmentions: on }, on ? 'Replies from other sites enabled.' : 'Replies from other sites turned off.');
    });

    document.getElementById('syn-buffer-save').addEventListener('click', function() {
      saveProviderCreds('buffer', { apiKey: document.getElementById('syn-buffer-key').value.trim() });
    });
    if (${bufferInfo?.configured ? "true" : "false"}) {
      fetch('/api/v1/syndication/buffer/channels')
        .then(function(r) {
          if (r.status === 409) window.sumiToast("Reconnect Buffer to load your channels.");
          return r.ok ? r.json() : null;
        })
        .then(function(data) { if (data && Array.isArray(data.channels)) renderBufferChannels(data.channels); })
        .catch(function(){});
    }

    document.querySelectorAll('[data-test-provider]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/syndication/providers/' + encodeURIComponent(btn.dataset.testProvider) + '/test', { method: 'POST' });
        var data = await res.json().catch(function(){ return {}; });
        window.sumiToast(res.ok ? ('Connected as ' + (data.accountLabel || btn.dataset.testProvider)) : (data.message || 'Test failed.'));
      });
    });

    document.querySelectorAll('[data-disconnect-provider]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/syndication/providers/' + encodeURIComponent(btn.dataset.disconnectProvider), { method: 'DELETE' });
        if (res.ok) {
          window.sumiToast('Disconnected ' + btn.dataset.disconnectProvider + '.');
          setTimeout(function(){ window.sumiReload(); }, 300);
        }
      });
    });

    document.getElementById('social-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var targets = document.getElementById('soc-syn-targets').value.split(',').map(function(s){ return s.trim(); }).filter(Boolean);

      var res = await fetch('/api/v1/site', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          features: {
            activitypub: document.getElementById('soc-ap').checked,
            atprotoPds: document.getElementById('soc-pds').checked,
            syndication: document.getElementById('soc-syn').checked,
            webmentions: document.getElementById('soc-wm').checked
          },
          activitypubConfig: Object.assign(
            {},
            document.getElementById('soc-ap-domain')
              ? { domain: document.getElementById('soc-ap-domain').value.trim() || null }
              : {},
            document.getElementById('soc-ap-handle')
              ? { handle: document.getElementById('soc-ap-handle').value.trim() || ${jsonForHtmlScript(fallbackApHandle)} }
              : {}
          ),
          pdsConfig: {
            handle: document.getElementById('soc-pds-handle').value.trim() || null,
            did: document.getElementById('soc-pds-did').value.trim() || null,
            relayUrl: document.getElementById('soc-pds-relay').value.trim(),
            publishBskyPost: document.getElementById('soc-pds-bsky').checked,
            publishStandardDocument: document.getElementById('soc-pds-doc').checked
          },
          syndicationConfig: { targets: targets }
        })
      });
      if (res.ok) {
        window.sumiToast('Social settings saved.');
        setTimeout(function(){ window.sumiReload(); }, 400);
      } else {
        window.sumiToast('Could not save settings.');
      }
    });
  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "social",
      pageTitle: "Social",
      content,
      script,
      pendingReplies: ctx.pendingReplies,
      runtimeKind: ctx.runtime.runtime,
      mediaEnabled: Boolean(ctx.runtime.media),
    })
  );
}

// --- 7. Settings, Passkeys, Tokens & Backups (/admin/settings) ---

export async function handleAdminSettings(c: AppContext): Promise<Response> {
  const ctx = await requireAdminPage(c);
  if ("redirect" in ctx) return ctx.redirect;

  const [tokens, passkeys, owner, remainingRecoveryCodes, jobs, backupsStatus, updateStatus] = await Promise.all([
    listActiveTokens(ctx.runtime.db),
    listPasskeys(ctx.runtime.db),
    getOwnerAuth(ctx.runtime.db),
    countRemainingRecoveryCodes(ctx.runtime.db),
    listRecentJobs(ctx.runtime.db, 12),
    getAllBackupsStatus(ctx.runtime.db),
    getUpdateStatus(ctx.runtime, { readCacheOnly: true }),
  ]);
  const gdriveConnectedFlash = c.req.query("gdrive_connected") === "1";
  const gdriveErrorFlash = c.req.query("gdrive_error") ?? "";
  const gdriveRedirectUri = `${ctx.origin}/admin/settings/oauth/gdrive/callback`;

  const renderScheduleRetention = (prefix: string, target: BackupTargetSummary): string => {
    const weekdayLabels = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const hourOptions = Array.from({ length: 24 }, (_, h) => {
      const label = `${String(h).padStart(2, "0")}:00 UTC`;
      return `<option value="${h}"${target.scheduleHour === h ? " selected" : ""}>${label}</option>`;
    }).join("");
    const weekdayOptions = weekdayLabels
      .map((label, idx) => `<option value="${idx}"${target.scheduleDay === idx ? " selected" : ""}>${label}</option>`)
      .join("");
    const monthDayOptions = Array.from({ length: 28 }, (_, i) => {
      const d = i + 1;
      return `<option value="${d}"${target.scheduleDay === d ? " selected" : ""}>Day ${d}</option>`;
    }).join("");

    const showHour = target.cadence === "daily" || target.cadence === "weekly" || target.cadence === "monthly";
    const showWeekday = target.cadence === "weekly";
    const showMonthDay = target.cadence === "monthly";
    const showCustomHours = target.cadence === "custom";
    const showRetVal = target.retentionMode !== "forever";

    return `
      <div class="field-row" style="margin-top:10px">
        <div class="field">
          <label for="${prefix}-cadence">Schedule</label>
          <select id="${prefix}-cadence" data-backup-cadence="${prefix}">
            <option value="every_6_hours"${target.cadence === "every_6_hours" ? " selected" : ""}>Every 6 hours</option>
            <option value="every_12_hours"${target.cadence === "every_12_hours" ? " selected" : ""}>Every 12 hours</option>
            <option value="daily"${target.cadence === "daily" ? " selected" : ""}>Daily</option>
            <option value="weekly"${target.cadence === "weekly" ? " selected" : ""}>Weekly</option>
            <option value="monthly"${target.cadence === "monthly" ? " selected" : ""}>Monthly</option>
            <option value="custom"${target.cadence === "custom" ? " selected" : ""}>Custom interval (hours)</option>
          </select>
        </div>
        <div class="field" id="${prefix}-custom-hours-wrap" style="display:${showCustomHours ? "block" : "none"}">
          <label for="${prefix}-interval-hours">Every N hours</label>
          <input id="${prefix}-interval-hours" type="number" min="1" max="720" value="${target.intervalHours}">
        </div>
        <div class="field" id="${prefix}-weekday-wrap" style="display:${showWeekday ? "block" : "none"}">
          <label for="${prefix}-weekday">Day of week</label>
          <select id="${prefix}-weekday">${weekdayOptions}</select>
        </div>
        <div class="field" id="${prefix}-monthday-wrap" style="display:${showMonthDay ? "block" : "none"}">
          <label for="${prefix}-monthday">Day of month</label>
          <select id="${prefix}-monthday">${monthDayOptions}</select>
        </div>
        <div class="field" id="${prefix}-hour-wrap" style="display:${showHour ? "block" : "none"}">
          <label for="${prefix}-hour">Time (UTC)</label>
          <select id="${prefix}-hour">${hourOptions}</select>
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label for="${prefix}-ret-mode">Retention</label>
          <select id="${prefix}-ret-mode" data-backup-retention="${prefix}">
            <option value="count"${target.retentionMode === "count" ? " selected" : ""}>Keep last N snapshots</option>
            <option value="days"${target.retentionMode === "days" ? " selected" : ""}>Keep snapshots for N days</option>
            <option value="forever"${target.retentionMode === "forever" ? " selected" : ""}>Keep forever</option>
          </select>
        </div>
        <div class="field" id="${prefix}-ret-val-wrap" style="display:${showRetVal ? "block" : "none"}">
          <label for="${prefix}-ret-val" id="${prefix}-ret-val-label">${target.retentionMode === "days" ? "Days to keep" : "Snapshots to keep"}</label>
          <input id="${prefix}-ret-val" type="number" min="1" max="3650" value="${target.retentionValue}">
        </div>
      </div>
      <label style="display:inline-flex;align-items:center;gap:6px;margin:4px 0 12px;cursor:pointer;font-size:13px">
        <input type="checkbox" id="${prefix}-include-creds"${target.includeCredentials ? " checked" : ""}> Include service credentials (syndication, GitHub and self-update tokens)
      </label>
      <label style="display:flex;align-items:center;gap:6px;margin:4px 0 12px;cursor:pointer;font-size:13px">
        <input type="checkbox" id="${prefix}-include-owner"${target.includeOwnerCredentials ? " checked" : ""}> Include owner sign-in data (password hash, two-factor secret, passkey records and recovery code hashes)
      </label>
    `;
  };
  const s3Target = backupsStatus.targets.s3;
  const gdriveTarget = backupsStatus.targets.gdrive;
  const hasPassword = Boolean(owner.passwordHash);
  const canDeletePasskey = passkeys.length > 1 || hasPassword;
  const canRemovePassword = passkeys.length > 0;

  const tokenRows =
    tokens.length === 0
      ? `<div class="muted">No app tokens yet.</div>`
      : `<ul class="entry-list">${tokens
          .map(
            (t) => `<li class="entry-row" style="padding:10px 0">
              <div class="entry-main">
                <div>${escapeHtml(t.name)}</div>
                <div class="entry-meta"><span>${escapeHtml(formatTokenScopes(t.scopes))}</span></div>
              </div>
              <button type="button" class="btn btn-ghost btn-danger btn-sm" data-revoke-token="${escapeHtml(t.id)}">Revoke</button>
            </li>`
          )
          .join("")}</ul>`;

  const passkeyRows =
    passkeys.length === 0
      ? `<div class="muted" style="margin-bottom:12px">No passkeys registered yet.</div>`
      : `<ul class="entry-list" style="margin-bottom:12px">${passkeys
          .map(
            (pk) => `<li class="entry-row" style="padding:9px 0">
              <div class="entry-main">
                <div>${escapeHtml(pk.name)}</div>
                <div class="entry-meta"><span>Added ${escapeHtml(pk.createdAt.slice(0, 10))}</span></div>
              </div>
              <button type="button" class="btn btn-ghost btn-danger btn-sm" data-delete-passkey="${escapeHtml(pk.id)}"${canDeletePasskey ? "" : ` disabled title="Add a password or another passkey first"`}>Remove</button>
            </li>`
          )
          .join("")}</ul>`;

  const jobRows =
    jobs.length === 0
      ? `<div class="muted">No recent background jobs.</div>`
      : `<ul class="entry-list">${jobs
          .map((j) => {
            const statusBadge =
              j.status === "failed"
                ? `<span class="badge badge-danger" style="margin-left:8px">Failed</span>`
                : j.status === "pending"
                  ? `<span class="badge badge-warn" style="margin-left:8px">Pending</span>`
                  : j.status === "running"
                    ? `<span class="badge" style="margin-left:8px">In progress</span>`
                    : "";
            return `<li class="entry-row" style="padding:8px 0">
              <div class="entry-main">
                <span>${escapeHtml(formatJobType(j.type))}</span>${statusBadge}
                ${j.lastError ? `<div class="muted" style="color:var(--danger)">${escapeHtml(j.lastError)}</div>` : ""}
              </div>
              <span class="muted">${escapeHtml(j.updatedAt.slice(0, 16).replace("T", " "))}</span>
            </li>`;
          })
          .join("")}</ul>`;

  const content = `
    <div class="page-head">
      <h1>Settings</h1>
      <a class="btn btn-ghost" href="/admin/setup">Run setup guide</a>
    </div>
    ${
      updateStatus.updateAvailable && updateStatus.latest
        ? `<div class="panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 16px;margin-bottom:16px">
            <div style="font-size:13.5px">
              <strong>Sumi ${escapeHtml(updateStatus.latest.version)} is available</strong>
              <span class="muted" style="margin-left:6px">(running ${escapeHtml(updateStatus.currentVersion)})</span>
            </div>
            <a class="btn btn-sm" href="#updates">View update options</a>
          </div>`
        : ""
    }

    <nav class="tabs" id="settings-tabs" aria-label="Settings sections">
      <button type="button" class="is-active" data-settings-tab="general">General</button>
      <button type="button" data-settings-tab="security">Security</button>
      <button type="button" data-settings-tab="apps">Connected apps</button>
      <button type="button" data-settings-tab="backups">Backups</button>
      <button type="button" data-settings-tab="updates">Updates</button>
    </nav>

    <div data-settings-pane="general">
    <section class="panel">
      <h2>Site details</h2>
      <form id="settings-form" data-sumi-navigation="false">
        <div style="display:flex;align-items:center;gap:14px;margin-bottom:16px">
          <div id="st-avatar-preview" style="width:48px;height:48px;border-radius:50%;overflow:hidden;border:1px solid var(--line-strong);background:var(--subtle);display:grid;place-items:center;flex-shrink:0">
            ${
              ctx.site.avatar
                ? `<img src="${escapeHtml(ctx.site.avatar)}" alt="" style="width:100%;height:100%;object-fit:cover">`
                : `<span style="font-family:var(--font-serif);font-weight:600;font-size:18px">${escapeHtml((ctx.site.title || "S").charAt(0).toUpperCase())}</span>`
            }
          </div>
          <div>
            <div style="font-weight:500;font-size:14px">Site icon / profile photo</div>
            <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
              ${
                ctx.runtime.media
                  ? `<label class="btn btn-sm" style="margin:0;cursor:pointer">Upload photo<input id="st-avatar-file" type="file" accept="image/*" hidden></label>`
                  : `<button type="button" class="btn btn-sm" id="st-avatar-setup-btn">Upload photo</button>`
              }
              <input id="st-avatar" type="hidden" value="${escapeHtml(ctx.site.avatar ?? "")}">
            </div>
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <label for="st-title">Site name</label>
            <input id="st-title" type="text" value="${escapeHtml(ctx.site.title)}" required>
          </div>
          <div class="field">
            <label for="st-author">Author (optional)</label>
            <input id="st-author" type="text" value="${escapeHtml(ctx.site.author)}" placeholder="${escapeHtml(ctx.site.title)}">
          </div>
        </div>
        <div class="field">
          <label for="st-description">About</label>
          <input id="st-description" type="text" value="${escapeHtml(ctx.site.description ?? "")}" placeholder="Notes, essays and photographs.">
        </div>
        <details style="margin:12px 0 16px;border-top:1px solid var(--line);padding-top:10px">
          <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Address &amp; URLs</summary>
          <div style="margin-top:12px">
            <div class="field">
              <label for="st-url">Public URL</label>
              <input id="st-url" type="url" value="${escapeHtml(ctx.site.url)}" required>
            </div>
            <div class="field-row">
              <div class="field">
                <label for="st-url-style">Post URLs</label>
                <select id="st-url-style">
                  <option value="dated"${ctx.site.urlStyle === "dated" ? " selected" : ""}>/year/month/day/slug/</option>
                  <option value="slug"${ctx.site.urlStyle === "slug" ? " selected" : ""}>/slug/</option>
                </select>
              </div>
              <div class="field">
                <label for="st-lang">Language</label>
                <input id="st-lang" type="text" value="${escapeHtml(ctx.site.lang)}" placeholder="en">
              </div>
              <div class="field">
                <label for="st-per-page">Posts per page</label>
                <input id="st-per-page" type="number" min="1" max="100" value="${ctx.site.postsPerPage}">
              </div>
            </div>
          </div>
        </details>
        <button type="submit" class="btn btn-primary">Save site details</button>
      </form>
    </section>

    <section class="panel" id="categories">
      <h2>Categories</h2>
      <p class="muted" style="margin-top:0">Optional shortcuts you can pick from when writing a post.</p>
      <div id="st-cat-list" class="cat-pills" style="margin-bottom:14px"></div>
      <form id="st-categories-form" data-sumi-navigation="false" style="display:flex;gap:8px;align-items:center;max-width:360px">
        <input id="st-cat-input" type="text" placeholder="Add a category (e.g. Notes, Photos)" style="flex:1">
        <button type="submit" class="btn btn-sm">Add</button>
      </form>
    </section>
    </div>

    <div data-settings-pane="security" hidden>
    <section class="panel" id="security">
      <h2>Sign-in &amp; security</h2>

      <div style="padding-top:4px">
        <div class="panel-head" style="margin-bottom:8px">
          <h3 style="margin:0;font-size:15px">Passkeys</h3>
          <button type="button" class="btn btn-sm" id="st-add-passkey">Add passkey</button>
        </div>
        ${passkeyRows}
      </div>

      <div style="border-top:1px solid var(--line);padding-top:16px;margin-top:16px">
        <div class="panel-head" style="margin-bottom:8px">
          <div>
            <h3 style="margin:0;font-size:15px">Username &amp; password</h3>
            ${hasPassword ? `<div class="muted" style="font-size:13px">Signed in as ${escapeHtml(owner.username ?? "owner")}</div>` : ""}
          </div>
          ${
            hasPassword
              ? `<button type="button" class="btn btn-ghost btn-danger btn-sm" id="st-remove-password"${canRemovePassword ? "" : ` disabled title="Register a passkey before removing your password"`}>Remove password</button>`
              : ""
          }
        </div>
        <details${hasPassword ? "" : " open"}>
          <summary style="cursor:pointer;font-size:13px;color:var(--accent);margin-bottom:10px">${hasPassword ? "Change username or password" : "Set a username and password"}</summary>
          <form id="st-password-form" data-sumi-navigation="false">
            <div class="field-row">
              <div class="field">
                <label for="st-username">Username</label>
                <input id="st-username" type="text" autocomplete="username" value="${escapeHtml(owner.username ?? "")}" placeholder="${escapeHtml((ctx.site.author || ctx.site.title).toLowerCase().replace(/[^a-z0-9._-]+/g, "") || "owner")}" required>
              </div>
              <div class="field">
                <label for="st-password">${hasPassword ? "New password" : "Password"} (at least 10 characters)</label>
                <input id="st-password" type="password" autocomplete="new-password" minlength="10" required>
              </div>
              <div class="field">
                <label for="st-password-confirm">Confirm password</label>
                <input id="st-password-confirm" type="password" autocomplete="new-password" minlength="10" required>
              </div>
            </div>
            <button type="submit" class="btn btn-sm">${hasPassword ? "Update password" : "Set password"}</button>
          </form>
        </details>
      </div>

      ${
        hasPassword
          ? `<div style="border-top:1px solid var(--line);padding-top:16px;margin-top:16px">
        <div class="panel-head" style="margin-bottom:8px">
          <h3 style="margin:0;font-size:15px">Two-factor authentication</h3>
          ${
            owner.totpEnabled
              ? `<div style="display:flex;gap:8px">
                   <button type="button" class="btn btn-sm" id="st-regen-recovery">New recovery codes</button>
                   <button type="button" class="btn btn-ghost btn-danger btn-sm" id="st-disable-totp">Disable 2FA</button>
                 </div>`
              : `<button type="button" class="btn btn-sm" id="st-start-totp">Enable 2FA</button>`
          }
        </div>
        <div class="muted" style="margin-bottom:10px">${
          owner.totpEnabled
            ? `Enabled for password sign-in. ${remainingRecoveryCodes} recovery code${remainingRecoveryCodes === 1 ? "" : "s"} remaining.`
            : "Add an authenticator app code when signing in with your password."
        }</div>
        <div id="st-totp-setup" style="display:none;margin-top:12px">
          <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap">
            <div id="st-totp-qr" style="width:150px;height:150px;background:#fff;padding:8px;border-radius:8px"></div>
            <div style="flex:1;min-width:220px">
              <div class="hint" style="margin:0 0 8px">Scan with your authenticator app or enter this key manually:</div>
              <div class="code-box" style="margin-bottom:10px"><span id="st-totp-secret" class="mono"></span></div>
              <div style="display:flex;gap:8px">
                <input id="st-totp-code" type="text" inputmode="numeric" placeholder="6-digit code" style="max-width:160px">
                <button type="button" class="btn btn-primary btn-sm" id="st-confirm-totp">Verify &amp; enable</button>
              </div>
            </div>
          </div>
        </div>
        <div id="st-recovery-codes-box" style="display:none;margin-top:12px">
          <div class="hint" style="margin-bottom:6px">Save these single-use recovery codes now. They will not be shown again:</div>
          <pre id="st-recovery-codes-list" class="code-box" style="white-space:pre-wrap;font-family:var(--font-mono);font-size:12.5px"></pre>
        </div>
      </div>`
          : ""
      }
    </section>
    </div>

    <div data-settings-pane="apps" hidden>
    <section class="panel" id="apps">
      <div class="panel-head">
        <h2>Connected apps</h2>
      </div>
      ${tokenRows}
      <details style="margin-top:12px;border-top:1px solid var(--line);padding-top:10px">
        <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Create a manual access token</summary>
        <div style="display:flex;gap:8px;margin-top:10px">
          <input id="st-token-name" type="text" placeholder="App name (e.g. iA Writer)" style="max-width:280px">
          <button type="button" class="btn btn-sm" id="st-create-token">Create token</button>
        </div>
        <div id="st-new-token-box" style="display:none;margin-top:10px" class="code-box">
          <span id="st-new-token-val"></span>
          <button type="button" class="btn btn-sm" id="st-copy-new-token">Copy</button>
        </div>
      </details>
      <details style="margin-top:10px;border-top:1px solid var(--line);padding-top:10px">
        <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Connect an AI assistant (MCP)</summary>
        <p class="muted" style="font-size:13px;margin:8px 0 8px">Paste this URL into Claude, ChatGPT, Cursor or another remote MCP client and approve access with your passkey or password. Connected assistants appear in the list above and can be revoked at any time.</p>
        <div class="code-box">
          <span id="st-mcp-url" class="mono">${escapeHtml(`${(ctx.site.url || ctx.origin).replace(/\/+$/, "")}/mcp`)}</span>
          <button type="button" class="btn btn-sm" id="st-copy-mcp-url">Copy</button>
        </div>
      </details>
    </section>
    </div>

    <div data-settings-pane="backups" hidden>
    <section class="panel" id="backups">
      <h2>Backups &amp; migration</h2>
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:18px">
        <a class="btn" href="/api/v1/export.zip" download>Download ZIP backup</a>
        <a class="btn btn-ghost" href="/api/v1/export" download="sumi-export.json">Download JSON export</a>
        ${
          backupsStatus.encryption.configured
            ? `<a class="btn btn-ghost" href="/api/v1/backups/snapshot.enc" download>Download encrypted database snapshot</a>`
            : ""
        }
      </div>

      <div style="border-top:1px solid var(--line);padding-top:16px;margin-bottom:18px">
        <h3 style="margin:0 0 6px;font-size:15px">Automated encrypted backups</h3>
        <p class="muted" style="margin-top:0">Back up your entire site (including ActivityPub and ATProto private identity keys, themes, lists, media and ATProto blobs) to S3-compatible storage, Google Drive or both. Snapshots are encrypted with a public key so Sumi never stores your decryption key.</p>
        ${gdriveConnectedFlash ? `<div class="hint" style="color:var(--ok);margin-bottom:10px">Google Drive connected.</div>` : ""}
        ${gdriveErrorFlash ? `<div class="hint" style="color:var(--danger);margin-bottom:10px">${escapeHtml(gdriveErrorFlash)}</div>` : ""}

        <div class="panel-rows">
          <div class="panel-row">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
              <div>
                <strong style="font-size:13.5px">Recovery key</strong>
                ${
                  backupsStatus.encryption.configured
                    ? `<span id="bk-fingerprint" class="muted" style="margin-left:8px;font-size:13px">${escapeHtml(backupsStatus.encryption.keyFingerprint || "Active")}</span>`
                    : `<span id="bk-fingerprint" class="muted" style="margin-left:8px;font-size:13px">Not generated yet</span>`
                }
              </div>
              <button type="button" class="btn btn-sm" id="bk-gen-key">${backupsStatus.encryption.configured ? "Rotate recovery key" : "Generate recovery key"}</button>
            </div>
            <div id="bk-new-key-box" style="display:none;margin-top:10px">
              <div class="hint" style="margin:0 0 6px;color:var(--text)">Save this recovery key in your password manager now. Sumi cannot show it again and you need it to restore snapshots.</div>
              <div class="code-box">
                <span id="bk-new-key-val" class="mono" style="word-break:break-all;font-size:12px"></span>
                <button type="button" class="btn btn-sm" id="bk-copy-key">Copy</button>
              </div>
            </div>
          </div>

          <label class="panel-row" id="bk-portable-label"${backupsStatus.encryption.keyId ? "" : " hidden"}>
            <input type="checkbox" id="bk-portable" ${backupsStatus.encryption.portableCredentials ? "checked" : ""}>
            Allow connected admin apps to include service and owner credentials in encrypted backups with this recovery key.
            Rotating the key resets this permission.
          </label>
          <details class="panel-row"${s3Target.configured ? " open" : ""}>
            <summary>
              <div>
                <strong>S3-compatible storage</strong>
                <span class="muted" style="font-size:12.5px;margin-left:6px">AWS S3, Backblaze B2, Cloudflare R2, MinIO, Tigris</span>
                ${
                  s3Target.configured
                    ? s3Target.lastStatus === "error"
                      ? `<span class="badge badge-danger" style="margin-left:8px">Last backup failed</span>`
                      : `<span class="muted" style="margin-left:8px;font-size:13px">${s3Target.enabled ? "Scheduled" : "Configured"}</span>`
                    : `<span class="muted" style="margin-left:8px;font-size:13px">Not configured</span>`
                }
              </div>
              <span class="btn btn-ghost btn-sm">${s3Target.configured ? "Manage" : "Configure"}</span>
            </summary>
            <div class="panel-row-body">
              ${s3Target.lastBackupAt ? `<div class="muted" style="font-size:12.5px;margin-bottom:8px">Last backup: ${escapeHtml(s3Target.lastBackupAt.slice(0, 16).replace("T", " "))} UTC</div>` : ""}
              ${s3Target.lastError ? `<div style="color:var(--danger);font-size:12.5px;margin-bottom:8px">${escapeHtml(s3Target.lastError)}</div>` : ""}
              <label style="display:inline-flex;align-items:center;gap:6px;margin:0 0 12px;cursor:pointer;font-size:13.5px">
                <input type="checkbox" id="bk-s3-enabled"${s3Target.enabled ? " checked" : ""}> Enable scheduled S3 backups
              </label>
              <div class="field-row">
                <div class="field">
                  <label for="bk-s3-endpoint">Endpoint URL</label>
                  <input id="bk-s3-endpoint" type="url" value="${escapeHtml(s3Target.s3?.endpoint ?? "")}" placeholder="https://s3.us-west-004.backblazeb2.com">
                </div>
                <div class="field">
                  <label for="bk-s3-bucket">Bucket</label>
                  <input id="bk-s3-bucket" type="text" value="${escapeHtml(s3Target.s3?.bucket ?? "")}" placeholder="my-sumi-backups">
                </div>
              </div>
              <div class="field-row">
                <div class="field">
                  <label for="bk-s3-region">Region</label>
                  <input id="bk-s3-region" type="text" value="${escapeHtml(s3Target.s3?.region ?? "auto")}" placeholder="auto">
                </div>
                <div class="field">
                  <label for="bk-s3-prefix">Folder prefix (optional)</label>
                  <input id="bk-s3-prefix" type="text" value="${escapeHtml(s3Target.s3?.prefix ?? "")}" placeholder="mysite">
                </div>
              </div>
              <div class="field-row">
                <div class="field">
                  <label for="bk-s3-key-id">Access key ID</label>
                  <input id="bk-s3-key-id" type="text" value="${escapeHtml(s3Target.s3?.accessKeyId ?? "")}" autocomplete="off">
                </div>
                <div class="field">
                  <label for="bk-s3-secret">Secret access key</label>
                  <input id="bk-s3-secret" type="password" placeholder="${s3Target.s3?.hasSecretAccessKey ? "Saved (leave blank to keep)" : "Secret key"}" autocomplete="new-password">
                </div>
              </div>
              ${renderScheduleRetention("bk-s3", s3Target)}
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <button type="button" class="btn btn-primary btn-sm" id="bk-s3-save">Save &amp; test</button>
                ${s3Target.configured ? `<button type="button" class="btn btn-sm" id="bk-s3-run">Back up now</button>` : ""}
                ${s3Target.configured ? `<button type="button" class="btn btn-ghost btn-danger btn-sm" id="bk-s3-delete">Remove</button>` : ""}
              </div>
              ${
                s3Target.configured
                  ? `<details data-snapshots-details="s3" style="margin-top:12px;border-top:1px solid var(--line);padding-top:10px">
                      <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Restore from S3 snapshot</summary>
                      <div style="margin-top:10px">
                        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
                          <select id="bk-s3-snapshot-select" style="flex:1;min-width:220px" disabled><option value="">Loading snapshots...</option></select>
                          <button type="button" class="btn btn-ghost btn-sm" data-load-snapshots="s3">Refresh</button>
                        </div>
                        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                          <input id="bk-s3-restore-key" type="password" placeholder="Recovery key (sumi-bk-...)" style="flex:1;min-width:220px">
                          <button type="button" class="btn btn-danger btn-sm" data-restore-provider="s3">Restore site</button>
                        </div>
                      </div>
                    </details>`
                  : ""
              }
            </div>
          </details>

          <details class="panel-row"${gdriveTarget.configured ? " open" : ""}>
            <summary>
              <div>
                <strong>Google Drive</strong>
                ${
                  gdriveTarget.configured
                    ? gdriveTarget.lastStatus === "error"
                      ? `<span class="badge badge-danger" style="margin-left:8px">Last backup failed</span>`
                      : `<span class="muted" style="margin-left:8px;font-size:13px">${escapeHtml(gdriveTarget.gdrive?.accountEmail || (gdriveTarget.enabled ? "Scheduled" : "Connected"))}</span>`
                    : `<span class="muted" style="margin-left:8px;font-size:13px">Not connected</span>`
                }
              </div>
              <span class="btn btn-ghost btn-sm">${gdriveTarget.configured ? "Manage" : "Connect"}</span>
            </summary>
            <div class="panel-row-body">
              ${gdriveTarget.lastBackupAt ? `<div class="muted" style="font-size:12.5px;margin-bottom:8px">Last backup: ${escapeHtml(gdriveTarget.lastBackupAt.slice(0, 16).replace("T", " "))} UTC</div>` : ""}
              ${gdriveTarget.lastError ? `<div style="color:var(--danger);font-size:12.5px;margin-bottom:8px">${escapeHtml(gdriveTarget.lastError)}</div>` : ""}
              ${
                gdriveTarget.configured
                  ? `<label style="display:inline-flex;align-items:center;gap:6px;margin:0 0 12px;cursor:pointer;font-size:13.5px">
                      <input type="checkbox" id="bk-gdrive-enabled"${gdriveTarget.enabled ? " checked" : ""}> Enable scheduled Google Drive backups
                    </label>
                    <div class="field">
                      <label for="bk-gdrive-folder">Drive folder name</label>
                      <input id="bk-gdrive-folder" type="text" value="${escapeHtml(gdriveTarget.gdrive?.folderName ?? "Sumi Backups")}" style="max-width:300px">
                    </div>
                    ${renderScheduleRetention("bk-gdrive", gdriveTarget)}
                    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                      <button type="button" class="btn btn-primary btn-sm" id="bk-gdrive-save">Save settings</button>
                      <button type="button" class="btn btn-sm" id="bk-gdrive-run">Back up now</button>
                      <button type="button" class="btn btn-ghost btn-danger btn-sm" id="bk-gdrive-delete">Disconnect</button>
                    </div>
                    <details data-snapshots-details="gdrive" style="margin-top:12px;border-top:1px solid var(--line);padding-top:10px">
                      <summary style="cursor:pointer;font-size:13px;color:var(--muted)">Restore from Google Drive snapshot</summary>
                      <div style="margin-top:10px">
                        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
                          <select id="bk-gdrive-snapshot-select" style="flex:1;min-width:220px" disabled><option value="">Loading snapshots...</option></select>
                          <button type="button" class="btn btn-ghost btn-sm" data-load-snapshots="gdrive">Refresh</button>
                        </div>
                        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                          <input id="bk-gdrive-restore-key" type="password" placeholder="Recovery key (sumi-bk-...)" style="flex:1;min-width:220px">
                          <button type="button" class="btn btn-danger btn-sm" data-restore-provider="gdrive">Restore site</button>
                        </div>
                      </div>
                    </details>`
                  : `<p class="muted" style="margin-top:0">Connect with your own Google Cloud OAuth credentials (redirect URI: <code>${escapeHtml(gdriveRedirectUri)}</code>).</p>
                    <div class="field-row">
                      <div class="field">
                        <label for="bk-gdrive-client-id">Google OAuth Client ID</label>
                        <input id="bk-gdrive-client-id" type="text" placeholder="123456.apps.googleusercontent.com">
                      </div>
                      <div class="field">
                        <label for="bk-gdrive-client-secret">Client Secret</label>
                        <input id="bk-gdrive-client-secret" type="password" placeholder="GOCSPX-...">
                      </div>
                    </div>
                    <div class="field">
                      <label for="bk-gdrive-init-folder">Drive folder name</label>
                      <input id="bk-gdrive-init-folder" type="text" value="Sumi Backups" style="max-width:300px">
                    </div>
                    <button type="button" class="btn btn-primary btn-sm" id="bk-gdrive-oauth">Sign in with Google</button>`
              }
            </div>
          </details>

          <details class="panel-row">
            <summary style="font-size:13px;color:var(--muted)">Restore from an encrypted snapshot file (.enc)</summary>
            <div style="margin-top:10px">
              <div class="field-row">
                <div class="field">
                  <label for="bk-upload-file">Encrypted snapshot file</label>
                  <input id="bk-upload-file" type="file" accept=".enc">
                </div>
                <div class="field">
                  <label for="bk-upload-key">Recovery key</label>
                  <input id="bk-upload-key" type="password" placeholder="sumi-bk-...">
                </div>
              </div>
              <button type="button" class="btn btn-danger btn-sm" id="bk-upload-restore">Restore from file</button>
            </div>
          </details>
        </div>
      </div>
    </section>
    </div>

    <div data-settings-pane="updates" hidden>
    <section class="panel" id="updates">
      <div class="panel-head">
        <h2>Website updates</h2>
        <button type="button" class="btn btn-sm" id="st-check-updates">Check for updates</button>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;font-size:13.5px">
        <span>Sumi <code>${escapeHtml(updateStatus.currentVersion)}</code></span>
        ${
          updateStatus.latest
            ? updateStatus.updateAvailable
              ? `<span class="badge badge-warn">Sumi ${escapeHtml(updateStatus.latest.version)} available</span>`
              : `<span class="muted">Up to date</span>`
            : `<span class="muted">Not checked yet</span>`
        }
      </div>
      ${
        updateStatus.selfUpdate.lastError
          ? `<div class="hint" style="color:var(--danger);margin:0 0 10px">${escapeHtml(updateStatus.selfUpdate.lastError)}</div>`
          : ""
      }
      ${
        updateStatus.selfUpdate.supported
          ? `<p class="muted" style="margin:0;font-size:13px">You can update anytime with <code>sumi update</code>.</p>`
          : `<p class="muted" style="margin:0;font-size:13px">On a self-hosted server, run <code>sumi update</code> (or <code>docker compose pull &amp;&amp; docker compose up -d</code>) to upgrade.</p>`
      }
    </section>

    <details class="panel" style="cursor:default">
      <summary style="cursor:pointer;font-weight:500;font-size:14px;color:var(--muted)">Background jobs</summary>
      <div style="margin-top:14px">
        <div style="display:flex;justify-content:flex-end;margin-bottom:10px">
          <button type="button" class="btn btn-sm" id="st-run-jobs">Run pending jobs</button>
        </div>
        ${jobRows}
      </div>
    </details>
    </div>
  `;

  const script = `
    ${PASSKEY_CLIENT_HELPERS}
    (function() {
      var tabButtons = Array.from(document.querySelectorAll('[data-settings-tab]'));
      var tabPanes = Array.from(document.querySelectorAll('[data-settings-pane]'));
      var hashToTab = {
        general: 'general',
        categories: 'general',
        security: 'security',
        apps: 'apps',
        backups: 'backups',
        updates: 'updates'
      };
      function activateSettingsTab(tabName, updateHash) {
        var resolved = hashToTab[tabName] || 'general';
        tabButtons.forEach(function(btn) {
          btn.classList.toggle('is-active', btn.dataset.settingsTab === resolved);
        });
        tabPanes.forEach(function(pane) {
          pane.hidden = pane.dataset.settingsPane !== resolved;
        });
        if (updateHash && window.history && window.history.replaceState) {
          window.history.replaceState(null, '', resolved === 'general' ? '/admin/settings' : '/admin/settings#' + resolved);
        }
      }
      tabButtons.forEach(function(btn) {
        btn.addEventListener('click', function() {
          activateSettingsTab(btn.dataset.settingsTab, true);
        });
      });
      function syncFromHash() {
        var key = (window.location.hash || '').replace(/^#/, '').toLowerCase();
        if (key) activateSettingsTab(key, false);
      }
      window.addEventListener('hashchange', syncFromHash);
      syncFromHash();
    })();

    var avatarSetupBtn = document.getElementById('st-avatar-setup-btn');
    if (avatarSetupBtn) {
      avatarSetupBtn.addEventListener('click', function() {
        window.sumiShowStorageGuide();
      });
    }
    var avatarFile = document.getElementById('st-avatar-file');
    if (avatarFile) {
      avatarFile.addEventListener('change', async function() {
        var file = avatarFile.files && avatarFile.files[0];
        if (!file) return;
        window.sumiToast('Uploading photo...');
        var fd = new FormData();
        fd.append('file', file);
        var res = await fetch('/media', { method: 'POST', body: fd });
        var data = await res.json().catch(function(){ return {}; });
        if (res.ok && data.path) {
          document.getElementById('st-avatar').value = data.path;
          document.getElementById('st-avatar-preview').innerHTML = '<img src="' + data.path + '" alt="" style="width:100%;height:100%;object-fit:cover">';
          var saveRes = await fetch('/api/v1/site', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ avatar: data.path })
          });
          window.sumiToast(saveRes.ok ? 'Photo updated.' : 'Photo uploaded, but could not save.');
        } else {
          window.sumiToast('Could not upload photo.');
        }
      });
    }

    var stTitleInput = document.getElementById('st-title');
    var stAuthorInput = document.getElementById('st-author');
    if (stTitleInput && stAuthorInput) {
      stTitleInput.addEventListener('input', function() {
        stAuthorInput.placeholder = stTitleInput.value.trim();
      });
    }

    document.getElementById('settings-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var res = await fetch('/api/v1/site', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: document.getElementById('st-title').value.trim(),
          author: document.getElementById('st-author').value.trim(),
          description: document.getElementById('st-description').value.trim() || null,
          url: document.getElementById('st-url').value.trim(),
          avatar: document.getElementById('st-avatar').value.trim() || null,
          urlStyle: document.getElementById('st-url-style').value,
          lang: document.getElementById('st-lang').value.trim() || 'en',
          postsPerPage: Number(document.getElementById('st-per-page').value) || 12
        })
      });
      window.sumiToast(res.ok ? 'Site details saved.' : 'Could not save settings.');
    });

    var siteCategories = ${jsonForHtmlScript(ctx.site.categories)};
    var catListEl = document.getElementById('st-cat-list');
    var catInputEl = document.getElementById('st-cat-input');
    async function persistCategories() {
      var res = await fetch('/api/v1/site', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ categories: siteCategories })
      });
      if (res.ok) {
        var data = await res.json().catch(function() { return {}; });
        if (Array.isArray(data.categories)) siteCategories = data.categories;
        renderCategories();
        window.sumiToast('Categories updated.');
      } else {
        window.sumiToast('Could not save categories.');
      }
    }
    function renderCategories() {
      if (!catListEl) return;
      if (siteCategories.length === 0) {
        catListEl.innerHTML = '<span class="muted">No categories configured yet.</span>';
        return;
      }
      catListEl.innerHTML = '';
      siteCategories.forEach(function(cat) {
        var chip = document.createElement('span');
        chip.className = 'cat-pill';
        chip.style.cursor = 'default';
        var label = document.createElement('span');
        label.textContent = cat;
        var rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'cat-pill-rm';
        rm.setAttribute('aria-label', 'Remove ' + cat);
        rm.textContent = '×';
        rm.addEventListener('click', function() {
          siteCategories = siteCategories.filter(function(c) { return c !== cat; });
          persistCategories();
        });
        chip.appendChild(label);
        chip.appendChild(rm);
        catListEl.appendChild(chip);
      });
    }
    renderCategories();
    document.getElementById('st-categories-form').addEventListener('submit', function(e) {
      e.preventDefault();
      var val = (catInputEl.value || '').trim();
      if (!val) return;
      if (siteCategories.some(function(c) { return c.toLowerCase() === val.toLowerCase(); })) {
        catInputEl.value = '';
        return;
      }
      siteCategories.push(val);
      catInputEl.value = '';
      persistCategories();
    });

    document.getElementById('st-add-passkey').addEventListener('click', async function() {
      try {
        window.sumiToast('Waiting for device...');
        await registerSumiPasskey('Passkey (' + new Date().toISOString().slice(0, 10) + ')');
        window.sumiToast('Passkey registered.');
        setTimeout(function() { window.sumiReload(); }, 400);
      } catch (err) {
        window.sumiToast(err.message || 'Passkey registration failed.');
      }
    });

    document.querySelectorAll('[data-delete-passkey]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/auth/passkeys/' + encodeURIComponent(btn.dataset.deletePasskey), { method: 'DELETE' });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Passkey removed.');
          setTimeout(function() { window.sumiReload(); }, 300);
        } else {
          window.sumiToast(data.message || 'Could not remove passkey.');
        }
      });
    });

    document.getElementById('st-password-form').addEventListener('submit', async function(e) {
      e.preventDefault();
      var username = document.getElementById('st-username').value.trim();
      var password = document.getElementById('st-password').value;
      var confirm = document.getElementById('st-password-confirm').value;
      if (password !== confirm) { window.sumiToast('Passwords do not match.'); return; }
      var res = await fetch('/api/v1/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: username, password: password })
      });
      var data = await res.json().catch(function() { return {}; });
      if (res.ok) {
        window.sumiToast('Password saved.');
        setTimeout(function() { window.sumiReload(); }, 350);
      } else {
        window.sumiToast(data.message || 'Could not save password.');
      }
    });

    var removePwBtn = document.getElementById('st-remove-password');
    if (removePwBtn) {
      removePwBtn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/auth/password', { method: 'DELETE' });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Password removed.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'Could not remove password.');
        }
      });
    }

    var stTotpChallengeId = null;
    var startTotpBtn = document.getElementById('st-start-totp');
    if (startTotpBtn) {
      startTotpBtn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/auth/totp/setup', { method: 'POST' });
        var data = await res.json().catch(function() { return {}; });
        if (!res.ok) { window.sumiToast(data.message || 'Could not start 2FA setup.'); return; }
        stTotpChallengeId = data.challengeId;
        document.getElementById('st-totp-qr').innerHTML = data.qrSvg;
        document.getElementById('st-totp-secret').textContent = data.secret;
        document.getElementById('st-totp-setup').style.display = 'block';
      });
    }

    var confirmTotpBtn = document.getElementById('st-confirm-totp');
    if (confirmTotpBtn) {
      confirmTotpBtn.addEventListener('click', async function() {
        var code = document.getElementById('st-totp-code').value.trim();
        var res = await fetch('/api/v1/auth/totp/confirm', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ challengeId: stTotpChallengeId, code: code })
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          document.getElementById('st-totp-setup').style.display = 'none';
          document.getElementById('st-recovery-codes-list').textContent = (data.recoveryCodes || []).join('\\n');
          document.getElementById('st-recovery-codes-box').style.display = 'block';
          window.sumiToast('Two-factor authentication enabled.');
        } else {
          window.sumiToast(data.message || 'Verification code did not match.');
        }
      });
    }

    var regenBtn = document.getElementById('st-regen-recovery');
    if (regenBtn) {
      regenBtn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/auth/totp/recovery-codes', { method: 'POST' });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          document.getElementById('st-recovery-codes-list').textContent = (data.recoveryCodes || []).join('\\n');
          document.getElementById('st-recovery-codes-box').style.display = 'block';
          window.sumiToast('New recovery codes generated.');
        } else {
          window.sumiToast(data.message || 'Could not regenerate recovery codes.');
        }
      });
    }

    var disableTotpBtn = document.getElementById('st-disable-totp');
    if (disableTotpBtn) {
      disableTotpBtn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/auth/totp', { method: 'DELETE' });
        if (res.ok) {
          window.sumiToast('Two-factor authentication disabled.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast('Could not disable 2FA.');
        }
      });
    }

    document.getElementById('st-create-token').addEventListener('click', async function() {
      var name = document.getElementById('st-token-name').value.trim() || 'App token';
      var res = await fetch('/api/v1/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: name })
      });
      if (!res.ok) { window.sumiToast('Could not create token.'); return; }
      var data = await res.json();
      document.getElementById('st-new-token-val').textContent = data.token;
      document.getElementById('st-new-token-box').style.display = 'flex';
      document.getElementById('st-copy-new-token').onclick = function() {
        window.sumiCopy(data.token, 'Token copied.');
      };
      window.sumiToast('Token created. Copy it now.');
    });

    document.getElementById('st-copy-mcp-url')?.addEventListener('click', function() {
      var val = document.getElementById('st-mcp-url')?.textContent || '';
      if (val) window.sumiCopy(val, 'MCP URL copied.');
    });

    document.querySelectorAll('[data-revoke-token]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var res = await fetch('/api/v1/tokens/' + encodeURIComponent(btn.dataset.revokeToken), { method: 'DELETE' });
        if (res.ok) window.sumiReload();
      });
    });

    document.getElementById('st-check-updates')?.addEventListener('click', async function() {
      window.sumiToast('Checking for Sumi updates...');
      var res = await fetch('/api/v1/updates/check', { method: 'POST' });
      var data = await res.json().catch(function(){ return {}; });
      if (res.ok) {
        window.sumiToast(data.updateAvailable && data.latest ? ('Sumi ' + data.latest.version + ' is available.') : 'Sumi is up to date.');
        setTimeout(function() { window.sumiReload(); }, 400);
      } else {
        window.sumiToast('Could not check for updates.');
      }
    });

    document.getElementById('st-run-jobs').addEventListener('click', async function() {
      var res = await fetch('/api/v1/jobs/run', { method: 'POST' });
      if (res.ok) {
        window.sumiToast('Jobs processed.');
        setTimeout(function() { window.sumiReload(); }, 400);
      }
    });

    function syncBackupScheduleUI(prefix) {
      var cadEl = document.getElementById(prefix + '-cadence');
      if (!cadEl) return;
      var v = cadEl.value;
      var setShow = function(id, show) {
        var el = document.getElementById(id);
        if (el) el.style.display = show ? 'block' : 'none';
      };
      setShow(prefix + '-custom-hours-wrap', v === 'custom');
      setShow(prefix + '-weekday-wrap', v === 'weekly');
      setShow(prefix + '-monthday-wrap', v === 'monthly');
      setShow(prefix + '-hour-wrap', v === 'daily' || v === 'weekly' || v === 'monthly');
    }
    function syncBackupRetentionUI(prefix) {
      var modeEl = document.getElementById(prefix + '-ret-mode');
      if (!modeEl) return;
      var wrap = document.getElementById(prefix + '-ret-val-wrap');
      var label = document.getElementById(prefix + '-ret-val-label');
      if (wrap) wrap.style.display = modeEl.value === 'forever' ? 'none' : 'block';
      if (label) label.textContent = modeEl.value === 'days' ? 'Days to keep' : 'Snapshots to keep';
    }
    document.querySelectorAll('[data-backup-cadence]').forEach(function(sel) {
      sel.addEventListener('change', function() { syncBackupScheduleUI(sel.dataset.backupCadence); });
    });
    document.querySelectorAll('[data-backup-retention]').forEach(function(sel) {
      sel.addEventListener('change', function() { syncBackupRetentionUI(sel.dataset.backupRetention); });
    });

    function readScheduleRetentionPayload(prefix) {
      var cadence = document.getElementById(prefix + '-cadence').value;
      var scheduleDay = cadence === 'monthly'
        ? Number(document.getElementById(prefix + '-monthday').value)
        : Number(document.getElementById(prefix + '-weekday').value);
      return {
        cadence: cadence,
        intervalHours: Number(document.getElementById(prefix + '-interval-hours').value) || 24,
        scheduleHour: Number(document.getElementById(prefix + '-hour').value) || 0,
        scheduleDay: scheduleDay,
        retentionMode: document.getElementById(prefix + '-ret-mode').value,
        retentionValue: Number(document.getElementById(prefix + '-ret-val').value) || 30,
        includeCredentials: Boolean(document.getElementById(prefix + '-include-creds').checked),
        includeOwnerCredentials: Boolean(document.getElementById(prefix + '-include-owner').checked)
      };
    }

    var portableKeyId = ${JSON.stringify(backupsStatus.encryption.keyId ?? "")};
    var portable = document.getElementById('bk-portable');
    if (portable) portable.onchange = async function() {
      portable.disabled = true;
      try {
        var response = await fetch('/api/v1/backups/portable/consent', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approved: portable.checked, keyId: portableKeyId })
        });
        if (!response.ok) throw new Error();
      } catch {
        portable.checked = !portable.checked;
        window.sumiToast('Could not save backup permission. Reload settings and try again.');
      } finally { portable.disabled = false; }
    };
    var bkGenKeyBtn = document.getElementById('bk-gen-key');
    if (bkGenKeyBtn) {
      var isRotate = ${backupsStatus.encryption.configured ? "true" : "false"};
      bkGenKeyBtn.addEventListener('click', async function() {
        if (isRotate && !confirm('Generate a new recovery key? Future snapshots will use the new key; keep your old key to restore older snapshots.')) return;
        bkGenKeyBtn.disabled = true;
        var res;
        try {
          res = await fetch('/api/v1/backups/encryption/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ confirmRotate: isRotate })
          });
          var data = await res.json().catch(function() { return {}; });
        } catch {
          window.sumiToast('Could not confirm key generation. Reload settings to check your recovery key.');
          return;
        } finally {
          bkGenKeyBtn.disabled = false;
        }
        if (res.ok && data.recoveryKey) {
          isRotate = true;
          portableKeyId = data.keyId;
          portable.checked = false;
          document.getElementById('bk-portable-label').hidden = false;
          document.getElementById('bk-fingerprint').textContent = data.keyFingerprint;
          bkGenKeyBtn.textContent = 'Rotate recovery key';
          document.getElementById('bk-new-key-val').textContent = data.recoveryKey;
          document.getElementById('bk-new-key-box').style.display = 'block';
          document.getElementById('bk-copy-key').onclick = function() {
            window.sumiCopy(data.recoveryKey, 'Recovery key copied.');
          };
          window.sumiToast('Recovery key generated. Save it now.');
        } else {
          window.sumiToast(data.message || 'Could not generate recovery key.');
        }
      });
    }

    var bkS3SaveBtn = document.getElementById('bk-s3-save');
    if (bkS3SaveBtn) {
      bkS3SaveBtn.addEventListener('click', async function() {
        window.sumiToast('Testing S3 connection...');
        var body = Object.assign({
          enabled: Boolean(document.getElementById('bk-s3-enabled').checked),
          endpoint: document.getElementById('bk-s3-endpoint').value.trim(),
          bucket: document.getElementById('bk-s3-bucket').value.trim(),
          region: document.getElementById('bk-s3-region').value.trim() || 'auto',
          prefix: document.getElementById('bk-s3-prefix').value.trim(),
          accessKeyId: document.getElementById('bk-s3-key-id').value.trim(),
          secretAccessKey: document.getElementById('bk-s3-secret').value.trim() || undefined
        }, readScheduleRetentionPayload('bk-s3'));
        var res = await fetch('/api/v1/backups/targets/s3', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('S3 backup settings saved.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'Could not save S3 settings.');
        }
      });
    }

    var bkS3RunBtn = document.getElementById('bk-s3-run');
    if (bkS3RunBtn) {
      bkS3RunBtn.addEventListener('click', async function() {
        window.sumiToast('Running encrypted S3 backup...');
        var res = await fetch('/api/v1/backups/targets/s3/run', { method: 'POST' });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('S3 backup complete.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'S3 backup failed.');
        }
      });
    }

    var bkS3DeleteBtn = document.getElementById('bk-s3-delete');
    if (bkS3DeleteBtn) {
      bkS3DeleteBtn.addEventListener('click', async function() {
        if (!confirm('Remove S3 backup settings? Existing snapshots in your bucket will not be deleted.')) return;
        var res = await fetch('/api/v1/backups/targets/s3', { method: 'DELETE' });
        if (res.ok) {
          window.sumiToast('S3 backup removed.');
          setTimeout(function() { window.sumiReload(); }, 300);
        }
      });
    }

    var bkGdriveOAuthBtn = document.getElementById('bk-gdrive-oauth');
    if (bkGdriveOAuthBtn) {
      bkGdriveOAuthBtn.addEventListener('click', async function() {
        var clientId = document.getElementById('bk-gdrive-client-id').value.trim();
        var clientSecret = document.getElementById('bk-gdrive-client-secret').value.trim();
        var folderName = document.getElementById('bk-gdrive-init-folder').value.trim() || 'Sumi Backups';
        var res = await fetch('/api/v1/backups/oauth/gdrive/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: clientId, clientSecret: clientSecret, folderName: folderName })
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok && data.authorizeUrl) {
          window.location.href = data.authorizeUrl;
        } else {
          window.sumiToast(data.message || 'Could not start Google sign-in.');
        }
      });
    }

    var bkGdriveSaveBtn = document.getElementById('bk-gdrive-save');
    if (bkGdriveSaveBtn) {
      bkGdriveSaveBtn.addEventListener('click', async function() {
        var body = Object.assign({
          enabled: Boolean(document.getElementById('bk-gdrive-enabled').checked),
          folderName: document.getElementById('bk-gdrive-folder').value.trim() || 'Sumi Backups'
        }, readScheduleRetentionPayload('bk-gdrive'));
        var res = await fetch('/api/v1/backups/targets/gdrive', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Google Drive backup settings saved.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'Could not save Google Drive settings.');
        }
      });
    }

    var bkGdriveRunBtn = document.getElementById('bk-gdrive-run');
    if (bkGdriveRunBtn) {
      bkGdriveRunBtn.addEventListener('click', async function() {
        window.sumiToast('Running encrypted Google Drive backup...');
        var res = await fetch('/api/v1/backups/targets/gdrive/run', { method: 'POST' });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Google Drive backup complete.');
          setTimeout(function() { window.sumiReload(); }, 350);
        } else {
          window.sumiToast(data.message || 'Google Drive backup failed.');
        }
      });
    }

    var bkGdriveDeleteBtn = document.getElementById('bk-gdrive-delete');
    if (bkGdriveDeleteBtn) {
      bkGdriveDeleteBtn.addEventListener('click', async function() {
        if (!confirm('Disconnect Google Drive backups? Existing files in Google Drive will not be deleted.')) return;
        var res = await fetch('/api/v1/backups/targets/gdrive', { method: 'DELETE' });
        if (res.ok) {
          window.sumiToast('Google Drive disconnected.');
          setTimeout(function() { window.sumiReload(); }, 300);
        }
      });
    }

    async function loadBackupSnapshots(provider) {
      var sel = document.getElementById('bk-' + provider + '-snapshot-select');
      if (!sel) return;
      sel.disabled = true;
      sel.innerHTML = '<option value="">Loading snapshots...</option>';
      var res = await fetch('/api/v1/backups/targets/' + encodeURIComponent(provider) + '/snapshots');
      var data = await res.json().catch(function() { return {}; });
      if (!res.ok) {
        sel.innerHTML = '<option value="">Could not load snapshots</option>';
        window.sumiToast(data.message || 'Could not load snapshots.');
        return;
      }
      sel.innerHTML = '';
      var items = data.items || [];
      if (items.length === 0) {
        sel.innerHTML = '<option value="">No snapshots found</option>';
        return;
      }
      items.forEach(function(item) {
        var opt = document.createElement('option');
        opt.value = item.snapshotId;
        opt.textContent = item.createdAt.slice(0, 16).replace('T', ' ') + ' UTC (' + (item.tableCounts && item.tableCounts.posts || 0) + ' posts, ' + (item.mediaCount || 0) + ' media)';
        sel.appendChild(opt);
      });
      sel.disabled = false;
    }

    document.querySelectorAll('[data-snapshots-details]').forEach(function(detailsEl) {
      detailsEl.addEventListener('toggle', function() {
        if (detailsEl.open && !detailsEl.dataset.loaded) {
          detailsEl.dataset.loaded = '1';
          loadBackupSnapshots(detailsEl.dataset.snapshotsDetails);
        }
      });
    });

    document.querySelectorAll('[data-load-snapshots]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        loadBackupSnapshots(btn.dataset.loadSnapshots);
      });
    });

    document.querySelectorAll('[data-restore-provider]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        var provider = btn.dataset.restoreProvider;
        var sel = document.getElementById('bk-' + provider + '-snapshot-select');
        var keyEl = document.getElementById('bk-' + provider + '-restore-key');
        var snapshotId = sel && sel.value;
        var recoveryKey = keyEl && keyEl.value.trim();
        if (!snapshotId) { window.sumiToast('Choose a snapshot first.'); return; }
        if (!recoveryKey) { window.sumiToast('Enter your recovery key.'); return; }
        if (!confirm('Restore this snapshot? Current site content and keys will be replaced with the snapshot.')) return;
        window.sumiToast('Restoring encrypted snapshot...');
        var res = await fetch('/api/v1/backups/targets/' + encodeURIComponent(provider) + '/restore', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ snapshotId: snapshotId, recoveryKey: recoveryKey })
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Site restored (' + (data.restoredRows || 0) + ' rows, ' + (data.restoredMedia || 0) + ' media files).');
          setTimeout(function() { window.sumiReload(); }, 500);
        } else {
          window.sumiToast(data.message || 'Restore failed.');
        }
      });
    });

    var bkUploadRestoreBtn = document.getElementById('bk-upload-restore');
    if (bkUploadRestoreBtn) {
      bkUploadRestoreBtn.addEventListener('click', async function() {
        var fileInput = document.getElementById('bk-upload-file');
        var key = (document.getElementById('bk-upload-key').value || '').trim();
        if (!fileInput || !fileInput.files || !fileInput.files[0]) { window.sumiToast('Choose an encrypted snapshot file first.'); return; }
        if (!key) { window.sumiToast('Enter your recovery key.'); return; }
        if (!confirm('Restore this snapshot file? Current site content and keys will be replaced.')) return;
        var form = new FormData();
        form.append('snapshot', fileInput.files[0]);
        form.append('recoveryKey', key);
        var res = await fetch('/api/v1/backups/restore/upload', { method: 'POST', body: form });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok) {
          window.sumiToast('Snapshot restored.');
          setTimeout(function() { window.sumiReload(); }, 500);
        } else {
          window.sumiToast(data.message || 'Could not restore snapshot.');
        }
      });
    }

  `;

  return c.html(
    renderAdminShell({
      site: ctx.site,
      active: "settings",
      pageTitle: "Settings",
      content,
      script,
      pendingReplies: ctx.pendingReplies,
      runtimeKind: ctx.runtime.runtime,
      mediaEnabled: Boolean(ctx.runtime.media),
    })
  );
}
