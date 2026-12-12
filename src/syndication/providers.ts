import type { SumiRuntime } from "../ports/index.js";
import type { PostRecord } from "../db/posts.js";
import type { SiteSettings } from "../db/site.js";
import { inferMimeType } from "../media/dimensions.js";
import { prepareSyndicationImage, resolveBufferCompatibleImageUrl } from "./media.js";
import {
  bufferChannelMatches,
  parseSyndicationTarget,
  resolveBufferService,
} from "./buffer-channels.js";
import {
  canonicalPostUrl,
  extractBlueskyFacets,
  formatSyndicationText,
  htmlToPlainText,
  truncateSyndicationText,
} from "./text.js";
import { resolveBskyReplyRefs } from "./reply-resolver.js";
import { resolveProviderCredentials, resolveValidBufferAccessToken } from "./credentials.js";
import { extractBlueskyAtUri, extractFlickrPhotoId } from "./replies-sync.js";
import { isSafePublicUrl, readResponseBytesWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import { readMediaBody } from "../media/body.js";
import { safeHttpUrl } from "../content/safe-html.js";
import { create as createTid } from "@atcute/tid";

const UPLOAD_TIMEOUT_MS = 120_000;

export interface SyndicationPublishResult {
  status: "published" | "skipped";
  id?: string;
  url?: string;
  reason?: string;
}


async function loadMediaAsset(
  runtime: SumiRuntime,
  siteUrl: string,
  assetUrl: string
): Promise<{ bytes: Uint8Array; contentType: string; filename: string; absoluteUrl: string }> {
  const absoluteUrl = assetUrl.startsWith("http")
    ? assetUrl
    : canonicalPostUrl(siteUrl, assetUrl);

  const parsed = new URL(absoluteUrl);
  const key = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  const filename = key.split("/").pop() || "media.bin";

  if (runtime.media && key.startsWith("media/")) {
    const stored = await runtime.media.get(key);
    if (stored) {
      return {
        bytes: await readMediaBody(stored.body),
        contentType: stored.contentType,
        filename,
        absoluteUrl,
      };
    }
  }

  const res = await safePublicFetch(runtime, absoluteUrl, {}, { timeoutMs: 15_000, maxRedirects: 3 });
  if (!res.ok) {
    throw new Error(`Could not fetch media ${absoluteUrl} (${res.status})`);
  }
  const bytes = await readResponseBytesWithLimit(res, 15 * 1024 * 1024);
  const contentType = res.headers.get("content-type") || inferMimeType(filename);
  return { bytes, contentType, filename, absoluteUrl };
}

/** Waits between polls of a remote processing job, backing off up to a few seconds. */
function pollDelay(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, 3000)));
}

/** Mastodon refuses images mixed with video: send one video, or up to four photos. */
function pickMastodonMedia(post: PostRecord): Array<{ url: string; alt?: string }> {
  const firstVideo = post.videos[0];
  if (firstVideo) return [{ url: firstVideo.url, alt: firstVideo.alt }];
  return post.photos.slice(0, 4).map((p) => ({ url: p.url, alt: p.alt }));
}

const MASTODON_ALT_TEXT_LIMIT = 1500;
const MASTODON_MEDIA_READY_POLLS = 12;

