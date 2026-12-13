import { readResponseBytesWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import { escapeRawHtmlInMarkdown } from "../content/markdown.js";
import type { SumiRuntime } from "../ports/index.js";
import type { AppContext } from "../core/context.js";
import { writePendingAtprotoFollows } from "../following/service.js";
import { getSiteSettings, stripWwwPrefix, updateSiteSettings, type SiteSettings } from "../db/site.js";
import { createPost, mergePostSyndication, type PostPhoto, type PostVideo } from "../db/posts.js";
import { deleteChallenge, peekChallenge, saveChallenge } from "../db/auth.js";
import { sha256Hex } from "../auth/crypto.js";
import { extensionForMime, isImageMime, normalizeMimeType, sniffMimeType } from "../media/dimensions.js";
import { MediaStorageConfirmationRequiredError, storeSiteMedia } from "../media/store.js";
import { MigrationDedupeIndex } from "../content/migration-dedupe.js";
import { embeddedPdsActivityStatements, ensurePdsAccount, importP256SigningKey, type PdsAccount } from "./keys.js";
import { getPdsBlob } from "./blobs.js";
import {
  announcePdsAccountToRelay,
  importRepoCar,
  requestRelayCrawlNow,
  resignRepoHead,
} from "./repo.js";
import { syncPdsProfileFromSite } from "./bridge.js";
import { upsertFollowing } from "../following/db.js";

const MIGRATION_DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_MIGRATED_REPO_BYTES = 100 * 1024 * 1024;
const MAX_MIGRATED_BLOB_BYTES = 100 * 1024 * 1024;
/** CIDv1 in base32 (the form `listBlobs` returns); also keeps media keys path-safe. */
const BLOB_CID_PATTERN = /^b[a-z2-7]{20,120}$/;

const BLUESKY_MEDIA_CONFIRM_MESSAGE =
  "Media storage (Cloudflare R2 or local disk) is not enabled. Enable storage first to copy your Bluesky images, videos, avatar and banner, or confirm that you understand all media will be skipped and will stop loading once your old PDS is deactivated.";

export class BlueskyAuthFactorRequiredError extends Error {
  constructor(message = "Bluesky sent a sign-in code to your email. Enter it below to continue.") {
    super(message);
    this.name = "BlueskyAuthFactorRequiredError";
  }
}

export interface BlueskyMigrationSummary {
  did: string;
  handle: string;
  handleChangedFrom?: string;
  oldPdsUrl: string;
  migrationSessionId: string;
  plcTokenSent: boolean;
  plcTokenError?: string;
  importedBlocks: number;
  importedRecords: number;
  importedBlobs: number;
  skippedMedia: number;
  importedAvatar?: boolean;
  importedPreferences: number;
  totalBlobs: number;
  remainingBlobs: number;
  failedBlobs: number;
  hasMoreBlobs: boolean;
  importedFollows: number;
  linkedPosts: number;
  importedPosts: number;
  importedReplies: number;
  skippedDuplicates: number;
}

interface BskySession {
  did: string;
  handle: string;
  accessJwt: string;
  didDoc?: {
    service?: Array<{ id?: string; type?: string; serviceEndpoint?: string }>;
  };
}

interface StoredBskyMigrationSession {
  oldPdsUrl: string;
  did: string;
  handle: string;
  accessJwt: string;
  allowSkipMedia?: boolean;
}

function extractPdsEndpointFromDidDoc(
  doc: { service?: Array<{ id?: string; type?: string; serviceEndpoint?: string }> } | undefined
): string | null {
  const svc = doc?.service?.find(
    (s) =>
      (s.id === "#atproto_pds" || s.type === "AtprotoPersonalDataServer") &&
      typeof s.serviceEndpoint === "string" &&
      /^https:\/\//i.test(s.serviceEndpoint)
  );
  return svc?.serviceEndpoint?.replace(/\/+$/, "") ?? null;
}

function normalizedHostFromUrl(raw: string | undefined | null): string {
  if (!raw?.trim()) return "";
  try {
    return stripWwwPrefix(new URL(raw.trim()).hostname).toLowerCase();
  } catch {
    return "";
  }
}

function isSelfHost(candidateHost: string, selfHost: string): boolean {
  if (!selfHost) return false;
  return stripWwwPrefix(candidateHost.trim().toLowerCase()) === selfHost;
}

function isSelfDid(did: string, selfHost: string): boolean {
  if (!selfHost || !did.startsWith("did:web:")) return false;
  const didHost = decodeURIComponent(did.slice("did:web:".length));
  return isSelfHost(didHost, selfHost);
}

/**
 * Automatically resolves a user's current ATProto PDS endpoint from their handle
 * (`plc.directory` / `did:web`). Checks Bluesky's handle resolver (which prefers
 * `_atproto` DNS TXT records per ATProto spec) before HTTP `/.well-known/atproto-did`,
 * and ignores any DID or PDS endpoint that resolves back to this Sumi site itself.
 * Falls back to `https://bsky.social` for emails or when discovery fails.
 */
export async function resolveOldPdsUrl(
  runtime: SumiRuntime,
  identifier: string,
  explicitUrl?: string,
  selfSiteUrl?: string
): Promise<string> {
  if (explicitUrl?.trim()) {
    return explicitUrl.trim().replace(/\/+$/, "");
  }
  const clean = identifier.trim().replace(/^@/, "");
  if (!clean || clean.includes("@")) {
    return "https://bsky.social";
  }

  const selfHost = normalizedHostFromUrl(selfSiteUrl);

  let did: string | null = clean.startsWith("did:") ? clean : null;
  if (!did) {
    // 1. Prefer Bluesky's handle resolver first (checks _atproto DNS TXT before HTTP),
    // so enabling Atmosphere on the same custom domain does not shadow a DNS-verified Bluesky DID.
    try {
      const resolveRes = await safePublicFetch(runtime,
        `https://bsky.social/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(clean)}`,
        { headers: { accept: "application/json" } }
      );
      if (resolveRes.ok) {
        const json = (await resolveRes.json()) as { did?: string };
        if (json.did?.startsWith("did:") && !isSelfDid(json.did, selfHost)) {
          did = json.did;
        }
      }
    } catch {
      // Fall through to direct HTTP handle verification
    }
  }
  if (!did && !isSelfHost(clean, selfHost)) {
    // 2. Try direct HTTP handle verification (/.well-known/atproto-did) for third-party hosts
    try {
      const wellKnownRes = await safePublicFetch(runtime, `https://${clean}/.well-known/atproto-did`, {
        headers: { accept: "text/plain" },
      });
      if (wellKnownRes.ok) {
        const candidate = (await wellKnownRes.text()).trim();
        if (candidate.startsWith("did:") && !isSelfDid(candidate, selfHost)) {
          did = candidate;
        }
      }
    } catch {
      // Fall back to bsky.social
    }
  }
  if (!did || isSelfDid(did, selfHost)) return "https://bsky.social";

  try {
    let docUrl: string | null = null;
    if (did.startsWith("did:plc:")) {
      docUrl = `https://plc.directory/${encodeURIComponent(did)}`;
    } else if (did.startsWith("did:web:")) {
      const host = decodeURIComponent(did.slice("did:web:".length));
      docUrl = `https://${host}/.well-known/did.json`;
    }
    if (docUrl) {
      const docRes = await safePublicFetch(runtime, docUrl, { headers: { accept: "application/json" } });
      if (docRes.ok) {
        const doc = (await docRes.json()) as {
          service?: Array<{ id?: string; type?: string; serviceEndpoint?: string }>;
        };
        const endpoint = extractPdsEndpointFromDidDoc(doc);
        if (endpoint && !isSelfHost(normalizedHostFromUrl(endpoint), selfHost)) {
          return endpoint;
        }
      }
    }
  } catch {
    // Fall back to bsky.social
  }

  return "https://bsky.social";
}

/**
 * Whether a did:plc account's DID document now names a PDS other than this site, as it does once
 * the account has moved away. False when it can't be checked.
 */
export async function didPointsToAnotherPds(runtime: SumiRuntime, did: string, selfSiteUrl: string): Promise<boolean> {
  if (!did.startsWith("did:plc:")) return false;
  try {
    const res = await runtime.fetch(`https://plc.directory/${encodeURIComponent(did)}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return false;
    const endpoint = extractPdsEndpointFromDidDoc(
      (await res.json()) as { service?: Array<{ id?: string; type?: string; serviceEndpoint?: string }> }
    );
    return Boolean(endpoint) && !isSelfHost(normalizedHostFromUrl(endpoint!), normalizedHostFromUrl(selfSiteUrl));
  } catch {
    return false;
  }
}

async function loginOldPds(
  runtime: SumiRuntime,
  oldPdsUrl: string,
  identifier: string,
  password: string,
  authFactorToken?: string
): Promise<BskySession> {
  const base = oldPdsUrl.replace(/\/+$/, "");
  const payload: Record<string, string> = { identifier, password };
  if (authFactorToken?.trim()) {
    payload.authFactorToken = authFactorToken.trim();
  }
  // Never send the account password over plain HTTP or to a private address
  const res = await safePublicFetch(
    runtime,
    `${base}/xrpc/com.atproto.server.createSession`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) },
    { requireHttps: true, maxRedirects: 0 }
  );
  if (!res.ok) {
    const rawText = await res.text();
    let errCode = "";
    let errMsg = rawText;
    try {
      const parsed = JSON.parse(rawText) as { error?: string; message?: string };
      errCode = parsed.error ?? "";
      errMsg = parsed.message ?? rawText;
    } catch {
      // Plain text response
    }
    if (errCode === "AuthFactorTokenRequired") {
      throw new BlueskyAuthFactorRequiredError();
    }
    throw new Error(`Could not sign in to ${base} (${res.status}): ${errMsg}`);
  }
  return (await res.json()) as BskySession;
}

async function loadMigrationSession(
  runtime: SumiRuntime,
  migrationSessionId: string
): Promise<StoredBskyMigrationSession | null> {
  const raw = await peekChallenge(runtime.db, migrationSessionId, "bsky_migrate_session");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredBskyMigrationSession;
  } catch {
    return null;
  }
}

function blueskyPostUrl(handleOrDid: string, rkey: string): string {
  return `https://bsky.app/profile/${encodeURIComponent(handleOrDid).replace(/%3A/g, ":")}/post/${encodeURIComponent(rkey)}`;
}

async function readStreamToUint8(body: ReadableStream<Uint8Array> | Uint8Array): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function isBlueskyManagedHandle(handle: string): boolean {
  const lower = handle.trim().toLowerCase();
  return lower.endsWith(".bsky.social") || lower.endsWith(".bsky.team") || lower === "handle.invalid";
}

function resolveMigratedHandle(oldHandle: string, siteUrl: string): { handle: string; changedFrom?: string } {
  const cleanOld = oldHandle.trim().toLowerCase();
  if (!isBlueskyManagedHandle(cleanOld)) {
    return { handle: cleanOld };
  }
  try {
    const host = stripWwwPrefix(new URL(siteUrl).hostname);
    if (host && host !== "localhost" && host !== "127.0.0.1") {
      return { handle: host, changedFrom: cleanOld };
    }
  } catch {
    // ignore invalid URL
  }
  return { handle: cleanOld };
}

interface BskyFacet {
  index?: { byteStart?: number; byteEnd?: number };
  features?: Array<{ $type?: string; uri?: string; tag?: string; did?: string }>;
}

/**
 * Reconstructs Markdown links from Bluesky UTF-8 byte-indexed facets so truncated
 * display URLs (e.g. `example.com/very/long/...`) become clickable Markdown links.
 */
function applyBlueskyFacetsToMarkdown(text: string, facets?: BskyFacet[]): string {
  if (!text || !facets || facets.length === 0) return text;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(text);

  const linkFacets = facets
    .map((f) => {
      const start = f.index?.byteStart;
      const end = f.index?.byteEnd;
      const link = f.features?.find((feat) => feat.$type === "app.bsky.richtext.facet#link" && feat.uri);
      if (typeof start !== "number" || typeof end !== "number" || !link?.uri) return null;
      if (start < 0 || end <= start || end > bytes.byteLength) return null;
      return { start, end, uri: link.uri };
    })
    .filter((f): f is { start: number; end: number; uri: string } => f !== null)
    .sort((a, b) => a.start - b.start);

  if (linkFacets.length === 0) return text;

  let out = "";
  let cursor = 0;
  for (const f of linkFacets) {
    if (f.start < cursor) continue;
    out += decoder.decode(bytes.subarray(cursor, f.start));
    const label = decoder.decode(bytes.subarray(f.start, f.end));
    out += label === f.uri ? f.uri : `[${label}](${f.uri})`;
    cursor = f.end;
  }
  out += decoder.decode(bytes.subarray(cursor));
  return out;
}

function collectRecordBlobMimeTypes(value: unknown, out: Map<string, string>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectRecordBlobMimeTypes(item, out);
    return;
  }
  const obj = value as Record<string, unknown>;
  const ref = obj.ref as { $link?: unknown } | undefined;
  if (typeof ref?.$link === "string" && typeof obj.mimeType === "string") {
    const mime = normalizeMimeType(obj.mimeType);
    if (mime && mime !== "application/octet-stream") {
      out.set(ref.$link, mime);
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") collectRecordBlobMimeTypes(v, out);
  }
}

async function loadDeclaredBlobMimeMap(runtime: SumiRuntime): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const rows = await runtime.db.query<{ value_json: string }>("SELECT value_json FROM pds_records");
  for (const row of rows) {
    try {
      collectRecordBlobMimeTypes(JSON.parse(row.value_json), map);
    } catch {
      // ignore malformed JSON
    }
  }
  return map;
}

function resolveBlobContentType(
  storedMime: string | undefined | null,
  fallbackMime: string | undefined | null,
  bytes: Uint8Array
): string {
  const normStored = normalizeMimeType(storedMime);
  if (normStored && normStored !== "application/octet-stream") return normStored;
  const normFallback = normalizeMimeType(fallbackMime);
  if (normFallback && normFallback !== "application/octet-stream") return normFallback;
  return sniffMimeType(bytes) ?? "application/octet-stream";
}

async function loadPdsBlobBytes(
  runtime: SumiRuntime,
  cid: string,
  fallbackMime: string
): Promise<{ bytes: Uint8Array; contentType: string; sha256: string } | null> {
  if (!runtime.media) return null;
  const blob = await getPdsBlob(runtime, cid);
  if (!blob) return null;
  const bytes = await readStreamToUint8(blob.body);
  const contentType = resolveBlobContentType(blob.mimeType, fallbackMime, bytes);
  const sha256 = await sha256Hex(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  );
  return { bytes, contentType, sha256 };
}

async function storeLoadedBlobAsSiteMedia(
  runtime: SumiRuntime,
  loaded: { bytes: Uint8Array; contentType: string; sha256: string },
  createdAtIso: string,
  options: { alt?: string; optimize?: boolean } = {}
): Promise<{ path: string; contentType: string; sizeBytes: number; width?: number; height?: number; sha256: string } | null> {
  const ext = extensionForMime(loaded.contentType);
  const stored = await storeSiteMedia(runtime, {
    bytes: loaded.bytes,
    filename: `bsky.${ext === "bin" ? "jpg" : ext}`,
    contentType: loaded.contentType,
    createdAtIso,
    alt: options.alt,
    sha256: loaded.sha256,
    optimize: Boolean(options.optimize),
    generateVariants: false,
    dedupeExisting: true,
  });
  if (!stored) return null;
  return {
    path: stored.path,
    contentType: stored.contentType,
    sizeBytes: stored.sizeBytes,
    ...(stored.width && stored.height ? { width: stored.width, height: stored.height } : {}),
    sha256: stored.sha256,
  };
}

/**
 * Walks `pds_records` (`app.bsky.feed.post`) and links or imports them into Sumi's
 * posts and replies tables with multi-tier deduplication so existing site posts are
 * never duplicated and internal thread references stay intact.
 */
export async function syncAtprotoRepoToSite(
  runtime: SumiRuntime,
  site: SiteSettings,
  account: PdsAccount
): Promise<{
  linkedPosts: number;
  importedPosts: number;
  importedReplies: number;
  skippedDuplicates: number;
  importedAvatar: boolean;
}> {
  // Best-effort profile avatar migration when the site has no avatar yet and media storage is enabled
  let importedAvatar = false;
  if (runtime.media && !site.avatar) {
    const profileRow = await runtime.db.first<{ value_json: string }>(
      "SELECT value_json FROM pds_records WHERE collection = 'app.bsky.actor.profile' AND rkey = 'self'"
    );
    if (profileRow?.value_json) {
      try {
        const profile = JSON.parse(profileRow.value_json) as {
          avatar?: { ref?: { $link?: string }; mimeType?: string };
        };
        const avatarCid = profile.avatar?.ref?.$link;
        if (avatarCid) {
          const loadedAvatar = await loadPdsBlobBytes(runtime, avatarCid, profile.avatar?.mimeType || "image/jpeg");
          if (loadedAvatar) {
            const storedAvatar = await storeLoadedBlobAsSiteMedia(
              runtime,
              loadedAvatar,
              new Date().toISOString(),
              { optimize: true }
            );
            if (storedAvatar && isImageMime(storedAvatar.contentType)) {
              await updateSiteSettings(runtime.db, { avatar: storedAvatar.path }, site.url);
              importedAvatar = true;
            }
          }
        }
      } catch {
        // Non-fatal profile avatar parse/copy failure
      }
    }
  }

  const dedupe = await MigrationDedupeIndex.build(runtime.db, site.url);

  const rows = await runtime.db.query<{
    rkey: string;
    cid: string;
    value_json: string;
    post_id: string | null;
  }>(
    "SELECT rkey, cid, value_json, post_id FROM pds_records WHERE collection = 'app.bsky.feed.post' ORDER BY rkey ASC"
  );

  let linkedPosts = 0;
  let importedPosts = 0;
  let importedReplies = 0;
  let skippedDuplicates = 0;

  // Map AT URIs of imported/linked records to their canonical Sumi URL so self-reply chains link cleanly
  const uriToSumiUrl = new Map<string, string>();
  const postIdToPath = new Map<string, string>();
  const existingPostPaths = await runtime.db.query<{ id: string; url_path: string }>(
    "SELECT id, url_path FROM posts"
  );
  for (const p of existingPostPaths) {
    postIdToPath.set(p.id, p.url_path);
  }

  for (const row of rows) {
    const atUri = `at://${account.did}/app.bsky.feed.post/${row.rkey}`;
    const webUrl = blueskyPostUrl(account.handle, row.rkey);

    if (row.post_id) {
      const existingPath = postIdToPath.get(row.post_id);
      if (existingPath) {
        uriToSumiUrl.set(atUri, `${site.url.replace(/\/+$/, "")}${existingPath}`);
      }
      skippedDuplicates++;
      continue;
    }

    let record: {
      text?: string;
      createdAt?: string;
      facets?: BskyFacet[];
      reply?: {
        root?: { uri?: string; cid?: string };
        parent?: { uri?: string; cid?: string };
      };
      embed?: {
        $type?: string;
        external?: { uri?: string; title?: string; description?: string };
        record?: { uri?: string; cid?: string; record?: { uri?: string; cid?: string } };
        images?: Array<{
          image?: { ref?: { $link?: string }; mimeType?: string };
          alt?: string;
          aspectRatio?: { width?: number; height?: number };
        }>;
        video?: { ref?: { $link?: string }; mimeType?: string };
        alt?: string;
        aspectRatio?: { width?: number; height?: number };
        media?: {
          $type?: string;
          external?: { uri?: string; title?: string; description?: string };
          images?: Array<{
            image?: { ref?: { $link?: string }; mimeType?: string };
            alt?: string;
            aspectRatio?: { width?: number; height?: number };
          }>;
          video?: { ref?: { $link?: string }; mimeType?: string };
          alt?: string;
          aspectRatio?: { width?: number; height?: number };
        };
      };
    };
    try {
      record = JSON.parse(row.value_json);
    } catch {
      continue;
    }

    const text = (record.text ?? "").trim();
    const createdAt = record.createdAt && !Number.isNaN(Date.parse(record.createdAt))
      ? new Date(record.createdAt).toISOString()
      : new Date().toISOString();

    const facetLinks: string[] = [];
    const facetTags: string[] = [];
    for (const f of record.facets ?? []) {
      for (const feat of f.features ?? []) {
        if (feat.$type === "app.bsky.richtext.facet#link" && feat.uri) {
          facetLinks.push(feat.uri);
        } else if (feat.$type === "app.bsky.richtext.facet#tag" && feat.tag) {
          facetTags.push(feat.tag);
        }
      }
    }

    // Include external link cards (app.bsky.embed.external) in link matching so blog posts
    // shared as Bluesky link cards deduplicate cleanly against existing Sumi articles!
    const externalCard =
      record.embed?.$type === "app.bsky.embed.external"
        ? record.embed.external
        : record.embed?.media?.$type === "app.bsky.embed.external"
          ? record.embed.media.external
          : undefined;
    if (externalCard?.uri) {
      facetLinks.push(externalCard.uri);
    }

    // Load attached image/video blobs ONCE (for both SHA-256 deduplication and site media copy)
    const mediaEmbed =
      record.embed?.$type === "app.bsky.embed.recordWithMedia"
        ? record.embed.media
        : record.embed;
    const loadedImages: Array<{
      loaded: { bytes: Uint8Array; contentType: string; sha256: string };
      alt?: string;
      aspectRatio?: { width?: number; height?: number };
    }> = [];
    let loadedVideo: {
      loaded: { bytes: Uint8Array; contentType: string; sha256: string };
      alt?: string;
    } | null = null;
    const blobMediaHashes: string[] = [];

    if (runtime.media && mediaEmbed?.images) {
      for (const img of mediaEmbed.images) {
        const cid = img.image?.ref?.$link;
        if (!cid) continue;
        const loaded = await loadPdsBlobBytes(runtime, cid, img.image?.mimeType || "image/jpeg");
        if (loaded) {
          blobMediaHashes.push(loaded.sha256);
          loadedImages.push({ loaded, alt: img.alt || undefined, aspectRatio: img.aspectRatio });
        }
      }
    }
    if (runtime.media && mediaEmbed?.video?.ref?.$link) {
      const loaded = await loadPdsBlobBytes(
        runtime,
        mediaEmbed.video.ref.$link,
        mediaEmbed.video.mimeType || "video/mp4"
      );
      if (loaded) {
        blobMediaHashes.push(loaded.sha256);
        loadedVideo = {
          loaded,
          alt: mediaEmbed.alt || record.embed?.alt || undefined,
        };
      }
    }

    const isReply = Boolean(record.reply?.parent?.uri);
    const match = dedupe.findMatch({
      provider: "bluesky",
      externalId: atUri,
      externalUrl: webUrl,
      plainText: text,
      extraLinks: facetLinks,
      mediaHashes: blobMediaHashes,
      publishedAtIso: createdAt,
      kind: isReply ? "reply" : "post",
    });

    if (match) {
      await runtime.db.execute(
        "UPDATE pds_records SET post_id = ? WHERE collection = 'app.bsky.feed.post' AND rkey = ?",
        [match.post.id, row.rkey]
      );
      await mergePostSyndication(runtime.db, match.post.id, {
        bluesky: {
          status: "published",
          id: atUri,
          url: webUrl,
          publishedAt: createdAt,
        },
      });
      uriToSumiUrl.set(atUri, `${site.url.replace(/\/+$/, "")}${match.post.urlPath}`);
      linkedPosts++;
      continue;
    }

    // Persist already-loaded blobs into site media without re-reading R2/disk
    const photos: PostPhoto[] = [];
    const videos: PostVideo[] = [];
    const storedMediaHashes: string[] = [];

    for (const img of loadedImages) {
      const copied = await storeLoadedBlobAsSiteMedia(runtime, img.loaded, createdAt, { alt: img.alt });
      if (copied) {
        storedMediaHashes.push(copied.sha256);
        const width = copied.width ?? img.aspectRatio?.width;
        const height = copied.height ?? img.aspectRatio?.height;
        photos.push({
          url: copied.path,
          alt: img.alt,
          ...(width && height ? { width, height } : {}),
        });
      }
    }
    if (loadedVideo) {
      const copied = await storeLoadedBlobAsSiteMedia(runtime, loadedVideo.loaded, createdAt, { alt: loadedVideo.alt });
      if (copied) {
        storedMediaHashes.push(copied.sha256);
        videos.push({
          url: copied.path,
          contentType: copied.contentType,
          sizeBytes: copied.sizeBytes,
          alt: loadedVideo.alt,
        });
      }
    }

    // Reconstruct full Markdown links from Bluesky facets + external link card / quote link
    let markdown = escapeRawHtmlInMarkdown(applyBlueskyFacetsToMarkdown(text, record.facets));
    if (externalCard?.uri && !markdown.includes(externalCard.uri)) {
      const cardLine = externalCard.title
        ? `[${externalCard.title}](${externalCard.uri})`
        : externalCard.uri;
      markdown = markdown ? `${markdown}\n\n${cardLine}` : cardLine;
    }
    const quotedUri = record.embed?.record?.uri ?? record.embed?.record?.record?.uri;
    if (quotedUri && quotedUri.startsWith("at://")) {
      const qParts = quotedUri.slice(5).split("/");
      if (qParts.length >= 3) {
        const quotedWebUrl = uriToSumiUrl.get(quotedUri) ?? blueskyPostUrl(qParts[0]!, qParts[2]!);
        if (!markdown.includes(quotedWebUrl)) {
          markdown = markdown ? `${markdown}\n\n${quotedWebUrl}` : quotedWebUrl;
        }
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

    if (!markdown && photos.length === 0 && videos.length === 0) continue;

    if (isReply) {
      const parentUri = record.reply!.parent!.uri!;
      const parentParts = parentUri.startsWith("at://") ? parentUri.slice(5).split("/") : [];
      const parentWebUrl =
        uriToSumiUrl.get(parentUri) ??
        (parentParts.length >= 3 ? blueskyPostUrl(parentParts[0]!, parentParts[2]!) : parentUri);

      const created = await createPost(
        runtime.db,
        {
          kind: "reply",
          markdown,
          publishedAt: createdAt,
          status: "published",
          photos,
          videos,
          inReplyTo: parentWebUrl,
          replyTarget: {
            url: parentWebUrl,
            uri: parentUri,
            cid: record.reply?.parent?.cid,
            rootUri: record.reply?.root?.uri,
            rootCid: record.reply?.root?.cid,
          },
          privateReply: true,
          syndication: {
            bluesky: { status: "published", id: atUri, url: webUrl, publishedAt: createdAt },
          },
        },
        site.urlStyle,
        site.timezone
      );
      await runtime.db.execute(
        "UPDATE pds_records SET post_id = ? WHERE collection = 'app.bsky.feed.post' AND rkey = ?",
        [created.id, row.rkey]
      );
      uriToSumiUrl.set(atUri, `${site.url.replace(/\/+$/, "")}${created.urlPath}`);
      dedupe.indexPost(created, storedMediaHashes);
      importedReplies++;
    } else {
      const created = await createPost(
        runtime.db,
        {
          kind: "post",
          title: null,
          markdown,
          publishedAt: createdAt,
          status: "published",
          categories: facetTags,
          photos,
          videos,
          syndication: {
            bluesky: { status: "published", id: atUri, url: webUrl, publishedAt: createdAt },
          },
        },
        site.urlStyle,
        site.timezone
      );
      await runtime.db.execute(
        "UPDATE pds_records SET post_id = ? WHERE collection = 'app.bsky.feed.post' AND rkey = ?",
        [created.id, row.rkey]
      );
      uriToSumiUrl.set(atUri, `${site.url.replace(/\/+$/, "")}${created.urlPath}`);
      dedupe.indexPost(created, storedMediaHashes);
      importedPosts++;
    }
  }

  return { linkedPosts, importedPosts, importedReplies, skippedDuplicates, importedAvatar };
}

/**
 * Indexes `app.bsky.graph.follow` records imported from the Bluesky repo CAR into
 * Sumi's `following` table so Inkstead can pull them without overwriting.
 */
export async function syncAtprotoFollowsFromRepo(runtime: SumiRuntime): Promise<number> {
  const rows = await runtime.db.query<{ rkey: string; value_json: string }>(
    "SELECT rkey, value_json FROM pds_records WHERE collection = 'app.bsky.graph.follow' ORDER BY rkey ASC"
  );
  let imported = 0;
  for (const row of rows) {
    let record: { subject?: string; createdAt?: string };
    try {
      record = JSON.parse(row.value_json);
    } catch {
      continue;
    }
    const did = typeof record.subject === "string" ? record.subject.trim() : "";
    if (!did.startsWith("did:")) continue;
    const createdAt =
      record.createdAt && !Number.isNaN(Date.parse(record.createdAt))
        ? new Date(record.createdAt).toISOString()
        : undefined;

    const safeDid = did.replace(/[^a-zA-Z0-9._:-]/g, (ch) => encodeURIComponent(ch));
    const { created } = await upsertFollowing(runtime.db, {
      kind: "atproto",
      targetId: did,
      profileUrl: `https://bsky.app/profile/${safeDid}`,
      feedUrl: `https://bsky.app/profile/${safeDid}/rss`,
      rkey: row.rkey,
      status: "active",
      source: "bluesky-migration",
      createdAt,
    });
    if (created) imported++;
  }
  return imported;
}

export async function migrateFromBlueskyPds(
  runtime: SumiRuntime,
  options: {
    migrationSessionId?: string;
    oldPdsUrl?: string;
    identifier?: string;
    password?: string;
    authFactorToken?: string;
    importContent?: boolean;
    requestPlc?: boolean;
    maxBlobsPerBatch?: number;
    allowSkipMedia?: boolean;
    fallbackOrigin: string;
  }
): Promise<BlueskyMigrationSummary> {
  let base: string;
  let session: { did: string; handle: string; accessJwt: string };
  let migrationSessionId: string;
  let isContinuation = false;
  let allowSkipMedia = Boolean(options.allowSkipMedia);

  const currentSite = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? options.fallbackOrigin);
  const selfSiteUrl = currentSite.url || options.fallbackOrigin;

  if (options.migrationSessionId) {
    const stored = await loadMigrationSession(runtime, options.migrationSessionId);
    if (!stored) {
      throw new Error("Migration session expired. Sign in again to continue.");
    }
    base = stored.oldPdsUrl;
    session = { did: stored.did, handle: stored.handle, accessJwt: stored.accessJwt };
    migrationSessionId = options.migrationSessionId;
    allowSkipMedia = allowSkipMedia || Boolean(stored.allowSkipMedia);
    isContinuation = true;
    if (!runtime.media && !allowSkipMedia) {
      throw new MediaStorageConfirmationRequiredError(BLUESKY_MEDIA_CONFIRM_MESSAGE);
    }
  } else {
    if (!runtime.media && !allowSkipMedia) {
      throw new MediaStorageConfirmationRequiredError(BLUESKY_MEDIA_CONFIRM_MESSAGE);
    }
    if (!options.identifier || !options.password) {
      throw new Error("Handle (or email) and password are required.");
    }
    const initialBase = await resolveOldPdsUrl(runtime, options.identifier, options.oldPdsUrl, selfSiteUrl);
    const loggedIn = await loginOldPds(
      runtime,
      initialBase,
      options.identifier,
      options.password,
      options.authFactorToken
    );
    const discoveredEndpoint = extractPdsEndpointFromDidDoc(loggedIn.didDoc);
    const selfHost = normalizedHostFromUrl(selfSiteUrl);
    base = options.oldPdsUrl?.trim()
      ? initialBase
      : discoveredEndpoint && !isSelfHost(normalizedHostFromUrl(discoveredEndpoint), selfHost)
        ? discoveredEndpoint
        : initialBase;
    session = { did: loggedIn.did, handle: loggedIn.handle, accessJwt: loggedIn.accessJwt };
    migrationSessionId = await saveChallenge(
      runtime.db,
      "bsky_migrate_session",
      JSON.stringify({
        oldPdsUrl: base,
        did: session.did,
        handle: session.handle,
        accessJwt: session.accessJwt,
        ...(allowSkipMedia ? { allowSkipMedia: true } : {}),
      } satisfies StoredBskyMigrationSession),
      15
    );
  }

  // Check if switching from a different DID (for example fresh did:web -> migrated did:plc)
  const previousAccount = await runtime.db.first<{ did: string }>(
    "SELECT did FROM pds_account WHERE id = 1"
  );
  const switchingDid = Boolean(previousAccount && previousAccount.did !== session.did);

  // Bluesky-managed *.bsky.social handles cannot stay active after moving off Bluesky's PDS:
  // switch them automatically to the user's Sumi site domain (where /.well-known/atproto-did is served).
  const migratedHandle = resolveMigratedHandle(session.handle, selfSiteUrl);

  // Enable embedded PDS and adopt the existing DID & resolved handle
  const site = await updateSiteSettings(
    runtime.db,
    {
      features: { atprotoPds: true },
      pdsConfig: {
        did: session.did,
        handle: migratedHandle.handle,
      },
    },
    options.fallbackOrigin
  );

  // Keep the account deactivated until PLC cutover completes so two PDSes never
  // claim to be active for the same DID at once.
  const activeRow = await runtime.db.first<{ value: string }>(
    "SELECT value FROM kv_store WHERE key = 'pds:active'"
  );
  if (switchingDid || !previousAccount || !activeRow) {
    await runtime.db.batch(embeddedPdsActivityStatements("transfer"));
  }

  if (switchingDid) {
    // Purge stale blocks/records/firehose events from the prior DID so exportRepoCar stays clean
    await runtime.db.batch([
      { sql: "DELETE FROM pds_blocks", params: [] },
      { sql: "DELETE FROM pds_records", params: [] },
      { sql: "DELETE FROM pds_blobs", params: [] },
      { sql: "DELETE FROM pds_firehose_events", params: [] },
      {
        sql: "UPDATE pds_account SET rev = NULL, commit_cid = NULL, head_seq = 0, updated_at = ? WHERE id = 1",
        params: [new Date().toISOString()],
      },
    ]);
  }

  const account = await ensurePdsAccount(runtime.db, site, options.fallbackOrigin);

  // 1. Pull full CAR repository from old PDS (skip re-downloading on blob continuation calls)
  let carSummary = { importedBlocks: 0, importedRecords: 0, commitCid: account.commitCid };
  if (!isContinuation || !account.commitCid) {
    const repoRes = await safePublicFetch(
      runtime,
      `${base}/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(session.did)}`,
      { headers: { authorization: `Bearer ${session.accessJwt}` } },
      { timeoutMs: MIGRATION_DOWNLOAD_TIMEOUT_MS }
    );
    if (!repoRes.ok) {
      throw new Error(`Could not export repo CAR from ${base} (${repoRes.status})`);
    }
    const carBytes = await readResponseBytesWithLimit(repoRes, MAX_MIGRATED_REPO_BYTES);
    carSummary = await importRepoCar(runtime, account, carBytes);
    // Re-sign the imported MST root with Sumi's own signing key so the relay can verify
    // signatures immediately once PLC cutover points to Sumi.
    await resignRepoHead(runtime, account, { emitActivationEvents: false });
  }

  // 2. Discover all blobs on old PDS and pull missing ones in safe resumable batches
  // The transfer is only offered once every blob is here, so the list itself must be complete
  const allBlobCids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const qs = new URLSearchParams({ did: session.did, limit: "500" });
    if (cursor) qs.set("cursor", cursor);
    const listRes = await safePublicFetch(runtime, `${base}/xrpc/com.atproto.sync.listBlobs?${qs.toString()}`, {
      headers: { authorization: `Bearer ${session.accessJwt}` },
    });
    if (!listRes.ok) {
      throw new Error(`Could not list the media on your old PDS (${listRes.status}). Try again in a moment.`);
    }
    const listJson = (await listRes.json()) as { cids?: string[]; cursor?: string };
    const cids = listJson.cids ?? [];
    for (const cid of cids) allBlobCids.push(cid);
    if (!listJson.cursor || cids.length === 0 || listJson.cursor === cursor) break;
    cursor = listJson.cursor;
  }

  if (allBlobCids.length > 0 && !runtime.media && !allowSkipMedia) {
    throw new MediaStorageConfirmationRequiredError(BLUESKY_MEDIA_CONFIRM_MESSAGE);
  }

  let importedBlobs = 0;
  let failedBlobs = 0;
  let skippedMedia = 0;
  let remainingBlobs = 0;

  if (!runtime.media) {
    // Explicit allowSkipMedia confirmation: skip all blobs cleanly and record how many were skipped
    skippedMedia = allBlobCids.length;
  } else {
    const existingBlobRows = await runtime.db.query<{ cid: string }>("SELECT cid FROM pds_blobs");
    const existingBlobs = new Set(existingBlobRows.map((r) => r.cid));
    const missingCids = allBlobCids.filter((cid) => !existingBlobs.has(cid));
    const batchLimit = Math.max(1, options.maxBlobsPerBatch ?? 35);
    const toDownload = missingCids.slice(0, batchLimit);
    const declaredMimes = toDownload.length > 0 ? await loadDeclaredBlobMimeMap(runtime) : new Map<string, string>();

    for (const cid of toDownload) {
      if (!BLOB_CID_PATTERN.test(cid)) {
        failedBlobs++;
        continue;
      }
      const blobRes = await safePublicFetch(
        runtime,
        `${base}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(session.did)}&cid=${encodeURIComponent(cid)}`,
        { headers: { authorization: `Bearer ${session.accessJwt}` } },
        { timeoutMs: MIGRATION_DOWNLOAD_TIMEOUT_MS }
      ).catch(() => null);
      if (!blobRes || !blobRes.ok) {
        failedBlobs++;
        continue;
      }
      const bytes = await readResponseBytesWithLimit(blobRes, MAX_MIGRATED_BLOB_BYTES).catch(() => null);
      if (!bytes) {
        failedBlobs++;
        continue;
      }
      const mimeType = resolveBlobContentType(
        blobRes.headers.get("content-type"),
        declaredMimes.get(cid),
        bytes
      );
      const mediaKey = `pds-blobs/${cid}`;
      await runtime.media.put(mediaKey, bytes, { contentType: mimeType });
      await runtime.db.execute(
        `INSERT OR REPLACE INTO pds_blobs (cid, media_key, mime_type, size, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [cid, mediaKey, mimeType, bytes.byteLength, new Date().toISOString()]
      );
      importedBlobs++;
    }
    remainingBlobs = Math.max(0, missingCids.length - importedBlobs - failedBlobs);
  }

  const hasMoreBlobs = remainingBlobs > 0;

  // 3. Only migrate preferences, index follows, link site posts and request PLC transfer email
  // once ALL blob batches succeed with zero failed downloads.
  let importedFollows = 0;
  let importedPreferences = 0;
  let contentSummary = {
    linkedPosts: 0,
    importedPosts: 0,
    importedReplies: 0,
    skippedDuplicates: 0,
    importedAvatar: false,
  };
  let plcTokenSent = false;
  let plcTokenError: string | undefined;

  if (!hasMoreBlobs && failedBlobs > 0) {
    plcTokenError = `${failedBlobs} media file${failedBlobs === 1 ? "" : "s"} could not be downloaded from your old PDS. Retry Step 1 before transferring your account.`;
  } else if (!hasMoreBlobs) {
    // Migrate private Bluesky preferences (pinned feeds, mutes, moderation settings) best-effort
    try {
      const prefsRes = await safePublicFetch(runtime, `${base}/xrpc/app.bsky.actor.getPreferences`, {
        headers: { authorization: `Bearer ${session.accessJwt}`, accept: "application/json" },
      });
      if (prefsRes.ok) {
        const prefsJson = (await prefsRes.json()) as { preferences?: unknown[] };
        if (Array.isArray(prefsJson.preferences)) {
          await runtime.db.execute(
            "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:preferences', ?, NULL)",
            [JSON.stringify(prefsJson.preferences)]
          );
          importedPreferences = prefsJson.preferences.length;
        }
      }
    } catch {
      // Non-fatal if old PDS does not expose preferences
    }

    importedFollows = await syncAtprotoFollowsFromRepo(runtime);
    if (options.importContent !== false) {
      contentSummary = await syncAtprotoRepoToSite(runtime, site, account);
    }

    if (options.requestPlc) {
      const plcRes = await safePublicFetch(runtime,
        `${base}/xrpc/com.atproto.identity.requestPlcOperationSignature`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${session.accessJwt}` },
        }
      );
      if (plcRes.ok) {
        plcTokenSent = true;
      } else {
        const errBody = await plcRes.text();
        plcTokenError =
          plcRes.status === 401 || /app password|privilege/i.test(errBody)
            ? "Bluesky requires your main account password (not an app password) to send the transfer confirmation email."
            : `Could not send transfer email (${plcRes.status}): ${errBody}`;
      }
    }
  }

  return {
    did: session.did,
    handle: migratedHandle.handle,
    ...(migratedHandle.changedFrom ? { handleChangedFrom: migratedHandle.changedFrom } : {}),
    oldPdsUrl: base,
    migrationSessionId,
    plcTokenSent,
    ...(plcTokenError ? { plcTokenError } : {}),
    importedBlocks: carSummary.importedBlocks,
    importedRecords: carSummary.importedRecords,
    importedBlobs,
    skippedMedia,
    ...(contentSummary.importedAvatar ? { importedAvatar: true } : {}),
    importedPreferences,
    totalBlobs: allBlobCids.length,
    remainingBlobs,
    failedBlobs,
    hasMoreBlobs,
    importedFollows,
    linkedPosts: contentSummary.linkedPosts,
    importedPosts: contentSummary.importedPosts,
    importedReplies: contentSummary.importedReplies,
    skippedDuplicates: contentSummary.skippedDuplicates,
  };
}

