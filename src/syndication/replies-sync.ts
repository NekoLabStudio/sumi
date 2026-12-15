import { safePublicFetch } from "../core/safe-fetch.js";
import type { AppContext } from "../core/context.js";
import type { Database, SumiRuntime } from "../ports/index.js";
import { getPostById, listPosts, type PostRecord } from "../db/posts.js";
import { getSiteSettings } from "../db/site.js";
import { canonicalPostUrl, htmlToPlainText } from "./text.js";
import { resolveProviderCredentials } from "./credentials.js";
import { pruneMissingSyncedReplies, upsertWebmention, type WebmentionRecord } from "../webmentions/db.js";

interface MastodonStatusItem {
  id?: string;
  in_reply_to_id?: string | null;
  url?: string;
  content?: string;
  created_at?: string;
  account?: {
    acct?: string;
    username?: string;
    display_name?: string;
    url?: string;
    avatar_static?: string;
    avatar?: string;
  };
}

interface BskyThreadNode {
  post?: {
    uri?: string;
    cid?: string;
    indexedAt?: string;
    author?: {
      did?: string;
      handle?: string;
      displayName?: string;
      avatar?: string;
    };
    record?: {
      text?: string;
      createdAt?: string;
    };
  };
  replies?: BskyThreadNode[];
}

function blueskyWebUrl(uri: string, handle: string): string {
  const rkey = uri.split("/").pop() ?? "";
  if (!rkey || !handle) return uri;
  return `https://bsky.app/profile/${encodeURIComponent(handle).replace(/%3A/g, ":")}/post/${encodeURIComponent(rkey)}`;
}