async function uploadMastodonMedia(
  runtime: SumiRuntime,
  base: string,
  accessToken: string,
  kind: "mastodon" | "pixelfed",
  asset: { bytes: Uint8Array; contentType: string; filename: string },
  alt: string | undefined
): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([asset.bytes.slice().buffer], { type: asset.contentType }), asset.filename);
  if (alt) form.append("description", truncateSyndicationText(alt, MASTODON_ALT_TEXT_LIMIT));

  const upRes = await safePublicFetch(
    runtime,
    `${base}/api/v2/media`,
    { method: "POST", headers: { authorization: `Bearer ${accessToken}` }, body: form },
    { timeoutMs: UPLOAD_TIMEOUT_MS }
  );
  if (!upRes.ok) {
    throw new Error(`${kind} media upload failed (${upRes.status}): ${await upRes.text()}`);
  }
  const uploaded = (await upRes.json()) as { id?: string; url?: string | null };
  if (!uploaded.id) throw new Error(`${kind} media upload returned no media ID.`);

  // 202 (or a null url) means the server is still processing; statuses can't attach it until it's done
  if (upRes.status !== 202 && uploaded.url !== null) return uploaded.id;
  for (let attempt = 0; attempt < MASTODON_MEDIA_READY_POLLS; attempt += 1) {
    await pollDelay(attempt);
    const check = await safePublicFetch(runtime, `${base}/api/v1/media/${encodeURIComponent(uploaded.id)}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (check.status === 200) {
      const ready = (await check.json()) as { url?: string | null };
      if (ready.url !== null) return uploaded.id;
    } else if (check.status !== 206) {
      throw new Error(`${kind} media processing check failed (${check.status}).`);
    }
  }
  throw new Error(`${kind} is still processing the media. It will be retried.`);
}

/**
 * Finds the status a reply answers on the user's own server. When the target
 * isn't a post that server can see, the reply is skipped rather than posted
 * out of context.
 */
async function resolveMastodonReplyId(
  runtime: SumiRuntime,
  base: string,
  accessToken: string,
  kind: "mastodon" | "pixelfed",
  post: PostRecord
): Promise<{ id: string } | { skipReason: string }> {
  const unreachable = { skipReason: `The post being replied to isn't reachable from ${kind}.` };
  if (post.replyTarget?.id) return { id: post.replyTarget.id };
  if (!post.inReplyTo) return unreachable;
  const searchRes = await safePublicFetch(
    runtime,
    `${base}/api/v2/search?q=${encodeURIComponent(post.inReplyTo)}&resolve=true&type=statuses&limit=1`,
    { headers: { authorization: `Bearer ${accessToken}` } }
  );
  if (searchRes.status === 401 || searchRes.status === 403) {
    // Connections made before replies needed read:search can't look posts up
    return { skipReason: `Reconnect ${kind} in Social & Federation so replies can find the post they answer.` };
  }
  if (!searchRes.ok) {
    throw new Error(`${kind} could not look up the post being replied to (${searchRes.status}).`);
  }
  const searchJson = (await searchRes.json()) as { statuses?: Array<{ id?: string }> };
  const id = searchJson.statuses?.[0]?.id;
  return id ? { id } : unreachable;
}

async function publishMastodonLike(
  runtime: SumiRuntime,
  site: SiteSettings,
  post: PostRecord,
  instanceUrl: string,
  accessToken: string,
  kind: "mastodon" | "pixelfed"
): Promise<SyndicationPublishResult> {
  const base = instanceUrl.replace(/\/+$/, "");
  if (!isSafePublicUrl(base)) {
    throw new Error(`Invalid ${kind} instance URL.`);
  }
  const mediaList = pickMastodonMedia(post);
  if (kind === "pixelfed" && mediaList.length === 0) {
    return { status: "skipped", reason: "Pixelfed requires at least one image or video." };
  }

  let inReplyToId: string | undefined;
  if (post.kind === "reply") {
    const target = await resolveMastodonReplyId(runtime, base, accessToken, kind, post);
    if ("skipReason" in target) return { status: "skipped", reason: target.skipReason };
    inReplyToId = target.id;
  }

  const canonicalUrl = canonicalPostUrl(site.url, post.urlPath);
  const statusText = formatSyndicationText(post, canonicalUrl, { maxLength: 500 });

  const mediaIds: string[] = [];
  for (const item of mediaList) {
    const loaded = await loadMediaAsset(runtime, site.url, item.url);
    const asset = await prepareSyndicationImage(runtime, loaded, kind);
    mediaIds.push(await uploadMastodonMedia(runtime, base, accessToken, kind, asset, item.alt));
  }

  const res = await safePublicFetch(runtime, `${base}/api/v1/statuses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      // A retry after a lost response returns the original status instead of posting twice
      "idempotency-key": `sumi-${post.id}-${kind}`,
    },
    body: JSON.stringify({
      status: statusText,
      media_ids: mediaIds.length > 0 ? mediaIds : undefined,
      in_reply_to_id: inReplyToId,
      visibility: "public",
    }),
  }, { timeoutMs: UPLOAD_TIMEOUT_MS });
  if (!res.ok) {
    throw new Error(`${kind} post failed (${res.status}): ${await res.text()}`);
  }
  const created = (await res.json()) as { id?: string; url?: string };
  return { status: "published", id: created.id, url: created.url };
}

interface BlueskySession {
  did: string;
  handle: string;
  accessJwt: string;
  /** The account's own PDS, which video uploads must be authorised for (not the bsky.social entryway). */
  pdsUrl: string;
}

async function createBlueskySession(
  runtime: SumiRuntime,
  service: string,
  identifier: string,
  password: string
): Promise<BlueskySession> {
  const sessRes = await safePublicFetch(runtime, `${service}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifier, password }),
  });
  if (!sessRes.ok) {
    throw new Error(`Bluesky login failed (${sessRes.status}): ${await sessRes.text()}`);
  }
  const session = (await sessRes.json()) as {
    did: string;
    handle: string;
    accessJwt: string;
    didDoc?: { service?: Array<{ id?: string; type?: string; serviceEndpoint?: unknown }> };
  };
  const pdsEntry = session.didDoc?.service?.find(
    (entry) => entry.id?.endsWith("#atproto_pds") || entry.type === "AtprotoPersonalDataServer"
  );
  const pdsUrl =
    typeof pdsEntry?.serviceEndpoint === "string" && isSafePublicUrl(pdsEntry.serviceEndpoint)
      ? pdsEntry.serviceEndpoint.replace(/\/+$/, "")
      : service;
  return { did: session.did, handle: session.handle, accessJwt: session.accessJwt, pdsUrl };
}

