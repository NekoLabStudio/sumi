import type { AppContext } from "../core/context.js";
import type { SumiRuntime } from "../ports/index.js";
import { getSiteSettings, updateSiteSettings } from "../db/site.js";
import { createPost, mergePostSyndication, type PostPhoto, type PostVideo } from "../db/posts.js";
import { consumeChallenge, saveChallenge } from "../db/auth.js";
import { sha256Hex } from "../auth/crypto.js";
import { resolveAdminAuth } from "../auth/middleware.js";
import { sanitizeReturnTo } from "../content/safe-html.js";
import { escapeRawHtmlInMarkdown } from "../content/markdown.js";
import { isSafePublicUrl, readResponseBytesWithLimit, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import { inferMimeType, isAudioMime, isImageMime, isVideoMime, normalizeMimeType } from "../media/dimensions.js";
import { MediaStorageConfirmationRequiredError, storeSiteMedia } from "../media/store.js";
import { htmlToPlainText } from "../syndication/text.js";
import { MigrationDedupeIndex } from "../content/migration-dedupe.js";
import { readZipArchive } from "../content/zip.js";
import { followTarget } from "../following/service.js";

export interface MastodonMigrationSummary {
  alsoKnownAs: string[];
  linkedPosts: number;
  importedPosts: number;
  importedReplies: number;
  importedFollows: number;
  skippedBoosts: number;
  skippedPrivate: number;
  importedMedia: number;
  skippedMedia: number;
  importedAvatar?: boolean;
}

export function parseMastodonFollowingCsv(csvText: string): string[] {
  const handles: string[] = [];
  const seen = new Set<string>();
  const lines = csvText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const firstCol = (line.split(",")[0] ?? "").trim().replace(/^"|"$/g, "");
    if (!firstCol || firstCol.toLowerCase() === "account address") continue;
    const normalized = firstCol.replace(/^@/, "");
    const parts = normalized.split("@");
    if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    handles.push(normalized);
  }
  return handles;
}

interface NormalizedMastodonItem {
  id: string;
  url: string;
  publishedAt: string;
  contentHtml: string;
  inReplyTo: string | null;
  inReplyToId: string | null;
  tags: string[];
  attachments: Array<{
    url: string;
    archivePath?: string;
    previewUrl?: string;
    type: "image" | "video" | "audio" | "other";
    mimeType?: string;
    alt?: string;
    width?: number;
    height?: number;
  }>;
}