export async function requestBlueskyPlcToken(
  runtime: SumiRuntime,
  options: {
    migrationSessionId?: string;
    oldPdsUrl?: string;
    identifier?: string;
    password?: string;
    authFactorToken?: string;
    fallbackOrigin?: string;
  }
): Promise<{ sent: boolean; did: string }> {
  let base: string;
  let accessJwt: string;
  let did: string;

  if (options.migrationSessionId) {
    const stored = await loadMigrationSession(runtime, options.migrationSessionId);
    if (!stored) {
      throw new Error("Migration session expired. Sign in again in Step 1 to continue.");
    }
    base = stored.oldPdsUrl;
    accessJwt = stored.accessJwt;
    did = stored.did;
  } else {
    if (!options.identifier || !options.password) {
      throw new Error("identifier and password are required.");
    }
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? options.fallbackOrigin ?? "");
    base = await resolveOldPdsUrl(runtime, options.identifier, options.oldPdsUrl, site.url || options.fallbackOrigin);
    const session = await loginOldPds(
      runtime,
      base,
      options.identifier,
      options.password,
      options.authFactorToken
    );
    accessJwt = session.accessJwt;
    did = session.did;
  }

  const res = await safePublicFetch(runtime,
    `${base}/xrpc/com.atproto.identity.requestPlcOperationSignature`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${accessJwt}` },
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    if (res.status === 401 || /app password|privilege/i.test(errText)) {
      throw new Error(
        "Bluesky requires your main account password (not an app password) to send the transfer confirmation email."
      );
    }
    throw new Error(`Could not request PLC confirmation token (${res.status}): ${errText}`);
  }
  return { sent: true, did };
}

export async function completeBlueskyPlcCutover(
  runtime: SumiRuntime,
  options: {
    migrationSessionId?: string;
    oldPdsUrl?: string;
    identifier?: string;
    password?: string;
    authFactorToken?: string;
    plcToken: string;
    fallbackOrigin: string;
  }
): Promise<{ did: string; activated: boolean }> {
  let base: string;
  let accessJwt: string;
  let did: string;

  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? options.fallbackOrigin);

  if (options.migrationSessionId) {
    const stored = await loadMigrationSession(runtime, options.migrationSessionId);
    if (!stored) {
      throw new Error("Migration session expired. Sign in again in Step 1 to continue.");
    }
    base = stored.oldPdsUrl;
    accessJwt = stored.accessJwt;
    did = stored.did;
  } else {
    if (!options.identifier || !options.password) {
      throw new Error("identifier and password are required.");
    }
    base = await resolveOldPdsUrl(runtime, options.identifier, options.oldPdsUrl, site.url || options.fallbackOrigin);
    const session = await loginOldPds(
      runtime,
      base,
      options.identifier,
      options.password,
      options.authFactorToken
    );
    accessJwt = session.accessJwt;
    did = session.did;
  }

  const account = await ensurePdsAccount(runtime.db, site, options.fallbackOrigin);

  // Guard: PLC directory cutover only applies to did:plc accounts
  if (!did.startsWith("did:plc:")) {
    throw new Error(
      "Automatic PLC transfer only applies to did:plc accounts. For did:web accounts, update /.well-known/did.json on your domain directly."
    );
  }

  // Guard: refuse to transfer a DID before its repository has actually been imported into Sumi
  if (account.did !== did || !account.commitCid) {
    throw new Error("Import your Bluesky account in Step 1 before completing the transfer.");
  }

  const signingKey = await importP256SigningKey(account.signingKeyJwk);
  const signingDidKey = await signingKey.exportPublicKey("did");
  const rotationDidKey = account.rotationKeyJwk
    ? await (await importP256SigningKey(account.rotationKeyJwk)).exportPublicKey("did")
    : signingDidKey;

  // Preserve any existing PLC rotation keys (as lower-priority fallback keys, capped at 5)
  // so the user never loses account recovery keys during migration.
  let existingRotationKeys: string[] = [];
  let existingAlsoKnownAs: string[] = [];
  try {
    const plcDataRes = await runtime.fetch(`https://plc.directory/${encodeURIComponent(did)}/data`, {
      headers: { accept: "application/json" },
    });
    if (plcDataRes.ok) {
      const plcData = (await plcDataRes.json()) as {
        rotationKeys?: string[];
        alsoKnownAs?: string[];
      };
      if (Array.isArray(plcData.rotationKeys)) {
        existingRotationKeys = plcData.rotationKeys.filter((k): k is string => typeof k === "string" && k.length > 0);
      }
      if (Array.isArray(plcData.alsoKnownAs)) {
        existingAlsoKnownAs = plcData.alsoKnownAs.filter((a): a is string => typeof a === "string" && a.length > 0);
      }
    }
  } catch {
    // Proceed with Sumi's rotation key if plc.directory/data is unavailable
  }

  const rotationKeys = [
    rotationDidKey,
    ...existingRotationKeys.filter((k) => k !== rotationDidKey),
  ].slice(0, 5);
  // Ensure the new custom-domain handle is primary and strip stale *.bsky.social aliases
  // (Bluesky stops resolving *.bsky.social once the DID moves off Bluesky's PDS).
  const primaryAlias = `at://${account.handle}`;
  const nonBskyAliases = existingAlsoKnownAs.filter((a) => {
    const h = a.replace(/^at:\/\//i, "");
    return a !== primaryAlias && !isBlueskyManagedHandle(h);
  });
  const alsoKnownAs = [primaryAlias, ...nonBskyAliases];

  const signRes = await safePublicFetch(runtime, `${base}/xrpc/com.atproto.identity.signPlcOperation`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessJwt}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      token: options.plcToken.trim(),
      rotationKeys,
      alsoKnownAs,
      verificationMethods: { atproto: signingDidKey },
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: (site.url || options.fallbackOrigin).replace(/\/+$/, ""),
        },
      },
    }),
  });
  if (!signRes.ok) {
    throw new Error(`Old PDS failed to sign PLC operation (${signRes.status}): ${await signRes.text()}`);
  }
  const { operation } = (await signRes.json()) as { operation: Record<string, unknown> };

  // Invite the relay to subscribe BEFORE cutover so its firehose WebSocket is
  // already open when we broadcast #identity, #account (active: true) and #sync.
  await requestRelayCrawlNow(runtime, site);

  // Submit signed PLC operation to plc.directory
  const plcRes = await runtime.fetch(`https://plc.directory/${encodeURIComponent(did)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(operation),
  });
  if (!plcRes.ok) {
    throw new Error(`plc.directory rejected operation (${plcRes.status}): ${await plcRes.text()}`);
  }

  // Activate on Sumi, deactivate on the old PDS, and THEN broadcast
  // #identity/#account(active:true)/#sync (plus follow-up jobs at +10s/+45s)
  // so our activation always wins after the old PDS emits deactivated and
  // reaches relays that finish connecting after requestCrawl.
  await runtime.db.batch([
    ...embeddedPdsActivityStatements("active"),
    {
      sql: "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:announced_v2', 'true', NULL)",
      params: [],
    },
  ]);

  await safePublicFetch(runtime, `${base}/xrpc/com.atproto.server.deactivateAccount`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessJwt}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  }).catch(() => {});

  // Clean up the temporary migration session once cutover has succeeded
  if (options.migrationSessionId) {
    await deleteChallenge(runtime.db, options.migrationSessionId).catch(() => {});
  }

  // Apply the Sumi site's display name, bio and avatar to the migrated PDS profile
  // so the website details take over immediately upon activation.
  try {
    const freshSite = await getSiteSettings(runtime.db, site.url || options.fallbackOrigin);
    await syncPdsProfileFromSite(runtime, freshSite, { fallbackOrigin: options.fallbackOrigin });
  } catch {
    // Non-fatal: cutover already succeeded
  }
  // Bluesky accounts followed from Sumi during the migration join the now-live repo
  await writePendingAtprotoFollows(runtime, site, options.fallbackOrigin).catch(() => {});

  const refreshedAccount = await ensurePdsAccount(runtime.db, site, options.fallbackOrigin);
  await announcePdsAccountToRelay(runtime, site, refreshedAccount, { scheduleFollowUp: true });

  return { did, activated: true };
}

export async function handleMigrateBlueskyImportApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const body = (await c.req.json()) as {
    migrationSessionId?: string;
    oldPdsUrl?: string;
    identifier?: string;
    password?: string;
    authFactorToken?: string;
    importContent?: boolean;
    requestPlc?: boolean;
    maxBlobsPerBatch?: number;
    allowSkipMedia?: boolean;
  };
  if (!body.migrationSessionId && (!body.identifier || !body.password)) {
    return c.json({ error: "invalid_request", message: "Handle (or email) and password are required." }, 400);
  }
  try {
    const summary = await migrateFromBlueskyPds(runtime, {
      migrationSessionId: body.migrationSessionId?.trim() || undefined,
      oldPdsUrl: body.oldPdsUrl?.trim() || undefined,
      identifier: body.identifier?.trim() || undefined,
      password: body.password?.trim() || undefined,
      authFactorToken: body.authFactorToken?.trim() || undefined,
      importContent: body.importContent !== false,
      requestPlc: Boolean(body.requestPlc),
      maxBlobsPerBatch: typeof body.maxBlobsPerBatch === "number" ? body.maxBlobsPerBatch : undefined,
      allowSkipMedia: Boolean(body.allowSkipMedia),
      fallbackOrigin: origin,
    });
    return c.json(summary);
  } catch (err) {
    if (err instanceof BlueskyAuthFactorRequiredError) {
      return c.json({ error: "auth_factor_required", message: err.message }, 401);
    }
    if (err instanceof MediaStorageConfirmationRequiredError) {
      return c.json({ error: "media_storage_confirmation_required", message: err.message }, 400);
    }
    return c.json({ error: "migration_failed", message: err instanceof Error ? err.message : String(err) }, 400);
  }
}

export async function handleMigrateBlueskyPlcRequestApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const body = (await c.req.json()) as {
    migrationSessionId?: string;
    oldPdsUrl?: string;
    identifier?: string;
    password?: string;
    authFactorToken?: string;
  };
  if (!body.migrationSessionId && (!body.identifier || !body.password)) {
    return c.json({ error: "invalid_request", message: "Sign in first or provide your handle and password." }, 400);
  }
  try {
    const result = await requestBlueskyPlcToken(runtime, {
      migrationSessionId: body.migrationSessionId?.trim() || undefined,
      oldPdsUrl: body.oldPdsUrl?.trim() || undefined,
      identifier: body.identifier?.trim() || undefined,
      password: body.password?.trim() || undefined,
      authFactorToken: body.authFactorToken?.trim() || undefined,
      fallbackOrigin: origin,
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof BlueskyAuthFactorRequiredError) {
      return c.json({ error: "auth_factor_required", message: err.message }, 401);
    }
    return c.json({ error: "plc_request_failed", message: err instanceof Error ? err.message : String(err) }, 400);
  }
}

export async function handleMigrateBlueskyPlcSubmitApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const body = (await c.req.json()) as {
    migrationSessionId?: string;
    oldPdsUrl?: string;
    identifier?: string;
    password?: string;
    authFactorToken?: string;
    plcToken?: string;
  };
  if (!body.plcToken?.trim()) {
    return c.json({ error: "invalid_request", message: "Enter the email confirmation code from Bluesky." }, 400);
  }
  if (!body.migrationSessionId && (!body.identifier || !body.password)) {
    return c.json({ error: "invalid_request", message: "Sign in first or provide your handle and password." }, 400);
  }
  try {
    const result = await completeBlueskyPlcCutover(runtime, {
      migrationSessionId: body.migrationSessionId?.trim() || undefined,
      oldPdsUrl: body.oldPdsUrl?.trim() || undefined,
      identifier: body.identifier?.trim() || undefined,
      password: body.password?.trim() || undefined,
      authFactorToken: body.authFactorToken?.trim() || undefined,
      plcToken: body.plcToken.trim(),
      fallbackOrigin: origin,
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof BlueskyAuthFactorRequiredError) {
      return c.json({ error: "auth_factor_required", message: err.message }, 401);
    }
    return c.json({ error: "plc_submit_failed", message: err instanceof Error ? err.message : String(err) }, 400);
  }
}