/**
 * A record key fixed by the post, so a retry after a lost response rewrites
 * the same Bluesky post instead of creating a second one.
 */
export function blueskyRecordKeyForPost(post: Pick<PostRecord, "id" | "publishedAt">): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < post.id.length; i += 1) {
    hash = Math.imul(hash ^ post.id.charCodeAt(i), 0x01000193) >>> 0;
  }
  const publishedMs = post.publishedAt ? Date.parse(post.publishedAt) : NaN;
  const baseMs = Number.isFinite(publishedMs) ? publishedMs : 0;
  return createTid(baseMs * 1000 + (hash % 1000), hash % 1024);
}

const BLUESKY_VIDEO_POLLS = 40;

async function uploadBlueskyVideo(
  runtime: SumiRuntime,
  session: BlueskySession,
  asset: { bytes: Uint8Array; contentType: string; filename: string }
): Promise<unknown> {
  const pdsHost = new URL(session.pdsUrl).hostname;
  const exp = Math.floor(Date.now() / 1000) + 30 * 60;
  const authRes = await safePublicFetch(
    runtime,
    `${session.pdsUrl}/xrpc/com.atproto.server.getServiceAuth?aud=${encodeURIComponent(`did:web:${pdsHost}`)}&lxm=com.atproto.repo.uploadBlob&exp=${exp}`,
    { headers: { authorization: `Bearer ${session.accessJwt}` } }
  );
  if (!authRes.ok) {
    throw new Error(`Bluesky service auth failed (${authRes.status}): ${await authRes.text()}`);
  }
  const { token: serviceJwt } = (await authRes.json()) as { token: string };

  const uploadUrl = `https://video.bsky.app/xrpc/app.bsky.video.uploadVideo?did=${encodeURIComponent(session.did)}&name=${encodeURIComponent(asset.filename)}`;
  const upRes = await runtime.fetch(uploadUrl, {
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    method: "POST",
    headers: { authorization: `Bearer ${serviceJwt}`, "content-type": asset.contentType },
    body: asset.bytes.slice().buffer,
  });
  type JobStatus = { jobId?: string; blob?: unknown; state?: string; error?: string; message?: string };
  const uploaded = (await upRes.json().catch(() => ({}))) as JobStatus;
  // 409 means this exact video was uploaded before (an earlier attempt); its job carries on
  if (!upRes.ok && !(upRes.status === 409 && uploaded.jobId)) {
    throw new Error(`Bluesky video upload failed (${upRes.status}): ${uploaded.message ?? uploaded.error ?? ""}`.trim());
  }

  let job = uploaded;
  for (let attempt = 0; attempt < BLUESKY_VIDEO_POLLS && !job.blob; attempt += 1) {
    if (job.state === "JOB_STATE_FAILED") break;
    if (!job.jobId) break;
    await pollDelay(attempt);
    const pollRes = await runtime.fetch(
      `https://video.bsky.app/xrpc/app.bsky.video.getJobStatus?jobId=${encodeURIComponent(job.jobId)}`,
      { headers: { authorization: `Bearer ${serviceJwt}` }, signal: AbortSignal.timeout(15_000) }
    );
    if (pollRes.ok) {
      const pollJson = (await pollRes.json()) as { jobStatus?: JobStatus };
      if (pollJson.jobStatus) job = { ...pollJson.jobStatus, jobId: pollJson.jobStatus.jobId ?? job.jobId };
    }
  }
  if (job.state === "JOB_STATE_FAILED") {
    throw new Error(`Bluesky could not process the video: ${job.error ?? job.message ?? "unknown error"}.`);
  }
  if (!job.blob) {
    throw new Error("Bluesky is still processing the video. It will be retried.");
  }
  return job.blob;
}