function htmlToSimpleMarkdown(html: string): string {
  return html
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = htmlToPlainText(inner).trim();
      if (!label || label === href || label.startsWith("http")) return href;
      return `[${label}](${href})`;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Resolves either a full ActivityPub actor URI or a fediverse handle (`@you@mastodon.social`)
 * via WebFinger to its canonical ActivityPub actor URI.
 */
export async function resolveActivityPubActorUri(
  runtime: SumiRuntime,
  handleOrUri: string
): Promise<string> {
  const trimmed = handleOrUri.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;

  const cleaned = trimmed.replace(/^@/, "");
  const parts = cleaned.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid fediverse handle or URI: ${handleOrUri}`);
  }
  const [user, domain] = parts as [string, string];
  const wfUrl = `https://${domain}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${user}@${domain}`)}`;
  const res = await safePublicFetch(
    runtime,
    wfUrl,
    { headers: { accept: "application/jrd+json, application/json" } },
    { requireHttps: true, timeoutMs: 10_000, maxRedirects: 3 }
  );
  if (!res.ok) {
    throw new Error(`WebFinger lookup failed for ${handleOrUri} (${res.status})`);
  }
  const jrd = JSON.parse(await readResponseTextWithLimit(res, 256 * 1024)) as {
    links?: Array<{ rel?: string; type?: string; href?: string }>;
  };
  const selfLink = (jrd.links ?? []).find(
    (l) => l.rel === "self" && l.href && (l.type?.includes("activity+json") || l.type?.includes("ld+json"))
  );
  if (!selfLink?.href) {
    throw new Error(`No ActivityPub actor URI found for ${handleOrUri}`);
  }
  return selfLink.href;
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function extractAttachmentUrl(rawUrl: unknown): string {
  if (typeof rawUrl === "string") return rawUrl.trim();
  if (Array.isArray(rawUrl)) {
    for (const item of rawUrl) {
      const found = extractAttachmentUrl(item);
      if (found) return found;
    }
    return "";
  }
  if (rawUrl && typeof rawUrl === "object") {
    const href = (rawUrl as { href?: unknown; url?: unknown }).href ?? (rawUrl as { url?: unknown }).url;
    if (typeof href === "string") return href.trim();
  }
  return "";
}

function normalizeArchiveMediaPath(rawPath: string): string {
  const clean = rawPath.split(/[?#]/, 1)[0]?.replace(/^\/+/, "") ?? "";
  const idx = clean.indexOf("media_attachments/");
  return idx !== -1 ? clean.slice(idx) : clean;
}

function classifyMastodonAttachment(
  mime: string,
  asType?: string
): "image" | "video" | "audio" | "other" {
  const normMime = normalizeMimeType(mime);
  const typeLower = (asType ?? "").toLowerCase();
  if (isVideoMime(normMime) || typeLower === "video" || typeLower === "gifv") return "video";
  if (isAudioMime(normMime) || typeLower === "audio") return "audio";
  if (isImageMime(normMime) || typeLower === "image") return "image";
  return "other";
}

function filenameFromUrlOrPath(raw: string): string {
  const clean = raw.split(/[?#]/, 1)[0] ?? raw;
  return clean.split("/").pop() || "attachment";
}

const PUBLIC_AS_COLLECTIONS = new Set([
  "https://www.w3.org/ns/activitystreams#Public",
  "http://www.w3.org/ns/activitystreams#Public",
  "as:Public",
  "Public",
]);

function isActivityPubPublic(recipients: unknown): boolean {
  if (!recipients) return false;
  const list = Array.isArray(recipients) ? recipients : [recipients];
  return list.some((r) => typeof r === "string" && PUBLIC_AS_COLLECTIONS.has(r.trim()));
}

function parseMastodonOutboxJson(raw: unknown): {
  items: NormalizedMastodonItem[];
  skippedBoosts: number;
  skippedPrivate: number;
} {
  const doc = raw as { orderedItems?: unknown[] };
  const ordered = Array.isArray(doc?.orderedItems) ? doc.orderedItems : [];
  const items: NormalizedMastodonItem[] = [];
  let skippedBoosts = 0;
  let skippedPrivate = 0;

  for (const entry of ordered) {
    if (!entry || typeof entry !== "object") continue;
    const act = entry as { type?: string; to?: unknown; cc?: unknown; object?: unknown; published?: string; id?: string };
    if (act.type === "Announce") {
      skippedBoosts++;
      continue;
    }
    if (act.type !== "Create" || !act.object || typeof act.object !== "object") continue;

    const note = act.object as {
      id?: string;
      url?: string;
      to?: unknown;
      cc?: unknown;
      content?: string;
      published?: string;
      inReplyTo?: string | null;
      tag?: Array<{ type?: string; name?: string }>;
      attachment?: Array<{ url?: string; mediaType?: string; name?: string; type?: string }>;
    };

    // Privacy guard: if ActivityStreams audience fields are present, require as:Public in `to` or `cc`
    // (excludes Mastodon DMs / direct mentions and followers-only posts from being published publicly!)
    const hasAudience = Boolean(act.to || act.cc || note.to || note.cc);
    if (
      hasAudience &&
      !isActivityPubPublic(act.to) &&
      !isActivityPubPublic(act.cc) &&
      !isActivityPubPublic(note.to) &&
      !isActivityPubPublic(note.cc)
    ) {
      skippedPrivate++;
      continue;
    }
    const url = note.url || note.id || act.id || "";
    if (!url) continue;

    const tags = (note.tag ?? [])
      .filter((t) => t?.type === "Hashtag" && typeof t.name === "string")
      .map((t) => t.name!.replace(/^#/, ""));

    const rawAttachments = Array.isArray(note.attachment)
      ? note.attachment
      : note.attachment && typeof note.attachment === "object"
        ? [note.attachment as { url?: unknown; mediaType?: string; name?: string; type?: string; width?: number; height?: number }]
        : [];

    const attachments = rawAttachments
      .map((a) => {
        const rawUrl = extractAttachmentUrl(a?.url);
        if (!rawUrl) return null;
        const mime = inferMimeType(rawUrl, a?.mediaType);
        const kind = classifyMastodonAttachment(mime, a?.type);
        const att = a as { width?: number; height?: number; name?: string };
        return {
          url: rawUrl,
          archivePath: normalizeArchiveMediaPath(rawUrl),
          type: kind,
          mimeType: mime,
          alt: att.name || undefined,
          ...(typeof att.width === "number" && att.width > 0 ? { width: att.width } : {}),
          ...(typeof att.height === "number" && att.height > 0 ? { height: att.height } : {}),
        };
      })
      .filter((a): a is NonNullable<typeof a> => a !== null);

    items.push({
      id: (note.id || url).split("/").pop() || url,
      url,
      publishedAt: note.published || act.published || new Date().toISOString(),
      contentHtml: note.content || "",
      inReplyTo: typeof note.inReplyTo === "string" && note.inReplyTo.trim() ? note.inReplyTo.trim() : null,
      inReplyToId: null,
      tags,
      attachments,
    });
  }

  return { items, skippedBoosts, skippedPrivate };
}

/**
 * Extracts a normalized HTTPS instance origin from a Mastodon handle (`@you@mastodon.social`),
 * actor URI (`https://mastodon.social/users/you`), or bare hostname (`mastodon.social`).
 */
export function normalizeMastodonInstanceOrigin(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      return parsed.origin;
    } catch {
      return null;
    }
  }
  const withoutAt = trimmed.replace(/^@/, "");
  const domain = withoutAt.includes("@") ? withoutAt.split("@").pop()?.trim() ?? "" : withoutAt;
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) return null;
  return `https://${domain.toLowerCase()}`;
}

function parseNextLinkUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const match = /<([^>]+)>\s*;\s*rel=["']?next["']?/i.exec(linkHeader);
  return match?.[1] ?? null;
}

async function fetchMastodonApiStatuses(
  runtime: SumiRuntime,
  instanceUrl: string,
  accessToken: string,
  maxPages = 10
): Promise<{
  actorUri: string;
  avatarUrl?: string;
  items: NormalizedMastodonItem[];
  followingHandles: string[];
  skippedPrivate: number;
}> {
  const base = instanceUrl.replace(/\/+$/, "");
  const baseUrl = isSafePublicUrl(base);
  if (!baseUrl) {
    throw new Error("Mastodon instance URL must be a public HTTP(S) host.");
  }
  const instanceHost = baseUrl.hostname.toLowerCase();
  const baseOrigin = baseUrl.origin;
  const headers = { authorization: `Bearer ${accessToken}`, accept: "application/json" };

  const acctRes = await safePublicFetch(runtime, `${base}/api/v1/accounts/verify_credentials`, { headers }, { timeoutMs: 10_000 });
  if (!acctRes.ok) {
    throw new Error(`Mastodon verify_credentials failed (${acctRes.status})`);
  }
  const acct = (await acctRes.json()) as {
    id: string;
    username: string;
    url?: string;
    avatar?: string;
    avatar_static?: string;
  };
  const candidateAvatar = acct.avatar || acct.avatar_static;
  const avatarUrl =
    candidateAvatar && /^https?:\/\//i.test(candidateAvatar) && !/\/avatars\/original\/missing\.png/i.test(candidateAvatar)
      ? candidateAvatar
      : undefined;
  let actorUri = `${base}/users/${acct.username}`;
  try {
    actorUri = await resolveActivityPubActorUri(runtime, `@${acct.username}@${instanceHost}`);
  } catch {
    // Fall back to standard Mastodon /users/<username> actor URI
  }

  const items: NormalizedMastodonItem[] = [];
  let skippedPrivate = 0;
  let maxId: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({ exclude_reblogs: "true", limit: "40" });
    if (maxId) qs.set("max_id", maxId);
    const res = await safePublicFetch(
      runtime,
      `${base}/api/v1/accounts/${encodeURIComponent(acct.id)}/statuses?${qs.toString()}`,
      { headers },
      { timeoutMs: 15_000 }
    );
    if (!res.ok) break;
    const batch = (await res.json()) as Array<{
      id: string;
      url?: string;
      uri?: string;
      visibility?: string;
      created_at?: string;
      content?: string;
      in_reply_to_id?: string | null;
      reblog?: unknown;
      tags?: Array<{ name?: string }>;
      media_attachments?: Array<{
        url?: string | null;
        remote_url?: string | null;
        preview_url?: string | null;
        type?: string;
        description?: string | null;
        meta?: { original?: { width?: number; height?: number } };
      }>;
    }>;
    if (!Array.isArray(batch) || batch.length === 0) break;

    for (const s of batch) {
      if (s.reblog) continue;
      // Privacy guard: never import DMs ("direct") or followers-only ("private") posts onto a public blog
      if (s.visibility === "direct" || s.visibility === "private") {
        skippedPrivate++;
        continue;
      }
      items.push({
        id: s.id,
        url: s.url || s.uri || `${base}/statuses/${s.id}`,
        publishedAt: s.created_at || new Date().toISOString(),
        contentHtml: s.content || "",
        inReplyTo: s.in_reply_to_id ? `${base}/statuses/${s.in_reply_to_id}` : null,
        inReplyToId: s.in_reply_to_id ?? null,
        tags: (s.tags ?? []).map((t) => t.name ?? "").filter(Boolean),
        attachments: (s.media_attachments ?? [])
          .map((m) => {
            const mediaUrl = (m.url || m.remote_url || "").trim();
            if (!mediaUrl) return null;
            const mime = inferMimeType(mediaUrl);
            const kind = classifyMastodonAttachment(mime, m.type);
            const origWidth = m.meta?.original?.width;
            const origHeight = m.meta?.original?.height;
            return {
              url: mediaUrl,
              previewUrl: m.preview_url && /^https?:\/\//i.test(m.preview_url) ? m.preview_url : undefined,
              type: kind,
              mimeType: mime,
              alt: m.description || undefined,
              ...(typeof origWidth === "number" && origWidth > 0 ? { width: origWidth } : {}),
              ...(typeof origHeight === "number" && origHeight > 0 ? { height: origHeight } : {}),
            };
          })
          .filter((a): a is NonNullable<typeof a> => a !== null),
      });
    }
    maxId = batch[batch.length - 1]?.id;
    if (batch.length < 40) break;
  }

  // Also pull the user's following list via API (best-effort; read:follows scope)
  const followingHandles: string[] = [];
  const seenFollows = new Set<string>();
  let nextFollowUrl: string | null = `${base}/api/v1/accounts/${encodeURIComponent(acct.id)}/following?limit=80`;
  const visitedFollowPages = new Set<string>();
  while (nextFollowUrl && !visitedFollowPages.has(nextFollowUrl)) {
    visitedFollowPages.add(nextFollowUrl);
    // Only follow pagination links on the exact same origin so Bearer tokens can never be exfiltrated
    let validatedNext: URL | null = null;
    try {
      const candidate = new URL(nextFollowUrl, baseOrigin);
      if (candidate.origin === baseOrigin) {
        validatedNext = candidate;
      }
    } catch {
      validatedNext = null;
    }
    if (!validatedNext) break;
    const res = await safePublicFetch(runtime, validatedNext.toString(), { headers }, { timeoutMs: 15_000 }).catch(() => null);
    if (!res || !res.ok) break;
    const batch = (await res.json().catch(() => [])) as Array<{ acct?: string; username?: string }>;
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const f of batch) {
      const raw = (f.acct || f.username || "").trim().replace(/^@/, "");
      if (!raw) continue;
      const fullHandle = raw.includes("@") ? raw : `${raw}@${instanceHost}`;
      const key = fullHandle.toLowerCase();
      if (seenFollows.has(key)) continue;
      seenFollows.add(key);
      followingHandles.push(fullHandle);
    }
    nextFollowUrl = parseNextLinkUrl(res.headers.get("link"));
  }

  return { actorUri, avatarUrl, items, followingHandles, skippedPrivate };
}

const MASTODON_MEDIA_CONFIRM_MESSAGE =
  "Media storage (Cloudflare R2 or local disk) is not enabled. Enable storage first to copy your photos, videos and avatar, or confirm that you understand media will be skipped.";

export async function migrateMastodonAccount(
  runtime: SumiRuntime,
  options: {
    mode: "api" | "archive" | "identity_only";
    alsoKnownAs?: string;
    handle?: string;
    domain?: string | null;
    instanceUrl?: string;
    accessToken?: string;
    outboxJson?: unknown;
    actorJson?: unknown;
    followingCsv?: string;
    mediaFiles?: Array<{ path: string; bytes?: Uint8Array; contentBase64?: string; contentType?: string }>;
    allowSkipMedia?: boolean;
    fallbackOrigin: string;
  }
): Promise<MastodonMigrationSummary> {
  if (options.mode !== "identity_only" && !runtime.media && !options.allowSkipMedia) {
    throw new MediaStorageConfirmationRequiredError(MASTODON_MEDIA_CONFIRM_MESSAGE);
  }

  let site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? options.fallbackOrigin);
  const akaSet = new Set(site.activitypubConfig.alsoKnownAs ?? []);

  let items: NormalizedMastodonItem[] = [];
  let apiFollowingHandles: string[] = [];
  let apiAvatarUrl: string | undefined;
  let skippedBoosts = 0;
  let skippedPrivate = 0;

  if (options.alsoKnownAs?.trim()) {
    const resolved = await resolveActivityPubActorUri(runtime, options.alsoKnownAs.trim());
    akaSet.add(resolved);
  }

  if (options.actorJson && typeof options.actorJson === "object") {
    const actorId = (options.actorJson as { id?: unknown }).id;
    if (typeof actorId === "string" && /^https?:\/\//i.test(actorId.trim())) {
      akaSet.add(actorId.trim());
    }
  }

  if (options.mode === "api") {
    if (!options.instanceUrl || !options.accessToken) {
      throw new Error("Mastodon API migration requires instanceUrl and accessToken.");
    }
    const fetched = await fetchMastodonApiStatuses(runtime, options.instanceUrl, options.accessToken);
    akaSet.add(fetched.actorUri);
    apiAvatarUrl = fetched.avatarUrl;
    items = fetched.items;
    apiFollowingHandles = fetched.followingHandles;
    skippedPrivate = fetched.skippedPrivate;
  } else if (options.mode === "archive" && options.outboxJson) {
    const parsed = parseMastodonOutboxJson(options.outboxJson);
    items = parsed.items;
    skippedBoosts = parsed.skippedBoosts;
    skippedPrivate = parsed.skippedPrivate;
  }

  const alsoKnownAs = Array.from(akaSet);
  site = await updateSiteSettings(
    runtime.db,
    {
      features: { activitypub: true },
      activitypubConfig: {
        ...(options.handle?.trim() ? { handle: options.handle.trim() } : {}),
        ...(options.domain !== undefined ? { domain: options.domain } : {}),
        alsoKnownAs,
      },
    },
    options.fallbackOrigin
  );

  // Build lookup map for uploaded archive media files (supports both Uint8Array and base64)
  const archiveMediaMap = new Map<string, { bytes?: Uint8Array; contentBase64?: string; contentType?: string }>();
  for (const mf of options.mediaFiles ?? []) {
    const norm = normalizeArchiveMediaPath(mf.path);
    archiveMediaMap.set(norm, mf);
    const base = mf.path.replace(/^\/+/, "");
    if (base !== norm) archiveMediaMap.set(base, mf);
    archiveMediaMap.set(filenameFromUrlOrPath(norm), mf);
  }
  const fallbackArchiveOrigin =
    (options.instanceUrl ? normalizeMastodonInstanceOrigin(options.instanceUrl) : null) ??
    (alsoKnownAs[0] ? normalizeMastodonInstanceOrigin(alsoKnownAs[0]) : null);

  // Best-effort profile avatar migration when site has no avatar yet and media storage is enabled
  let importedAvatar = false;
  if (runtime.media && !site.avatar && options.mode !== "identity_only") {
    let avatarBytes: Uint8Array | null = null;
    let avatarFilename = "avatar.jpg";
    let avatarMime: string | undefined;

    if (apiAvatarUrl) {
      try {
        const res = await safePublicFetch(runtime, apiAvatarUrl, {}, { timeoutMs: 10_000, maxRedirects: 3 });
        if (res.ok) {
          avatarBytes = await readResponseBytesWithLimit(res, 10 * 1024 * 1024);
          avatarMime = normalizeMimeType(res.headers.get("content-type")) || inferMimeType(apiAvatarUrl);
          avatarFilename = filenameFromUrlOrPath(apiAvatarUrl);
        }
      } catch {
        // Non-fatal avatar fetch failure
      }
    } else if (options.actorJson && typeof options.actorJson === "object") {
      const actorDoc = options.actorJson as { icon?: { url?: unknown; mediaType?: string } };
      const iconUrl = extractAttachmentUrl(actorDoc.icon?.url);
      if (iconUrl) {
        const iconName = filenameFromUrlOrPath(iconUrl);
        const hit = archiveMediaMap.get(normalizeArchiveMediaPath(iconUrl)) ?? archiveMediaMap.get(iconName);
        if (hit) {
          avatarBytes = hit.bytes ?? (hit.contentBase64 ? decodeBase64(hit.contentBase64) : null);
          avatarMime = hit.contentType || actorDoc.icon?.mediaType || inferMimeType(iconName);
          avatarFilename = iconName;
        }
      }
    }

    if (avatarBytes && avatarBytes.byteLength > 0) {
      const storedAvatar = await storeSiteMedia(runtime, {
        bytes: avatarBytes,
        filename: avatarFilename,
        contentType: avatarMime,
        optimize: true,
        generateVariants: false,
        dedupeExisting: true,
      });
      if (storedAvatar && isImageMime(storedAvatar.contentType)) {
        site = await updateSiteSettings(runtime.db, { avatar: storedAvatar.path }, options.fallbackOrigin);
        importedAvatar = true;
      }
    }
  }

  // Sort oldest-first so internal self-replies can resolve their parent's canonical Sumi URL
  items.sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));

  const dedupe = await MigrationDedupeIndex.build(runtime.db, site.url);
  const externalToSumiUrl = new Map<string, string>();
  let linkedPosts = 0;
  let importedPosts = 0;
  let importedReplies = 0;
  let importedMedia = 0;
  let skippedMedia = 0;

  for (const item of items) {
    const plain = htmlToPlainText(item.contentHtml);
    let markdown = escapeRawHtmlInMarkdown(htmlToSimpleMarkdown(item.contentHtml));
    const publishedAt = !Number.isNaN(Date.parse(item.publishedAt))
      ? new Date(item.publishedAt).toISOString()
      : new Date().toISOString();
    const isReply = Boolean(item.inReplyTo || item.inReplyToId);

    // Extract any hrefs from Mastodon HTML for canonical link matching
    const hrefs: string[] = [];
    const hrefRegex = /\bhref\s*=\s*["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = hrefRegex.exec(item.contentHtml)) !== null) {
      hrefs.push(m[1]!);
    }

    // Fast path: check ID / URL / canonical link / text match before downloading any attachments
    let match = dedupe.findMatch({
      provider: "mastodon",
      externalId: item.id,
      externalUrl: item.url,
      plainText: plain,
      extraLinks: hrefs,
      publishedAtIso: publishedAt,
      kind: isReply ? "reply" : "post",
    });

    if (match) {
      await mergePostSyndication(runtime.db, match.post.id, {
        mastodon: {
          status: "published",
          id: item.id,
          url: item.url,
          publishedAt,
        },
      });
      const canonical = `${site.url.replace(/\/+$/, "")}${match.post.urlPath}`;
      externalToSumiUrl.set(item.url, canonical);
      externalToSumiUrl.set(item.id, canonical);
      linkedPosts++;
      continue;
    }

    // Load attachment bytes (only when media storage is enabled; otherwise skip cleanly without hotlinking)
    const loadedAttachments: Array<{
      att: NormalizedMastodonItem["attachments"][number];
      bytes: Uint8Array | null;
      mimeType: string;
      filename: string;
      sha256?: string;
    }> = [];
    const mediaHashes: string[] = [];

    if (!runtime.media) {
      skippedMedia += item.attachments.length;
    } else {
      for (const att of item.attachments) {
        let bytes: Uint8Array | null = null;
        let mimeType = att.mimeType || inferMimeType(att.url);
        const filename = filenameFromUrlOrPath(att.url);

        const archiveHit =
          (att.archivePath ? archiveMediaMap.get(att.archivePath) : undefined) ??
          archiveMediaMap.get(filename);
        if (archiveHit) {
          bytes = archiveHit.bytes ?? (archiveHit.contentBase64 ? decodeBase64(archiveHit.contentBase64) : null);
          if (archiveHit.contentType) mimeType = normalizeMimeType(archiveHit.contentType) || mimeType;
        } else {
          const remoteUrl = /^https?:\/\//i.test(att.url)
            ? att.url
            : fallbackArchiveOrigin && att.archivePath
              ? `${fallbackArchiveOrigin}/system/${att.archivePath}`
              : null;
          if (remoteUrl) {
            try {
              const res = await safePublicFetch(runtime, remoteUrl, {}, { timeoutMs: 15_000, maxRedirects: 3 });
              if (res.ok) {
                bytes = await readResponseBytesWithLimit(res, 25 * 1024 * 1024);
                const headerMime = normalizeMimeType(res.headers.get("content-type"));
                if (headerMime && headerMime !== "application/octet-stream") {
                  mimeType = headerMime;
                }
              }
            } catch {
              // Remote fetch failed
            }
          }
        }

        let sha256: string | undefined;
        if (bytes) {
          sha256 = await sha256Hex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
          mediaHashes.push(sha256);
        }
        loadedAttachments.push({ att, bytes, mimeType, filename, sha256 });
      }
    }

    // Second dedupe pass with media SHA-256 hashes (catches captionless photo/video posts cross-posted across networks!)
    if (mediaHashes.length > 0) {
      match = dedupe.findMatch({
        provider: "mastodon",
        externalId: item.id,
        externalUrl: item.url,
        plainText: plain,
        extraLinks: hrefs,
        mediaHashes,
        publishedAtIso: publishedAt,
        kind: isReply ? "reply" : "post",
      });
      if (match) {
        await mergePostSyndication(runtime.db, match.post.id, {
          mastodon: {
            status: "published",
            id: item.id,
            url: item.url,
            publishedAt,
          },
        });
        const canonical = `${site.url.replace(/\/+$/, "")}${match.post.urlPath}`;
        externalToSumiUrl.set(item.url, canonical);
        externalToSumiUrl.set(item.id, canonical);
        linkedPosts++;
        continue;
      }
    }

    const photos: PostPhoto[] = [];
    const videos: PostVideo[] = [];
    const extraMarkdownLinks: string[] = [];

    for (const entry of loadedAttachments) {
      if (!entry.bytes) {
        skippedMedia++;
        continue;
      }
      const stored = await storeSiteMedia(runtime, {
        bytes: entry.bytes,
        filename: entry.filename,
        contentType: entry.mimeType,
        createdAtIso: publishedAt,
        alt: entry.att.alt,
        sha256: entry.sha256,
        optimize: false,
        generateVariants: false,
        dedupeExisting: true,
      });
      if (!stored) {
        skippedMedia++;
        continue;
      }
      importedMedia++;

      const effectiveKind = classifyMastodonAttachment(stored.contentType, entry.att.type);
      if (effectiveKind === "video") {
        let posterPath: string | undefined;
        if (entry.att.previewUrl) {
          try {
            const pRes = await safePublicFetch(runtime, entry.att.previewUrl, {}, { timeoutMs: 10_000, maxRedirects: 3 });
            if (pRes.ok) {
              const pBytes = await readResponseBytesWithLimit(pRes, 10 * 1024 * 1024);
              const pStored = await storeSiteMedia(runtime, {
                bytes: pBytes,
                filename: filenameFromUrlOrPath(entry.att.previewUrl),
                contentType: pRes.headers.get("content-type"),
                createdAtIso: publishedAt,
                optimize: false,
                generateVariants: false,
                dedupeExisting: true,
              });
              if (pStored && isImageMime(pStored.contentType)) {
                posterPath = pStored.path;
              }
            }
          } catch {
            // Optional video poster fetch failure is non-fatal
          }
        }
        videos.push({
          url: stored.path,
          ...(posterPath ? { poster: posterPath } : {}),
          contentType: stored.contentType,
          sizeBytes: stored.sizeBytes,
          alt: entry.att.alt,
        });
      } else if (effectiveKind === "image") {
        const width = stored.width ?? entry.att.width;
        const height = stored.height ?? entry.att.height;
        photos.push({
          url: stored.path,
          alt: entry.att.alt,
          ...(width && height ? { width, height } : {}),
        });
      } else {
        // Audio or other document attachment: link cleanly in Markdown rather than broken <img>
        const label = entry.att.alt?.trim() || (effectiveKind === "audio" ? "Audio attachment" : stored.filename);
        extraMarkdownLinks.push(`[${label}](${stored.path})`);
      }
    }

    const photoMarkdownLines = photos
      .filter((p) => p.url && !markdown.includes(p.url))
      .map((p) => {
        const alt = (p.alt ?? "").trim().replace(/\[/g, "\\[").replace(/\]/g, "\\]");
        return `![${alt}](${p.url})`;
      });
    if (photoMarkdownLines.length > 0) {
      const photosBlock = photoMarkdownLines.join("\n\n");
      markdown = markdown ? `${markdown}\n\n${photosBlock}` : photosBlock;
    }

    if (extraMarkdownLinks.length > 0) {
      const linksBlock = extraMarkdownLinks.join("\n\n");
      markdown = markdown ? `${markdown}\n\n${linksBlock}` : linksBlock;
    }

    if (!markdown && photos.length === 0 && videos.length === 0) continue;

    if (isReply) {
      const resolvedParent =
        (item.inReplyTo ? externalToSumiUrl.get(item.inReplyTo) : undefined) ??
        (item.inReplyToId ? externalToSumiUrl.get(item.inReplyToId) : undefined) ??
        item.inReplyTo;

      const created = await createPost(
        runtime.db,
        {
          kind: "reply",
          markdown,
          publishedAt,
          status: "published",
          categories: item.tags,
          photos,
          videos,
          inReplyTo: resolvedParent,
          replyTarget: {
            url: resolvedParent ?? undefined,
            id: item.inReplyToId ?? undefined,
          },
          privateReply: true,
          syndication: {
            mastodon: { status: "published", id: item.id, url: item.url, publishedAt },
          },
        },
        site.urlStyle,
        site.timezone
      );
      const canonical = `${site.url.replace(/\/+$/, "")}${created.urlPath}`;
      externalToSumiUrl.set(item.url, canonical);
      externalToSumiUrl.set(item.id, canonical);
      dedupe.indexPost(created, mediaHashes);
      importedReplies++;
    } else {
      const created = await createPost(
        runtime.db,
        {
          kind: "post",
          title: null,
          markdown,
          publishedAt,
          status: "published",
          categories: item.tags,
          photos,
          videos,
          syndication: {
            mastodon: { status: "published", id: item.id, url: item.url, publishedAt },
          },
        },
        site.urlStyle,
        site.timezone
      );
      const canonical = `${site.url.replace(/\/+$/, "")}${created.urlPath}`;
      externalToSumiUrl.set(item.url, canonical);
      externalToSumiUrl.set(item.id, canonical);
      dedupe.indexPost(created, mediaHashes);
      importedPosts++;
    }
  }

  let importedFollows = 0;
  const followHandles = new Set<string>();
  for (const h of apiFollowingHandles) followHandles.add(h);
  if (options.followingCsv && options.followingCsv.trim()) {
    for (const h of parseMastodonFollowingCsv(options.followingCsv)) {
      followHandles.add(h);
    }
  }
  for (const handle of followHandles) {
    try {
      const res = await followTarget(
        runtime,
        { kind: "activitypub", handle, source: "mastodon-migration" },
        options.fallbackOrigin
      );
      importedFollows += res.created;
    } catch {
      // One unreachable remote server should not abort the rest of the migration
    }
  }

  return {
    alsoKnownAs,
    linkedPosts,
    importedPosts,
    importedReplies,
    importedFollows,
    skippedBoosts,
    skippedPrivate,
    importedMedia,
    skippedMedia,
    ...(importedAvatar ? { importedAvatar: true } : {}),
  };
}