export function extractBlueskyAtUri(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("at://")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host === "bsky.app" || host === "www.bsky.app" || host === "main.bsky.dev") {
      const m = /^\/profile\/([^/]+)\/post\/([^/?#]+)/.exec(parsed.pathname);
      if (m?.[1] && m?.[2]) {
        return `at://${decodeURIComponent(m[1])}/app.bsky.feed.post/${decodeURIComponent(m[2])}`;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function extractMastodonAuthorHandle(url: string | undefined): string {
  const m = /\/@([^/?#]+)/.exec(url ?? "");
  return m?.[1]?.toLowerCase() ?? "";
}

// Author context belongs to authenticated conversations only. Keep it out of
// the moderation queue, public webmentions and incoming notification counts.
type ThreadContext = {
  authors: Parameters<typeof upsertWebmention>[1][];
  parents: Record<string, string>;
};

function threadKey(postId: string, provider: string) {
  return `reply-context:${postId}:${provider}`;
}

async function saveContext(db: Database, postId: string, provider: string, context: ThreadContext) {
  const key = threadKey(postId, provider);
  if (!context.authors.length) {
    await db.execute("DELETE FROM kv_store WHERE key = ?", [key]);
    return;
  }
  await db.execute("INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, NULL)",
    [key, JSON.stringify(context)]);
}

export async function withAuthorReplies(db: Database, items: WebmentionRecord[]) {
  const keys = new Set<string>();
  for (const item of items) {
    if (item.postId && item.sourceProvider) keys.add(threadKey(item.postId, item.sourceProvider));
  }
  if (!keys.size) return items;
  const rows = await db.query<{ key: string; value: string }>(
    "SELECT key, value FROM kv_store WHERE key IN (SELECT value FROM json_each(?))",
    [JSON.stringify([...keys])]
  );
  const contexts = new Map(rows.map(row => [row.key, JSON.parse(row.value) as ThreadContext]));
  const incoming = items.map(item => {
    const parent = contexts.get(threadKey(item.postId ?? "", item.sourceProvider ?? ""))?.parents[item.sourceUrl];
    return parent ? { ...item, parentSourceUrl: parent } : item;
  });
  return [...incoming, ...Array.from(contexts.values()).flatMap(context =>
    context.authors.map(item => ({
      ...item, id: `author:${item.postId}:${item.sourceUrl}`, isOwnReply: true
    })))];
}

async function syncMastodonContext(
  runtime: SumiRuntime,
  post: PostRecord,
  canonicalUrl: string,
  provider: "mastodon" | "pixelfed",
  instanceUrl: string,
  statusId: string,
  statusUrl: string | undefined,
  contextOnly: boolean
): Promise<{ synced: number; pruned: number }> {
  const base = instanceUrl.replace(/\/+$/, "");
  const endpoint = `${base}/api/v1/statuses/${encodeURIComponent(statusId)}/context`;
  const res = await safePublicFetch(runtime, endpoint, { headers: { accept: "application/json" } });
  if (!res.ok) return { synced: 0, pruned: 0 };

  const data = (await res.json().catch(() => null)) as { descendants?: MastodonStatusItem[] } | null;
  if (!data || !Array.isArray(data.descendants)) return { synced: 0, pruned: 0 };
  const descendants = data.descendants;
  const ownerHandle = extractMastodonAuthorHandle(statusUrl);
  let synced = 0;
  const context: ThreadContext = { authors: [], parents: {} };

  // Map Mastodon status IDs to their canonical URLs so nested replies preserve threading
  const idToUrl = new Map<string, string>();
  for (const item of descendants) {
    if (!item?.id) continue;
    idToUrl.set(String(item.id), item.url || `${base}/statuses/${item.id}`);
  }

  const seenSourceUrls = new Set<string>();

  for (const item of descendants) {
    if (!item?.id || !item.account) continue;
    const acct = (item.account.acct ?? item.account.username ?? "").toLowerCase();
    const localPart = acct.split("@")[0];
    const own = ownerHandle && localPart === ownerHandle && !acct.includes("@");

    const sourceUrl = item.url || `${base}/statuses/${item.id}`;
    const contentHtml = item.content ?? "";
    const contentText = htmlToPlainText(contentHtml).slice(0, 600);
    if (!contentText) continue;

    const parentId = item.in_reply_to_id ? String(item.in_reply_to_id) : "";
    const parentSourceUrl =
      parentId && parentId !== String(statusId) ? (idToUrl.get(parentId) ?? null) : null;

    const reply: Parameters<typeof upsertWebmention>[1] = {
      postId: post.id,
      targetUrl: canonicalUrl,
      sourceUrl,
      parentSourceUrl,
      sourceProvider: provider,
      kind: "reply",
      authorName: item.account.display_name || item.account.username || item.account.acct || null,
      authorUrl: item.account.url || sourceUrl,
      authorPhoto: item.account.avatar_static || item.account.avatar || null,
      contentText,
      contentHtml: contentHtml || null,
      publishedAt: item.created_at || new Date().toISOString(),
      status: "approved",
    };
    if (own) {
      context.authors.push(reply);
      continue;
    }
    if (contextOnly) continue;
    seenSourceUrls.add(sourceUrl);
    await upsertWebmention(runtime.db, reply);
    synced++;
  }

  await saveContext(runtime.db, post.id, provider, context);
  const pruned = contextOnly ? 0 : await pruneMissingSyncedReplies(runtime.db, canonicalUrl, provider, seenSourceUrls);
  return { synced, pruned };
}

async function syncBlueskyThread(
  runtime: SumiRuntime,
  post: PostRecord,
  canonicalUrl: string,
  postAtUri: string,
  context: ThreadContext,
  contextOnly: boolean
): Promise<{ ok: boolean; synced: number; sourceUrls: Set<string> }> {
  const endpoint = `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?depth=10&uri=${encodeURIComponent(postAtUri)}`;
  let res: Response;
  try {
    res = await runtime.fetch(endpoint, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  } catch {
    return { ok: false, synced: 0, sourceUrls: new Set() };
  }
  if (!res.ok) return { ok: false, synced: 0, sourceUrls: new Set() };

  const data = (await res.json().catch(() => null)) as { thread?: BskyThreadNode } | null;
  const thread = data?.thread;
  if (!thread) return { ok: false, synced: 0, sourceUrls: new Set() };

  const rootDid = thread.post?.author?.did ?? "";
  let synced = 0;
  const sourceUrls = new Set<string>();

  const walk = async (nodes: BskyThreadNode[], parentSourceUrl: string | null, threadParent = parentSourceUrl): Promise<void> => {
    for (const node of nodes) {
      const p = node?.post;
      let nextParent = parentSourceUrl;
      let nextThreadParent = threadParent;
      if (p?.uri && p.author) {
        const handle = p.author.handle ?? "";
        const webUrl = handle ? blueskyWebUrl(p.uri, handle) : p.uri;
        const text = (p.record?.text ?? "").trim();
        if (text) {
          const reply: Parameters<typeof upsertWebmention>[1] = {
            postId: post.id,
            targetUrl: canonicalUrl,
            sourceUrl: webUrl,
            parentSourceUrl,
            sourceProvider: "bluesky",
            kind: "reply",
            authorName: p.author.displayName || (handle ? `@${handle}` : null),
            authorUrl: handle ? `https://bsky.app/profile/${encodeURIComponent(handle).replace(/%3A/g, ":")}` : webUrl,
            authorPhoto: p.author.avatar || null,
            contentText: text.slice(0, 600),
            publishedAt: p.record?.createdAt || p.indexedAt || new Date().toISOString(),
            status: "approved",
          };
          nextThreadParent = webUrl;
          if (rootDid && p.author.did === rootDid) {
            context.authors.push({ ...reply, parentSourceUrl: threadParent });
          } else {
            if (threadParent && threadParent !== parentSourceUrl) context.parents[webUrl] = threadParent;
            sourceUrls.add(webUrl);
            if (!contextOnly) {
              await upsertWebmention(runtime.db, reply);
              synced++;
            }
            nextParent = webUrl;
          }
        }
      }
      if (Array.isArray(node?.replies) && node.replies.length > 0) {
        await walk(node.replies, nextParent, nextThreadParent);
      }
    }
  };

  if (Array.isArray(thread.replies)) {
    await walk(thread.replies, null);
  }
  return { ok: true, synced, sourceUrls };
}

interface FlickrCommentItem {
  id?: string;
  author?: string;
  authorname?: string;
  realname?: string;
  iconserver?: string | number;
  iconfarm?: string | number;
  datecreate?: string | number;
  permalink?: string;
  _content?: string;
}

const FLICKR_BASE58_ALPHABET = "123456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";

function decodeFlickrBase58(shortCode: string): string | null {
  if (!shortCode) return null;
  let value = 0n;
  for (const ch of shortCode) {
    const idx = FLICKR_BASE58_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    value = value * 58n + BigInt(idx);
  }
  return value > 0n ? value.toString(10) : null;
}

export function extractFlickrPhotoId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host === "flic.kr") {
      const m = /^\/p\/([1-9a-km-zA-HJ-NP-Z]+)(?:\/|$)/.exec(parsed.pathname);
      return m?.[1] ? decodeFlickrBase58(m[1]) : null;
    }
    if (host === "flickr.com" || host === "www.flickr.com" || host === "m.flickr.com") {
      const idParam = parsed.searchParams.get("id");
      if (idParam && /^\d+$/.test(idParam)) return idParam;
      const pathMatch = /\/photos\/[^/]+\/(\d+)(?:\/|$)/.exec(parsed.pathname);
      if (pathMatch?.[1]) return pathMatch[1];
      const hashMatch = /\/photos\/[^/]+\/(\d+)(?:\/|$)/.exec(parsed.hash);
      if (hashMatch?.[1]) return hashMatch[1];
    }
  } catch {
    return null;
  }
  return null;
}

export interface NormalizedFlickrComment {
  id: string;
  photoId: string;
  authorNsid: string;
  authorUsername: string;
  authorName: string;
  authorUrl: string;
  authorPhoto: string | null;
  text: string;
  html: string | null;
  permalink: string;
  publishedAt: string;
}

export async function fetchFlickrPhotoComments(
  runtime: SumiRuntime,
  consumerKey: string,
  photoId: string
): Promise<NormalizedFlickrComment[]> {
  const result = await fetchFlickrPhotoCommentsResult(runtime, consumerKey, photoId);
  return result.ok ? result.comments : [];
}

async function fetchFlickrPhotoCommentsResult(
  runtime: SumiRuntime,
  consumerKey: string,
  photoId: string
): Promise<{ ok: boolean; comments: NormalizedFlickrComment[] }> {
  const endpoint =
    `https://api.flickr.com/services/rest/?method=flickr.photos.comments.getList` +
    `&api_key=${encodeURIComponent(consumerKey)}` +
    `&photo_id=${encodeURIComponent(photoId)}` +
    `&format=json&nojsoncallback=1`;
  let res: Response;
  try {
    res = await runtime.fetch(endpoint, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  } catch {
    return { ok: false, comments: [] };
  }
  if (!res.ok) return { ok: false, comments: [] };

  const data = (await res.json().catch(() => null)) as {
    stat?: string;
    comments?: { comment?: FlickrCommentItem[] };
  } | null;
  if (!data || data.stat !== "ok") return { ok: false, comments: [] };
  const comments = Array.isArray(data.comments?.comment) ? data.comments.comment : [];

  const out: NormalizedFlickrComment[] = [];
  for (const item of comments) {
    if (!item?.id) continue;
    const authorNsid = (item.author ?? "").trim();
    const authorUsername = (item.authorname ?? "").trim();
    const authorName = (item.realname || authorUsername || authorNsid || "Flickr user").trim();
    const contentHtml = (item._content ?? "").trim();
    const contentText = htmlToPlainText(contentHtml).slice(0, 1200);
    if (!contentText) continue;

    const permalink =
      item.permalink?.trim() ||
      `https://www.flickr.com/photo.gne?id=${encodeURIComponent(photoId)}#comment-${encodeURIComponent(item.id)}`;
    const authorUrl = authorNsid
      ? `https://www.flickr.com/people/${encodeURIComponent(authorNsid)}/`
      : permalink;
    const iconServer = Number(item.iconserver ?? 0);
    const iconFarm = Number(item.iconfarm ?? 0);
    const authorPhoto =
      iconServer > 0 && iconFarm > 0 && authorNsid
        ? `https://farm${iconFarm}.staticflickr.com/${iconServer}/buddyicons/${encodeURIComponent(authorNsid)}.jpg`
        : null;
    const createdSec = Number(item.datecreate ?? 0);
    const publishedAt =
      Number.isFinite(createdSec) && createdSec > 0
        ? new Date(createdSec * 1000).toISOString()
        : new Date().toISOString();

    out.push({
      id: item.id,
      photoId,
      authorNsid,
      authorUsername,
      authorName,
      authorUrl,
      authorPhoto,
      text: contentText,
      html: contentHtml || null,
      permalink,
      publishedAt,
    });
  }
  return { ok: true, comments: out };
}

async function syncFlickrComments(
  runtime: SumiRuntime,
  post: PostRecord,
  canonicalUrl: string,
  consumerKey: string,
  photoId: string,
  ownerNsid: string,
  ownerUsername: string,
  contextOnly: boolean
): Promise<{ synced: number; pruned: number }> {
  const result = await fetchFlickrPhotoCommentsResult(runtime, consumerKey, photoId);
  if (!result.ok) return { synced: 0, pruned: 0 };
  let synced = 0;
  const context: ThreadContext = { authors: [], parents: {} };
  const seenSourceUrls = new Set<string>();

  for (const item of result.comments) {
    const own = ownerNsid && item.authorNsid
      ? item.authorNsid.toLowerCase() === ownerNsid.toLowerCase()
      : ownerUsername && item.authorUsername.toLowerCase() === ownerUsername.toLowerCase();

    const reply: Parameters<typeof upsertWebmention>[1] = {
      postId: post.id,
      targetUrl: canonicalUrl,
      sourceUrl: item.permalink,
      parentSourceUrl: null,
      sourceProvider: "flickr",
      kind: "reply",
      authorName: item.authorName,
      authorUrl: item.authorUrl,
      authorPhoto: item.authorPhoto,
      contentText: item.text.slice(0, 600),
      contentHtml: item.html,
      publishedAt: item.publishedAt,
      status: "approved",
    };
    if (own) {
      context.authors.push(reply);
      continue;
    }
    if (contextOnly) continue;
    seenSourceUrls.add(item.permalink);
    await upsertWebmention(runtime.db, reply);
    synced++;
  }

  await saveContext(runtime.db, post.id, "flickr", context);
  const pruned = contextOnly ? 0 : await pruneMissingSyncedReplies(runtime.db, canonicalUrl, "flickr", seenSourceUrls);
  return { synced, pruned };
}

export interface PublicFlickrCommentPayload {
  id: string;
  photoId: string;
  authorName: string;
  authorHandle: string | null;
  authorUrl: string;
  authorPhoto: string | null;
  isAuthor: boolean;
  text: string;
  html: string | null;
  permalink: string;
  publishedAt: string;
}

interface CachedFlickrCommentsRecord {
  photoId: string;
  fetchedAt: number;
  nextRefreshAt: number;
  comments: PublicFlickrCommentPayload[];
}

const FLICKR_CACHE_TTL_RECENT_MS = 15 * 60 * 1000; // 15 min for posts < 7 days old
const FLICKR_CACHE_TTL_MEDIUM_MS = 60 * 60 * 1000; // 1 hour for posts 7–30 days old
const FLICKR_CACHE_TTL_OLDER_MS = 6 * 60 * 60 * 1000; // 6 hours for posts > 30 days old
const FLICKR_CACHE_ERROR_COOLDOWN_MS = 5 * 60 * 1000; // 5 min cooldown after upstream failure

const inFlightFlickrCommentFetches = new WeakMap<
  Database,
  Map<string, Promise<CachedFlickrCommentsRecord>>
>();

function getDbInFlightMap(db: Database): Map<string, Promise<CachedFlickrCommentsRecord>> {
  let map = inFlightFlickrCommentFetches.get(db);
  if (!map) {
    map = new Map();
    inFlightFlickrCommentFetches.set(db, map);
  }
  return map;
}

function flickrCacheTtlMs(postPublishedIso: string | null | undefined, nowMs: number): number {
  const publishedMs = postPublishedIso ? Date.parse(postPublishedIso) : Number.NaN;
  if (!Number.isFinite(publishedMs)) return FLICKR_CACHE_TTL_RECENT_MS;
  const ageMs = Math.max(0, nowMs - publishedMs);
  if (ageMs < 7 * 24 * 60 * 60 * 1000) return FLICKR_CACHE_TTL_RECENT_MS;
  if (ageMs < 30 * 24 * 60 * 60 * 1000) return FLICKR_CACHE_TTL_MEDIUM_MS;
  return FLICKR_CACHE_TTL_OLDER_MS;
}

function mapPublicFlickrComment(
  item: NormalizedFlickrComment,
  ownerNsid: string,
  ownerUsername: string
): PublicFlickrCommentPayload {
  const isOwnerNsid = Boolean(
    ownerNsid && item.authorNsid && item.authorNsid.toLowerCase() === ownerNsid.toLowerCase()
  );
  const isOwnerUser = Boolean(
    ownerUsername && item.authorUsername && item.authorUsername.toLowerCase() === ownerUsername.toLowerCase()
  );
  return {
    id: item.id,
    photoId: item.photoId,
    authorName: item.authorName,
    authorHandle: item.authorUsername || null,
    authorUrl: item.authorUrl,
    authorPhoto: item.authorPhoto,
    isAuthor: isOwnerNsid || isOwnerUser,
    text: item.text,
    html: item.html,
    permalink: item.permalink,
    publishedAt: item.publishedAt,
  };
}

/**
 * Public, cached Flickr comments endpoint for a published post syndicated to Flickr.
 * Scoped strictly to posts on this site (never an open photoId proxy) and backed by
 * SQLite `kv_store` adaptive TTL + in-flight coalescing so traffic spikes never
 * hammer Flickr's API.
 */
export async function handlePublicFlickrComments(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const postId = c.req.param("postId")?.trim() ?? "";
  if (!postId) return c.json({ error: "not_found" }, 404);

  const post = await getPostById(runtime.db, postId);
  if (!post || post.kind !== "post" || post.status !== "published") {
    return c.json({ error: "not_found" }, 404);
  }

  const flickrEntry = post.syndication.flickr;
  if (!flickrEntry || flickrEntry.status !== "published") {
    return c.json({ error: "not_found" }, 404);
  }

  const photoId = extractFlickrPhotoId(flickrEntry.id || flickrEntry.url);
  if (!photoId) {
    return c.json({ error: "not_found" }, 404);
  }

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const resolved = await resolveProviderCredentials(runtime, site, "flickr");
  const consumerKey = (resolved.credentials.consumerKey ?? "").trim();
  if (!consumerKey) {
    return c.json(
      { photoId, comments: [], cached: false },
      200,
      { "cache-control": "public, max-age=300" }
    );
  }

  const cacheKey = `comments:flickr:${photoId}`;
  const nowMs = Date.now();
  const row = await runtime.db.first<{ value: string }>(
    "SELECT value FROM kv_store WHERE key = ?",
    [cacheKey]
  );

  let existing: CachedFlickrCommentsRecord | null = null;
  if (row?.value) {
    try {
      const parsed = JSON.parse(row.value) as CachedFlickrCommentsRecord;
      if (parsed && Array.isArray(parsed.comments) && typeof parsed.nextRefreshAt === "number") {
        existing = parsed;
      }
    } catch {
      existing = null;
    }
  }

  if (existing && nowMs < existing.nextRefreshAt) {
    return c.json(
      {
        photoId,
        comments: existing.comments,
        cached: true,
        fetchedAt: new Date(existing.fetchedAt).toISOString(),
      },
      200,
      {
        "cache-control": "public, max-age=300, stale-while-revalidate=900",
        "x-sumi-cache": "HIT",
      }
    );
  }

  const ownerNsid = (resolved.credentials.userNsid ?? "").trim();
  const ownerUsername = (resolved.accountLabel ?? "").trim().toLowerCase();
  const inFlightMap = getDbInFlightMap(runtime.db);
  const inFlightKey = photoId;

  let pending = inFlightMap.get(inFlightKey);
  if (!pending) {
    pending = (async (): Promise<CachedFlickrCommentsRecord> => {
      const ttlMs = flickrCacheTtlMs(post.publishedAt ?? post.updatedAt, nowMs);
      const result = await fetchFlickrPhotoCommentsResult(runtime, consumerKey, photoId);
      let record: CachedFlickrCommentsRecord;
      if (result.ok) {
        record = {
          photoId,
          fetchedAt: nowMs,
          nextRefreshAt: nowMs + ttlMs,
          comments: result.comments.map((item) => mapPublicFlickrComment(item, ownerNsid, ownerUsername)),
        };
      } else {
        // Keep stale comments if we have them and back off for 5 minutes
        record = {
          photoId,
          fetchedAt: existing?.fetchedAt ?? nowMs,
          nextRefreshAt: nowMs + FLICKR_CACHE_ERROR_COOLDOWN_MS,
          comments: existing?.comments ?? [],
        };
      }

      // Persist in kv_store (expire stale entries after 7 days of inactivity, stored as epoch ms)
      const expiresAt = nowMs + 7 * 24 * 60 * 60 * 1000;
      await runtime.db.execute(
        "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)",
        [cacheKey, JSON.stringify(record), expiresAt]
      );
      return record;
    })().finally(() => {
      inFlightMap.delete(inFlightKey);
    });
    inFlightMap.set(inFlightKey, pending);
  }

  const record = await pending;
  return c.json(
    {
      photoId,
      comments: record.comments,
      cached: false,
      fetchedAt: new Date(record.fetchedAt).toISOString(),
    },
    200,
    {
      "cache-control": "public, max-age=300, stale-while-revalidate=900",
      "x-sumi-cache": "MISS",
    }
  );
}

export async function handleListFlickrCommentsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const resolved = await resolveProviderCredentials(runtime, site, "flickr");
  const consumerKey = (resolved.credentials.consumerKey ?? "").trim();
  if (!consumerKey) {
    return c.json({ error: "not_configured", message: "Flickr is not connected." }, 400);
  }

  const rawPhoto = c.req.query("photoId") || c.req.query("url") || "";
  const photoId = extractFlickrPhotoId(rawPhoto);
  if (!photoId) {
    return c.json({ error: "invalid_request", message: "A valid Flickr photo URL or photoId is required." }, 400);
  }

  const comments = await fetchFlickrPhotoComments(runtime, consumerKey, photoId);
  return c.json({
    photoId,
    comments: comments.map((item) => ({
      id: item.id,
      photoId: item.photoId,
      authorName: item.authorName,
      authorHandle: item.authorUsername || null,
      authorUrl: item.authorUrl,
      authorPhoto: item.authorPhoto,
      text: item.text,
      html: item.html,
      permalink: item.permalink,
      publishedAt: item.publishedAt,
    })),
  });
}

/**
 * Fetches replies from Mastodon, Pixelfed, Bluesky (both outbound syndication
 * and embedded ATProto PDS posts) and Flickr for recent published posts and
 * stores them in the unified Replies table (`webmentions`).
 */
export async function syncSyndicatedReplies(
  runtime: SumiRuntime,
  options: { maxPosts?: number; maxAgeMs?: number } = {}
): Promise<{ checkedPosts: number; syncedReplies: number; prunedReplies: number }> {
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
  if (!site.url) return { checkedPosts: 0, syncedReplies: 0, prunedReplies: 0 };

  const flickrCreds = await resolveProviderCredentials(runtime, site, "flickr");
  const flickrApiKey = flickrCreds.credentials.consumerKey || "";
  const flickrOwnerNsid = flickrCreds.credentials.userNsid || "";
  const flickrOwnerName = (flickrCreds.accountLabel || "").trim().toLowerCase();

  const maxPosts = options.maxPosts ?? 30;
  const [{ items: regularPosts }, { items: outboundReplies }] = await Promise.all([
    listPosts(runtime.db, {
      kind: "post",
      status: "published",
      limit: maxPosts,
    }),
    listPosts(runtime.db, {
      kind: "reply",
      status: "published",
      limit: Math.min(maxPosts, 20),
    }),
  ]);
  const posts = [...regularPosts, ...outboundReplies];

  // Backfill older conversations gradually on app syncs. A historical
  // thread can be incomplete upstream, so never prune or re-import its inbox.
  const history = new Set<string>();
  if (options.maxAgeMs === undefined && options.maxPosts === undefined) {
    const older = await runtime.db.query<{ id: string }>(
      `SELECT p.id FROM posts p JOIN webmentions w ON w.post_id = p.id
       LEFT JOIN kv_store k ON k.key = 'reply-history:' || p.id
       WHERE p.kind = 'post' AND p.status = 'published'
         AND w.source_provider IN ('bluesky','mastodon','pixelfed','flickr')
         AND p.id NOT IN (SELECT value FROM json_each(?))
         AND (k.expires_at IS NULL OR k.expires_at <= ?)
       GROUP BY p.id ORDER BY MAX(w.updated_at) DESC, p.id LIMIT 2`,
      [JSON.stringify(regularPosts.map(post => post.id)), Date.now()]
    );
    for (const { id } of older) {
      const post = await getPostById(runtime.db, id);
      if (!post) continue;
      history.add(id);
      posts.push(post);
    }
  }

  // Also load any embedded PDS app.bsky.feed.post URIs mapped by post_id
  const pdsAccount = await runtime.db.first<{ did: string }>("SELECT did FROM pds_account WHERE id = 1");
  const pdsByPostId = new Map<string, string>();
  if (pdsAccount?.did) {
    const pdsRows = await runtime.db.query<{ post_id: string | null; rkey: string }>(
      "SELECT post_id, rkey FROM pds_records WHERE collection = 'app.bsky.feed.post' AND post_id IS NOT NULL"
    );
    for (const row of pdsRows) {
      if (row.post_id) {
        pdsByPostId.set(row.post_id, `at://${pdsAccount.did}/app.bsky.feed.post/${row.rkey}`);
      }
    }
  }

  let checkedPosts = 0;
  let syncedReplies = 0;
  let prunedReplies = 0;

  for (const post of posts) {
    if (options.maxAgeMs !== undefined) {
      const publishedMs = Date.parse(post.publishedAt ?? post.updatedAt);
      if (Number.isFinite(publishedMs) && Date.now() - publishedMs > options.maxAgeMs) {
        continue;
      }
    }
    const contextOnly = history.has(post.id);
    const canonicalUrl = canonicalPostUrl(site.url, post.urlPath);
    let checkedThisPost = false;

    for (const provider of ["mastodon", "pixelfed"] as const) {
      const entry = post.syndication[provider];
      if (!entry || entry.status !== "published" || !entry.id) continue;
      let instance =
        site.syndicationConfig.settings[`${provider}_instance`] ||
        runtime.config.secrets[`${provider.toUpperCase()}_INSTANCE_URL`] ||
        "";
      if (!instance && entry.url) {
        try {
          instance = new URL(entry.url).origin;
        } catch {
          instance = "";
        }
      }
      if (!instance) continue;
      checkedThisPost = true;
      try {
        const res = await syncMastodonContext(
          runtime,
          post,
          canonicalUrl,
          provider,
          instance,
          entry.id,
          entry.url,
          contextOnly
        );
        syncedReplies += res.synced;
        prunedReplies += res.pruned;
      } catch {
        // Non-fatal: continue syncing other posts
      }
    }

    const bskyUris = new Set<string>();
    const bskyEntry = post.syndication.bluesky;
    if (bskyEntry?.status === "published") {
      const fromEntry =
        extractBlueskyAtUri((bskyEntry as { uri?: string }).uri ?? bskyEntry.id) ??
        extractBlueskyAtUri(bskyEntry.url);
      if (fromEntry) bskyUris.add(fromEntry);
    }
    const pdsUri = pdsByPostId.get(post.id);
    if (pdsUri) {
      bskyUris.add(pdsUri);
    }

    if (bskyUris.size > 0) {
      let allBskyOk = true;
      const context: ThreadContext = { authors: [], parents: {} };
      const allBskySourceUrls = new Set<string>();
      for (const uri of bskyUris) {
        checkedThisPost = true;
        try {
          const res = await syncBlueskyThread(runtime, post, canonicalUrl, uri, context, contextOnly);
          if (!res.ok) {
            allBskyOk = false;
          } else {
            syncedReplies += res.synced;
            for (const u of res.sourceUrls) allBskySourceUrls.add(u);
          }
        } catch {
          allBskyOk = false;
        }
      }
      if (allBskyOk) {
        await saveContext(runtime.db, post.id, "bluesky", context);
        if (!contextOnly) prunedReplies += await pruneMissingSyncedReplies(
          runtime.db,
          canonicalUrl,
          "bluesky",
          allBskySourceUrls
        );
      }
    }

    const flickrEntry = post.syndication.flickr;
    if (flickrApiKey && flickrEntry?.status === "published" && flickrEntry.id) {
      checkedThisPost = true;
      try {
        const res = await syncFlickrComments(
          runtime,
          post,
          canonicalUrl,
          flickrApiKey,
          flickrEntry.id,
          flickrOwnerNsid,
          flickrOwnerName,
          contextOnly
        );
        syncedReplies += res.synced;
        prunedReplies += res.pruned;
      } catch {
        // Non-fatal
      }
    }

    if (contextOnly) {
      await runtime.db.execute(
        "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)",
        [`reply-history:${post.id}`, "1", Date.now() + 24 * 60 * 60 * 1000]
      );
    }
    if (checkedThisPost) checkedPosts++;
  }

  return { checkedPosts, syncedReplies, prunedReplies };
}

const SCHEDULED_REPLIES_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const SCHEDULED_REPLIES_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Periodically caches replies for recent posts (last 14 days, at most once every
 * 30 minutes) so replies remain available on the website and in backups even if
 * upstream social networks go down, while safely pruning deleted replies when
 * upstream returns a clean 200.
 */
export async function runScheduledRepliesSyncIfDue(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<{ ran: boolean; checkedPosts: number; syncedReplies: number; prunedReplies: number }> {
  const nowMs = Date.parse(nowIso) || Date.now();
  const row = await runtime.db.first<{ value: string }>(
    "SELECT value FROM kv_store WHERE key = 'replies:last_sync_at'"
  );
  const lastMs = row?.value ? Date.parse(row.value) : Number.NaN;
  if (Number.isFinite(lastMs) && nowMs - lastMs < SCHEDULED_REPLIES_SYNC_INTERVAL_MS) {
    return { ran: false, checkedPosts: 0, syncedReplies: 0, prunedReplies: 0 };
  }

  await runtime.db.execute(
    "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('replies:last_sync_at', ?, NULL)",
    [nowIso]
  );

  const summary = await syncSyndicatedReplies(runtime, {
    maxPosts: 15,
    maxAgeMs: SCHEDULED_REPLIES_MAX_AGE_MS,
  });
  return { ran: true, ...summary };
}

export async function handleSyncRepliesApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const summary = await syncSyndicatedReplies(runtime);
  return c.json(summary);
}

/**
 * Exposes `/syndication.json` (version 1 manifest matching Sumi v2 / Inkstead)
 * so external clients like Inkstead can also inspect syndicated post IDs directly.
 */
export async function handleSyndicationManifest(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const [site, postsRes, pdsAccount, pdsRows] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listPosts(runtime.db, { kind: "post", status: "published", limit: 30 }),
    runtime.db.first<{ did: string; handle: string }>("SELECT did, handle FROM pds_account WHERE id = 1"),
    runtime.db.query<{ post_id: string | null; rkey: string; cid: string }>(
      "SELECT post_id, rkey, cid FROM pds_records WHERE collection = 'app.bsky.feed.post' AND post_id IS NOT NULL"
    ),
  ]);

  const pdsByPost = new Map<string, { uri: string; cid: string; url: string }>();
  if (pdsAccount?.did) {
    for (const row of pdsRows) {
      if (!row.post_id) continue;
      const uri = `at://${pdsAccount.did}/app.bsky.feed.post/${row.rkey}`;
      pdsByPost.set(row.post_id, {
        uri,
        cid: row.cid,
        url: blueskyWebUrl(uri, pdsAccount.handle),
      });
    }
  }

  const manifestPosts = [];
  for (const post of postsRes.items) {
    const syndication: Record<string, { id?: string; uri?: string; cid?: string; url?: string }> = {};
    for (const provider of ["mastodon", "pixelfed", "bluesky", "flickr"] as const) {
      const entry = post.syndication[provider];
      if (!entry || entry.status !== "published") continue;
      syndication[provider] = {
        ...(provider === "bluesky" && entry.id?.startsWith("at://")
          ? { uri: entry.id }
          : entry.id
            ? { id: entry.id }
            : {}),
        ...(entry.url ? { url: entry.url } : {}),
      };
    }
    if (pdsByPost.has(post.id) && (site.features.atprotoPds || !syndication.bluesky)) {
      const pds = pdsByPost.get(post.id)!;
      syndication.bluesky = { uri: pds.uri, cid: pds.cid, url: pds.url };
    }
    if (Object.keys(syndication).length === 0) continue;

    manifestPosts.push({
      path: post.urlPath,
      url: canonicalPostUrl(site.url || origin, post.urlPath),
      ...(post.title ? { title: post.title } : {}),
      date: post.publishedAt ?? post.updatedAt,
      syndication,
    });
  }

  return c.json(
    {
      version: 1,
      generatedAt: new Date().toISOString(),
      posts: manifestPosts,
    },
    200,
    { "cache-control": "public, max-age=300" }
  );
}