async function publishBluesky(
  runtime: SumiRuntime,
  site: SiteSettings,
  post: PostRecord
): Promise<SyndicationPublishResult> {
  const resolved = await resolveProviderCredentials(runtime, site, "bluesky");
  const service = (resolved.credentials.serviceUrl || "https://bsky.social").replace(/\/+$/, "");
  if (!isSafePublicUrl(service)) {
    throw new Error("Invalid Bluesky service URL.");
  }
  const identifier = resolved.credentials.identifier;
  const password = resolved.credentials.appPassword;
  if (!identifier || !password) {
    throw new Error("Bluesky is not connected. Add your handle and app password in Social & Federation.");
  }

  const session = await createBlueskySession(runtime, service, identifier, password);

  let replyRef: { root: { uri: string; cid: string }; parent: { uri: string; cid: string } } | undefined;
  if (post.kind === "reply") {
    const resolvedRef = post.inReplyTo
      ? await resolveBskyReplyRefs(runtime, post.inReplyTo, post.replyTarget, {
          serviceUrl: service,
          accessJwt: session.accessJwt,
        })
      : null;
    if (!resolvedRef) {
      return { status: "skipped", reason: "The post being replied to isn't on Bluesky." };
    }
    replyRef = resolvedRef;
  }

  const canonicalUrl = canonicalPostUrl(site.url, post.urlPath);
  const text = formatSyndicationText(post, canonicalUrl, { maxLength: 300 });
  const facets = extractBlueskyFacets(text);

  let embed: Record<string, unknown> | undefined;

  if (!post.title && post.videos.length > 0) {
    const video = post.videos[0]!;
    const asset = await loadMediaAsset(runtime, site.url, video.url);
    const blob = await uploadBlueskyVideo(runtime, session, asset);
    embed = {
      $type: "app.bsky.embed.video",
      video: blob,
      ...(video.alt ? { alt: video.alt } : {}),
    };
  } else if (!post.title && post.photos.length > 0) {
    const images: Array<{
      image: unknown;
      alt: string;
      aspectRatio?: { width: number; height: number };
    }> = [];
    for (const photo of post.photos.slice(0, 4)) {
      const loaded = await loadMediaAsset(runtime, site.url, photo.url);
      const asset = await prepareSyndicationImage(runtime, loaded, "bluesky");
      const upRes = await safePublicFetch(runtime, `${service}/xrpc/com.atproto.repo.uploadBlob`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.accessJwt}`,
          "content-type": asset.contentType,
        },
        body: asset.bytes.slice().buffer,
      }, { timeoutMs: UPLOAD_TIMEOUT_MS });
      if (!upRes.ok) {
        throw new Error(`Bluesky image upload failed (${upRes.status})`);
      }
      const { blob } = (await upRes.json()) as { blob: unknown };
      images.push({
        image: blob,
        alt: photo.alt ?? "",
        ...(asset.width && asset.height ? { aspectRatio: { width: asset.width, height: asset.height } } : {}),
      });
    }
    embed = { $type: "app.bsky.embed.images", images };
  }

  const record: Record<string, unknown> = {
    $type: "app.bsky.feed.post",
    text,
    // When it was shared, as with Mastodon: Bluesky sorts timelines by the earlier of this and when it
    // saw the post, so an older post shared now would otherwise land out of sight
    createdAt: new Date().toISOString(),
    ...(facets.length > 0 ? { facets } : {}),
    ...(embed ? { embed } : {}),
    ...(replyRef ? { reply: replyRef } : {}),
  };

  const putRes = await safePublicFetch(runtime, `${service}/xrpc/com.atproto.repo.putRecord`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.accessJwt}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repo: session.did,
      collection: "app.bsky.feed.post",
      rkey: blueskyRecordKeyForPost(post),
      record,
    }),
  });
  if (!putRes.ok) {
    throw new Error(`Bluesky post failed (${putRes.status}): ${await putRes.text()}`);
  }
  const created = (await putRes.json()) as { uri: string; cid: string };
  const rkey = created.uri.split("/").pop() ?? "";
  return {
    status: "published",
    id: created.uri,
    url: `https://bsky.app/profile/${session.handle}/post/${rkey}`,
  };
}

function percentEncode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function signOAuth1(
  method: string,
  url: string,
  params: Record<string, string>,
  consumerSecret: string,
  tokenSecret: string
): Promise<string> {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k]!)}`)
    .join("&");
  const baseString = `${method.toUpperCase()}&${percentEncode(url)}&${percentEncode(sorted)}`;
  const signingKey = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(baseString));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function publishFlickr(
  runtime: SumiRuntime,
  site: SiteSettings,
  post: PostRecord
): Promise<SyndicationPublishResult> {
  const resolved = await resolveProviderCredentials(runtime, site, "flickr");
  const consumerKey = resolved.credentials.consumerKey;
  const consumerSecret = resolved.credentials.consumerSecret;
  const accessToken = resolved.credentials.accessToken;
  const tokenSecret = resolved.credentials.tokenSecret;
  if (!consumerKey || !consumerSecret || !accessToken || !tokenSecret) {
    throw new Error("Flickr is not connected. Add your Flickr OAuth credentials in Social & Federation.");
  }

  // Outbound reply to a Flickr photo or comment permalink via flickr.photos.comments.addComment
  if (post.kind === "reply" && post.inReplyTo) {
    const photoId = post.replyTarget?.id?.trim() || extractFlickrPhotoId(post.inReplyTo);
    if (!photoId) {
      return { status: "skipped", reason: "Could not determine Flickr photo ID from reply URL." };
    }
    const commentText = htmlToPlainText(post.html).trim() || post.markdown.trim();
    if (!commentText) {
      return { status: "skipped", reason: "Reply text is empty." };
    }

    const restUrl = "https://api.flickr.com/services/rest/";
    const restParams: Record<string, string> = {
      method: "flickr.photos.comments.addComment",
      api_key: consumerKey,
      photo_id: photoId,
      comment_text: commentText,
      format: "json",
      nojsoncallback: "1",
    };
    const oauthParams: Record<string, string> = {
      oauth_consumer_key: consumerKey,
      oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
      oauth_signature_method: "HMAC-SHA1",
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_token: accessToken,
      oauth_version: "1.0",
    };
    const signature = await signOAuth1(
      "POST",
      restUrl,
      { ...oauthParams, ...restParams },
      consumerSecret,
      tokenSecret
    );
    const authHeader =
      "OAuth " +
      Object.entries({ ...oauthParams, oauth_signature: signature })
        .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
        .join(", ");

    const res = await runtime.fetch(restUrl, {
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      method: "POST",
      headers: {
        authorization: authHeader,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams(restParams).toString(),
    });
    const data = (await res.json().catch(() => null)) as {
      stat?: string;
      message?: string;
      comment?: { id?: string; permalink?: string };
    } | null;
    if (!res.ok || data?.stat !== "ok") {
      throw new Error(`Flickr comment failed (${res.status}): ${data?.message ?? "Unknown error"}`);
    }
    const commentId = data.comment?.id;
    return {
      status: "published",
      id: commentId,
      url: data.comment?.permalink || `https://www.flickr.com/photo.gne?id=${photoId}`,
    };
  }

  const photo = post.photos[0];
  if (!photo) {
    return { status: "skipped", reason: "Flickr requires at least one photo." };
  }

  const loaded = await loadMediaAsset(runtime, site.url, photo.url);
  const asset = await prepareSyndicationImage(runtime, loaded, "flickr");
  const uploadUrl = "https://up.flickr.com/services/upload/";
  // Flickr substitutes the filename if title is omitted, so always send explicit title="" for untitled notes.
  const title = post.title?.trim() ?? "";
  // The description is the post's own text, with no link back (as in Sumi v2)
  const description = htmlToPlainText(post.html);

  const oauthParams: Record<string, string> = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: accessToken,
    oauth_version: "1.0",
    title,
    description,
    is_public: "1",
  };
  const signature = await signOAuth1("POST", uploadUrl, oauthParams, consumerSecret, tokenSecret);

  const authHeader =
    "OAuth " +
    Object.entries({ ...oauthParams, oauth_signature: signature })
      .filter(([k]) => k.startsWith("oauth_"))
      .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
      .join(", ");

  const form = new FormData();
  form.append("title", title);
  form.append("description", description);
  form.append("is_public", "1");
  form.append("photo", new Blob([asset.bytes.slice().buffer], { type: asset.contentType }), asset.filename);

  const res = await runtime.fetch(uploadUrl, {
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    method: "POST",
    headers: { authorization: authHeader },
    body: form,
  });
  const xml = await res.text();
  if (!res.ok || !xml.includes('stat="ok"')) {
    throw new Error(`Flickr upload failed (${res.status}): ${xml.slice(0, 200)}`);
  }
  const idMatch = /<photoid>(\d+)<\/photoid>/.exec(xml);
  const photoId = idMatch?.[1];
  return {
    status: "published",
    id: photoId,
    url: photoId ? `https://www.flickr.com/photo.gne?id=${photoId}` : undefined,
  };
}