interface PendingMastodonMigrateOAuth {
  instanceUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  returnTo: string;
  allowSkipMedia?: boolean;
}

export async function handleStartMastodonMigrateOAuthApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const siteBase = (site.url || origin).replace(/\/+$/, "");
  const body = (await c.req.json().catch(() => ({}))) as {
    handleOrInstance?: string;
    instanceUrl?: string;
    returnTo?: string;
    allowSkipMedia?: boolean;
  };
  if (!runtime.media && !body.allowSkipMedia) {
    return c.json(
      { error: "media_storage_confirmation_required", message: MASTODON_MEDIA_CONFIRM_MESSAGE },
      400
    );
  }
  const rawInput =
    body.handleOrInstance?.trim() ||
    body.instanceUrl?.trim() ||
    site.activitypubConfig.alsoKnownAs?.[0] ||
    "";
  const instanceUrl = normalizeMastodonInstanceOrigin(rawInput);
  if (!instanceUrl || !isSafePublicUrl(instanceUrl)) {
    return c.json(
      { error: "invalid_request", message: "Enter your Mastodon handle or server (for example @you@mastodon.social)." },
      400
    );
  }

  const sanitizeMigrateReturnTo = (raw: string | undefined): string => {
    if (!raw) return "/admin/social";
    const trimmed = raw.trim();
    if (trimmed.startsWith("/")) {
      return sanitizeReturnTo(trimmed, "/admin/social");
    }
    // Only allow explicit first-party native app deep-link scheme
    if (/^inkstead:\/\/[a-z0-9._~/?#=&%-]+$/i.test(trimmed)) {
      return trimmed;
    }
    return "/admin/social";
  };

  const returnTo = sanitizeMigrateReturnTo(body.returnTo);
  const redirectUri = `${siteBase}/admin/social/migrate/mastodon/callback`;
  const scopes = "read:accounts read:statuses read:follows";

  const regRes = await safePublicFetch(
    runtime,
    `${instanceUrl}/api/v1/apps`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: site.title ? `${site.title} (Sumi migration)` : "Sumi migration",
        redirect_uris: redirectUri,
        scopes,
        website: siteBase,
      }),
    },
    { timeoutMs: 10_000, maxRedirects: 2 }
  );
  if (!regRes.ok) {
    return c.json(
      {
        error: "app_registration_failed",
        message: `Could not start Mastodon sign-in on ${instanceUrl} (HTTP ${regRes.status}).`,
      },
      400
    );
  }
  const app = (await regRes.json()) as { client_id?: string; client_secret?: string };
  if (!app.client_id || !app.client_secret) {
    return c.json({ error: "app_registration_failed", message: "Mastodon server did not return OAuth credentials." }, 400);
  }

  const state = await saveChallenge(
    runtime.db,
    "mastodon_migrate_oauth",
    JSON.stringify({
      instanceUrl,
      clientId: app.client_id,
      clientSecret: app.client_secret,
      redirectUri,
      returnTo,
      ...(body.allowSkipMedia ? { allowSkipMedia: true } : {}),
    } satisfies PendingMastodonMigrateOAuth),
    10
  );

  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: app.client_id,
    redirect_uri: redirectUri,
    scope: scopes,
    state,
  });

  return c.json({
    ok: true,
    instanceUrl,
    authorizeUrl: `${instanceUrl}/oauth/authorize?${authParams.toString()}`,
  });
}