type BufferGraphql = (query: string, variables?: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** One Buffer GraphQL connection: refreshes the access token once on a 401, and throws on GraphQL errors. */
async function createBufferClient(runtime: SumiRuntime, site: SiteSettings): Promise<BufferGraphql> {
  let bufferAuth = await resolveValidBufferAccessToken(runtime, site);
  const graphql = async (query: string, variables?: Record<string, unknown>, retried = false): Promise<Record<string, unknown>> => {
    const res = await runtime.fetch("https://api.buffer.com", {
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      method: "POST",
      headers: {
        authorization: `Bearer ${bufferAuth.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401 && bufferAuth.canRefresh && !retried) {
      bufferAuth = await resolveValidBufferAccessToken(runtime, site, { forceRefresh: true });
      return graphql(query, variables, true);
    }
    if (!res.ok) {
      throw new Error(`Buffer GraphQL error (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { data?: Record<string, unknown>; errors?: { message: string }[] };
    if (json.errors && json.errors.length > 0) {
      throw new Error(`Buffer API error: ${json.errors.map((e) => e.message).join("; ")}`);
    }
    return json.data ?? {};
  };
  return (query, variables) => graphql(query, variables);
}

export interface BufferPostOutcome {
  status: string;
  url?: string;
  error?: string;
}

/**
 * Where a Buffer post stands. Buffer answers "share now" before the network has the post, so its
 * link (the X post, say) is only known once Buffer has sent it.
 */
export async function fetchBufferPostOutcome(
  runtime: SumiRuntime,
  site: SiteSettings,
  bufferPostId: string
): Promise<BufferPostOutcome> {
  const graphql = await createBufferClient(runtime, site);
  const data = await graphql(
    `query Post($input: PostInput!) { post(input: $input) { status externalLink error { message } } }`,
    { input: { id: bufferPostId } }
  );
  const post = data.post as { status?: string; externalLink?: string | null; error?: { message?: string } | null } | undefined;
  return {
    status: post?.status ?? "",
    url: safeHttpUrl(post?.externalLink) ?? undefined,
    error: post?.error?.message ?? undefined,
  };
}

async function publishBuffer(
  runtime: SumiRuntime,
  site: SiteSettings,
  post: PostRecord,
  service: string,
  account?: string
): Promise<SyndicationPublishResult> {
  const info = resolveBufferService(service);
  if (info.excluded) {
    return { status: "skipped", reason: `Buffer channel '${service}' is excluded.` };
  }

  const hasVideos = post.videos.length > 0;
  const hasPhotos = post.photos.length > 0;
  if (info.requiresVideo && !hasVideos) {
    return { status: "skipped", reason: `${info.canonical} requires a video.` };
  }
  if (info.requiresMedia && !hasVideos && !hasPhotos) {
    return { status: "skipped", reason: `${info.canonical} requires an image or video.` };
  }

  const graphql = await createBufferClient(runtime, site);

  // Resolve channel dynamically at publish time from BUFFER_API_KEY
  const channelsData = await graphql(
    `query Channels { account { organizations { channels { id service name displayName } } } }`
  );
  const orgs =
    ((channelsData.account as { organizations?: Array<{ channels?: Array<{ id: string; service: string; name?: string; displayName?: string }> }> })
      ?.organizations) ?? [];
  const allChannels = orgs.flatMap((o) => o.channels ?? []);
  const matched = allChannels.filter((ch) => bufferChannelMatches(ch, service, account));
  if (matched.length === 0) {
    throw new Error(
      `No Buffer channel matched buffer:${service}${account ? `@${account}` : ""}.`
    );
  }
  if (matched.length > 1 && !account) {
    throw new Error(
      `Multiple Buffer channels matched buffer:${service}. Specify buffer:${service}@<account>.`
    );
  }
  const channel = matched[0]!;

  if (info.longForm && !post.title?.trim()) {
    return { status: "skipped", reason: `${info.canonical} skips untitled notes.` };
  }

  const canonicalUrl = canonicalPostUrl(site.url, post.urlPath);
  const text = formatSyndicationText(post, canonicalUrl, { maxLength: info.characterLimit });

  const assets: Record<string, unknown> = {};
  if (hasVideos) {
    assets.videos = post.videos.slice(0, 1).map((v) => ({
      url: canonicalPostUrl(site.url, v.url),
      ...(v.poster || post.poster
        ? { thumbnail: canonicalPostUrl(site.url, v.poster || post.poster!) }
        : {}),
    }));
  } else if (hasPhotos) {
    const bufferImages: Array<{ url: string; metadata?: { altText: string } }> = [];
    for (const p of post.photos.slice(0, 4)) {
      let imageUrl = canonicalPostUrl(site.url, p.url);
      try {
        const loaded = await loadMediaAsset(runtime, site.url, p.url);
        imageUrl = await resolveBufferCompatibleImageUrl(runtime, site.url, loaded);
      } catch {
        // Fall back to canonical URL if local load is unavailable
      }
      bufferImages.push({
        url: imageUrl,
        ...(p.alt ? { metadata: { altText: p.alt } } : {}),
      });
    }
    assets.images = bufferImages;
  }

  const metadata: Record<string, unknown> = {};
  if (info.canonical === "youtube" && hasVideos) {
    metadata.youtube = { type: "short" };
  } else if (info.canonical === "tiktok" && hasVideos) {
    metadata.tiktok = { type: "post" };
  } else if (info.canonical === "instagram" && hasVideos) {
    metadata.instagram = { type: "reel", shouldShareToFeed: true };
  }

  const createData = await graphql(
    `mutation CreatePost($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess { post { id externalLink } }
        ... on MutationError { message }
      }
    }`,
    {
      input: {
        channelId: channel.id,
        text,
        schedulingType: "automaticPublishing",
        mode: "shareNow",
        ...(Object.keys(assets).length > 0 ? { assets } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      },
    }
  );

  const outcome = createData.createPost as
    | { post?: { id?: string; externalLink?: string }; message?: string }
    | undefined;
  if (outcome?.message) {
    throw new Error(`Buffer rejected post: ${outcome.message}`);
  }
  return {
    status: "published",
    id: outcome?.post?.id,
    url: safeHttpUrl(outcome?.post?.externalLink) ?? undefined,
  };
}

export async function syndicateToTarget(
  runtime: SumiRuntime,
  site: SiteSettings,
  post: PostRecord,
  rawTarget: string
): Promise<SyndicationPublishResult> {
  const parsed = parseSyndicationTarget(rawTarget);

  if (parsed.provider === "mastodon") {
    const resolved = await resolveProviderCredentials(runtime, site, "mastodon");
    const instance = resolved.credentials.instanceUrl;
    const token = resolved.credentials.accessToken;
    if (!instance || !token) {
      throw new Error("Mastodon is not connected. Add your instance URL and access token in Social & Federation.");
    }
    return publishMastodonLike(runtime, site, post, instance, token, "mastodon");
  }

  if (parsed.provider === "pixelfed") {
    const resolved = await resolveProviderCredentials(runtime, site, "pixelfed");
    const instance = resolved.credentials.instanceUrl;
    const token = resolved.credentials.accessToken;
    if (!instance || !token) {
      throw new Error("Pixelfed is not connected. Add your instance URL and access token in Social & Federation.");
    }
    return publishMastodonLike(runtime, site, post, instance, token, "pixelfed");
  }

  if (parsed.provider === "bluesky") {
    return publishBluesky(runtime, site, post);
  }

  if (parsed.provider === "flickr") {
    return publishFlickr(runtime, site, post);
  }

  if (parsed.provider === "buffer") {
    if (!parsed.service) {
      throw new Error(`Buffer target '${rawTarget}' must specify a service (e.g. buffer:x).`);
    }
    return publishBuffer(runtime, site, post, parsed.service, parsed.account);
  }

  throw new Error(`Unknown syndication target: ${rawTarget}`);
}

export interface SyndicationDeleteEntry {
  target: string;
  id?: string;
  url?: string;
  postKind: string;
}

async function deleteMastodonLike(
  runtime: SumiRuntime,
  site: SiteSettings,
  entry: SyndicationDeleteEntry,
  kind: "mastodon" | "pixelfed"
): Promise<boolean> {
  const resolved = await resolveProviderCredentials(runtime, site, kind);
  const instance = resolved.credentials.instanceUrl?.trim();
  const token = resolved.credentials.accessToken?.trim();
  if (!instance || !token) return false;

  const urlIdMatch = /\/(\d+)(?:\/?$)/.exec(entry.url ?? "");
  const statusId = entry.id?.trim() || urlIdMatch?.[1] || "";
  if (!statusId) return false;

  const base = instance.replace(/\/+$/, "");
  const res = await safePublicFetch(runtime, `${base}/api/v1/statuses/${encodeURIComponent(statusId)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.ok || res.status === 404 || res.status === 410) return true;
  throw new Error(`${kind} delete failed (${res.status}): ${await res.text()}`);
}

async function deleteBluesky(
  runtime: SumiRuntime,
  site: SiteSettings,
  entry: SyndicationDeleteEntry
): Promise<boolean> {
  const resolved = await resolveProviderCredentials(runtime, site, "bluesky");
  const service = (resolved.credentials.serviceUrl || "https://bsky.social").replace(/\/+$/, "");
  if (!isSafePublicUrl(service)) {
    throw new Error("Invalid Bluesky service URL.");
  }
  const identifier = resolved.credentials.identifier?.trim();
  const password = resolved.credentials.appPassword?.trim();
  if (!identifier || !password) return false;

  const atUri = extractBlueskyAtUri(entry.id) ?? extractBlueskyAtUri(entry.url);
  if (!atUri) return false;
  const parts = atUri.slice("at://".length).split("/");
  const collection = parts[1] || "app.bsky.feed.post";
  const rkey = parts[2] || "";
  if (!rkey) return false;

  const session = await createBlueskySession(runtime, service, identifier, password);

  const delRes = await safePublicFetch(runtime, `${service}/xrpc/com.atproto.repo.deleteRecord`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.accessJwt}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repo: session.did,
      collection,
      rkey,
    }),
  });
  if (delRes.ok || delRes.status === 404) return true;
  throw new Error(`Bluesky deleteRecord failed (${delRes.status}): ${await delRes.text()}`);
}

async function deleteFlickr(
  runtime: SumiRuntime,
  site: SiteSettings,
  entry: SyndicationDeleteEntry
): Promise<boolean> {
  const resolved = await resolveProviderCredentials(runtime, site, "flickr");
  const consumerKey = resolved.credentials.consumerKey?.trim();
  const consumerSecret = resolved.credentials.consumerSecret?.trim();
  const accessToken = resolved.credentials.accessToken?.trim();
  const tokenSecret = resolved.credentials.tokenSecret?.trim();
  if (!consumerKey || !consumerSecret || !accessToken || !tokenSecret) return false;

  const restUrl = "https://api.flickr.com/services/rest/";
  let restParams: Record<string, string>;
  let photoIdToClearCache: string | null = null;

  if (entry.postKind === "reply" && entry.id?.trim()) {
    restParams = {
      method: "flickr.photos.comments.deleteComment",
      api_key: consumerKey,
      comment_id: entry.id.trim(),
      format: "json",
      nojsoncallback: "1",
    };
  } else {
    const photoId = extractFlickrPhotoId(entry.id || entry.url);
    if (!photoId) return false;
    photoIdToClearCache = photoId;
    restParams = {
      method: "flickr.photos.delete",
      api_key: consumerKey,
      photo_id: photoId,
      format: "json",
      nojsoncallback: "1",
    };
  }

  const oauthParams: Record<string, string> = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: accessToken,
    oauth_version: "1.0",
  };
  const signature = await signOAuth1(
    "POST",
    restUrl,
    { ...oauthParams, ...restParams },
    consumerSecret,
    tokenSecret
  );
  const authHeader =
    "OAuth " +
    Object.entries({ ...oauthParams, oauth_signature: signature })
      .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
      .join(", ");

  const res = await runtime.fetch(restUrl, {
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    method: "POST",
    headers: {
      authorization: authHeader,
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(restParams).toString(),
  });
  const data = (await res.json().catch(() => null)) as { stat?: string; code?: number; message?: string } | null;
  if (photoIdToClearCache) {
    await runtime.db.execute("DELETE FROM kv_store WHERE key = ?", [`comments:flickr:${photoIdToClearCache}`]);
  }
  // Flickr error code 1 = Photo/Comment not found (already deleted)
  if (res.ok && (data?.stat === "ok" || data?.code === 1)) return true;
  if (res.status === 404) return true;
  throw new Error(`Flickr delete failed (${res.status}): ${data?.message ?? "Unknown error"}`);
}

async function deleteBuffer(
  runtime: SumiRuntime,
  site: SiteSettings,
  entry: SyndicationDeleteEntry
): Promise<boolean> {
  if (!entry.id?.trim()) return false;
  try {
    const graphql = await createBufferClient(runtime, site);
    // Buffer cannot delete posts already sent out to the network, and answers with a MutationError
    await graphql(
      `mutation DeletePost($input: DeletePostInput!) {
        deletePost(input: $input) {
          ... on DeletePostSuccess { id }
          ... on MutationError { message }
        }
      }`,
      { input: { id: entry.id } }
    );
    return true;
  } catch {
    return false;
  }
}

export async function deleteFromSyndicationTarget(
  runtime: SumiRuntime,
  site: SiteSettings,
  entry: SyndicationDeleteEntry
): Promise<boolean> {
  const parsed = parseSyndicationTarget(entry.target);
  if (parsed.provider === "mastodon") {
    return deleteMastodonLike(runtime, site, entry, "mastodon");
  }
  if (parsed.provider === "pixelfed") {
    return deleteMastodonLike(runtime, site, entry, "pixelfed");
  }
  if (parsed.provider === "bluesky") {
    return deleteBluesky(runtime, site, entry);
  }
  if (parsed.provider === "flickr") {
    return deleteFlickr(runtime, site, entry);
  }
  if (parsed.provider === "buffer") {
    return deleteBuffer(runtime, site, entry);
  }
  return false;
}