export async function handleMastodonMigrateOAuthCallback(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAdminAuth(c);
  if (!auth) {
    const url = new URL(c.req.url);
    return c.redirect(`/admin/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
  }

  const url = new URL(c.req.url);
  const error = url.searchParams.get("error");
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";

  const redirectErr = (returnTo: string, message: string) =>
    c.redirect(`${returnTo}?masto_migrate_error=${encodeURIComponent(message)}`, 302);

  if (error) {
    return redirectErr("/admin/social", `Mastodon sign-in cancelled (${error}).`);
  }
  if (!state || !code) {
    return redirectErr("/admin/social", "Missing OAuth callback parameters.");
  }

  const rawPending = await consumeChallenge(runtime.db, state, "mastodon_migrate_oauth");
  if (!rawPending) {
    return redirectErr("/admin/social", "Migration sign-in expired. Please try again.");
  }

  let pending: PendingMastodonMigrateOAuth;
  try {
    pending = JSON.parse(rawPending) as PendingMastodonMigrateOAuth;
  } catch {
    return redirectErr("/admin/social", "Invalid migration sign-in state.");
  }

  const tokenRes = await safePublicFetch(runtime, `${pending.instanceUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: pending.clientId,
      client_secret: pending.clientSecret,
      redirect_uri: pending.redirectUri,
    }).toString(),
  });
  if (!tokenRes.ok) {
    return redirectErr(pending.returnTo, `Mastodon token exchange failed (${tokenRes.status}).`);
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  if (!tokenJson.access_token) {
    return redirectErr(pending.returnTo, "Mastodon did not return an access token.");
  }

  try {
    const summary = await migrateMastodonAccount(runtime, {
      mode: "api",
      instanceUrl: pending.instanceUrl,
      accessToken: tokenJson.access_token,
      allowSkipMedia: Boolean(pending.allowSkipMedia),
      fallbackOrigin: url.origin,
    });

    // Best-effort revoke the one-time read token since Sumi never stores it
    await runtime
      .fetch(`${pending.instanceUrl}/oauth/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: pending.clientId,
          client_secret: pending.clientSecret,
          token: tokenJson.access_token,
        }).toString(),
      })
      .catch(() => {});

    const qs = new URLSearchParams({
      masto_migrated: "1",
      linked: String(summary.linkedPosts),
      posts: String(summary.importedPosts),
      replies: String(summary.importedReplies),
      follows: String(summary.importedFollows),
      ...(summary.skippedMedia > 0 ? { skipped_media: String(summary.skippedMedia) } : {}),
    });
    return c.redirect(`${pending.returnTo}?${qs.toString()}`, 302);
  } catch (err) {
    return redirectErr(pending.returnTo, err instanceof Error ? err.message : String(err));
  }
}

export async function handleUnlinkMastodonAliasApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const body = (await c.req.json().catch(() => ({}))) as { actorUri?: string };
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const existing = site.activitypubConfig.alsoKnownAs ?? [];
  const next = body.actorUri ? existing.filter((u) => u !== body.actorUri) : [];
  const updated = await updateSiteSettings(
    runtime.db,
    { activitypubConfig: { alsoKnownAs: next } },
    origin
  );
  return c.json({ ok: true, alsoKnownAs: updated.activitypubConfig.alsoKnownAs });
}

export async function handleMigrateMastodonApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const body = (await c.req.json()) as {
    mode?: "api" | "archive" | "identity_only";
    alsoKnownAs?: string;
    handle?: string;
    domain?: string | null;
    instanceUrl?: string;
    accessToken?: string;
    outboxJson?: unknown;
    actorJson?: unknown;
    followingCsv?: string;
    mediaFiles?: Array<{ path: string; contentBase64: string; contentType?: string }>;
    allowSkipMedia?: boolean;
  };

  try {
    const summary = await migrateMastodonAccount(runtime, {
      mode: body.mode ?? (body.outboxJson ? "archive" : body.instanceUrl ? "api" : "identity_only"),
      alsoKnownAs: body.alsoKnownAs,
      handle: body.handle,
      domain: body.domain,
      instanceUrl: body.instanceUrl,
      accessToken: body.accessToken,
      outboxJson: body.outboxJson,
      actorJson: body.actorJson,
      followingCsv: body.followingCsv,
      mediaFiles: body.mediaFiles,
      allowSkipMedia: Boolean(body.allowSkipMedia),
      fallbackOrigin: origin,
    });
    return c.json(summary);
  } catch (err) {
    if (err instanceof MediaStorageConfirmationRequiredError) {
      return c.json({ error: "media_storage_confirmation_required", message: err.message }, 400);
    }
    return c.json({ error: "migration_failed", message: err instanceof Error ? err.message : String(err) }, 400);
  }
}

export async function handleMigrateMastodonZipApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const url = new URL(c.req.url);
  const origin = url.origin;
  const contentType = c.req.header("content-type") ?? "";

  let zipBytes: Uint8Array | null = null;
  let alsoKnownAs: string | undefined;
  let allowSkipMedia =
    url.searchParams.get("allowSkipMedia") === "1" || url.searchParams.get("allowSkipMedia") === "true";

  try {
    if (contentType.includes("multipart/form-data")) {
      const form = await c.req.formData();
      const file = form.get("archive");
      const aka = form.get("alsoKnownAs");
      const skipFlag = form.get("allowSkipMedia");
      if (typeof aka === "string" && aka.trim()) alsoKnownAs = aka.trim();
      if (skipFlag === "true" || skipFlag === "1") allowSkipMedia = true;
      if (file && typeof file !== "string") {
        zipBytes = new Uint8Array(await file.arrayBuffer());
      }
    } else {
      zipBytes = new Uint8Array(await c.req.arrayBuffer());
    }
    if (!zipBytes || zipBytes.byteLength === 0) {
      return c.json({ error: "invalid_request", message: "Upload a Mastodon export .zip file." }, 400);
    }

    const entries = await readZipArchive(zipBytes);
    const decoder = new TextDecoder();
    let outboxJson: unknown;
    let actorJson: unknown;
    let followingCsv: string | undefined;
    const mediaFiles: Array<{ path: string; bytes: Uint8Array; contentType?: string }> = [];

    for (const [rawPath, data] of entries) {
      const norm = rawPath.replace(/^\/+/, "");
      const base = norm.split("/").pop()?.toLowerCase() ?? "";
      if (base === "outbox.json") {
        outboxJson = JSON.parse(decoder.decode(data));
      } else if (base === "actor.json") {
        try {
          actorJson = JSON.parse(decoder.decode(data));
        } catch {
          // ignore invalid actor.json
        }
      } else if (base === "following_accounts.csv") {
        followingCsv = decoder.decode(data);
      } else if (norm.includes("media_attachments/")) {
        const rel = norm.slice(norm.indexOf("media_attachments/"));
        mediaFiles.push({ path: rel, bytes: data, contentType: inferMimeType(rel) });
      } else if (/^avatar\.[a-z0-9]+$/i.test(base)) {
        mediaFiles.push({ path: base, bytes: data, contentType: inferMimeType(base) });
      }
    }

    if (!outboxJson && !followingCsv) {
      return c.json(
        { error: "invalid_archive", message: "Could not find outbox.json or following_accounts.csv inside this ZIP." },
        400
      );
    }

    const summary = await migrateMastodonAccount(runtime, {
      mode: outboxJson ? "archive" : "identity_only",
      alsoKnownAs,
      outboxJson,
      actorJson,
      followingCsv,
      mediaFiles,
      allowSkipMedia,
      fallbackOrigin: origin,
    });
    return c.json(summary);
  } catch (err) {
    if (err instanceof MediaStorageConfirmationRequiredError) {
      return c.json({ error: "media_storage_confirmation_required", message: err.message }, 400);
    }
    return c.json({ error: "migration_failed", message: err instanceof Error ? err.message : String(err) }, 400);
  }
}
