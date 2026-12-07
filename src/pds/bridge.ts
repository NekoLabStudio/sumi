import type { SumiRuntime } from "../ports/index.js";
import type { PostRecord } from "../db/posts.js";
import { getSiteSettings } from "../db/site.js";
import { registerPostDeletedHook, registerPostPublishedHook } from "../jobs/runner.js";
import { inferMimeType } from "../media/dimensions.js";
import {
  canonicalPostUrl,
  extractBlueskyFacets,
  formatSyndicationText,
  htmlToPlainText,
} from "../syndication/text.js";
import { isBskyTargetUrl, resolveBskyReplyRefs } from "../syndication/reply-resolver.js";
import { ensurePdsAccount } from "./keys.js";
import { uploadPdsBlob } from "./blobs.js";
import { prepareSyndicationImage } from "../syndication/media.js";
import { readResponseBytesWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import { applyRepoWrites, registerPdsRelayJob, type RepoWriteOp } from "./repo.js";

async function readStream(body: ReadableStream<Uint8Array> | Uint8Array): Promise<Uint8Array> {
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
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function loadLocalMediaForBlob(
  runtime: SumiRuntime,
  siteUrl: string,
  assetUrl: string
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  try {
    const abs = assetUrl.startsWith("http") ? assetUrl : canonicalPostUrl(siteUrl, assetUrl);
    const key = decodeURIComponent(new URL(abs).pathname.replace(/^\/+/, ""));
    if (runtime.media && key.startsWith("media/")) {
      const obj = await runtime.media.get(key);
      if (obj) {
        return { bytes: await readStream(obj.body), mimeType: obj.contentType };
      }
    }
    const res = await safePublicFetch(runtime, abs, {}, { timeoutMs: 15_000, maxRedirects: 3 });
    if (!res.ok) return null;
    const bytes = await readResponseBytesWithLimit(res, 10 * 1024 * 1024);
    return {
      bytes,
      mimeType: res.headers.get("content-type") || inferMimeType(key),
    };
  } catch {
    return null;
  }
}

export async function publishPostToEmbeddedPds(
  runtime: SumiRuntime,
  post: PostRecord
): Promise<void> {
  if ((post.kind !== "post" && post.kind !== "reply") || post.status !== "published") return;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
  if (!site.features.atprotoPds || !site.url) return;

  // Replies only publish to the embedded PDS when targeting a Bluesky / ATProto post
  if (post.kind === "reply" && !isBskyTargetUrl(post.inReplyTo) && !post.replyTarget?.uri) {
    return;
  }

  const account = await ensurePdsAccount(runtime.db, site, site.url);
  if (!account.active) return;

  const canonicalUrl = canonicalPostUrl(site.url, post.urlPath);
  const createdAt = post.publishedAt ?? post.updatedAt ?? new Date().toISOString();
  const writes: RepoWriteOp[] = [];

  // Look up existing rkeys if this post was already published to the PDS
  const existingRows = await runtime.db.query<{ collection: string; rkey: string }>(
    "SELECT collection, rkey FROM pds_records WHERE post_id = ?",
    [post.id]
  );
  const existingByCollection = new Map<string, string>();
  for (const row of existingRows) {
    existingByCollection.set(row.collection, row.rkey);
  }

  // 1. app.bsky.feed.post:
  //    - For titled long-form articles: just the title and canonical link (with UTF-8 link facet).
  //    - For untitled notes/photos/videos: full text + uploaded media blobs.
  if (site.pdsConfig.publishBskyPost) {
    const text = formatSyndicationText(post, canonicalUrl, { maxLength: 300 });
    const facets = extractBlueskyFacets(text);
    let embed: Record<string, unknown> | undefined;

    if (!post.title && runtime.media) {
      if (post.videos.length > 0) {
        const video = post.videos[0]!;
        const loaded = await loadLocalMediaForBlob(runtime, site.url, video.url);
        if (loaded) {
          const blob = await uploadPdsBlob(runtime, loaded.bytes, loaded.mimeType);
          embed = {
            $type: "app.bsky.embed.video",
            video: blob,
            ...(video.alt ? { alt: video.alt } : {}),
          };
        }
      } else if (post.photos.length > 0) {
        const images: Array<{
          image: unknown;
          alt: string;
          aspectRatio?: { width: number; height: number };
        }> = [];
        for (const photo of post.photos.slice(0, 4)) {
          const loaded = await loadLocalMediaForBlob(runtime, site.url, photo.url);
          if (!loaded) continue;
          const prepared = await prepareSyndicationImage(
            runtime,
            {
              bytes: loaded.bytes,
              contentType: loaded.mimeType,
              filename: photo.url.split("/").pop() || "photo.jpg",
              absoluteUrl: photo.url.startsWith("http") ? photo.url : canonicalPostUrl(site.url, photo.url),
            },
            "bluesky"
          );
          const blob = await uploadPdsBlob(runtime, prepared.bytes, prepared.contentType);
          images.push({
            image: blob,
            alt: photo.alt ?? "",
            ...(prepared.width && prepared.height
              ? { aspectRatio: { width: prepared.width, height: prepared.height } }
              : {}),
          });
        }
        if (images.length > 0) {
          embed = { $type: "app.bsky.embed.images", images };
        }
      }
    }

    let replyRef: { root: { uri: string; cid: string }; parent: { uri: string; cid: string } } | undefined;
    if (post.inReplyTo || post.replyTarget?.uri) {
      const resolved = await resolveBskyReplyRefs(
        runtime,
        post.inReplyTo ?? post.replyTarget?.uri ?? "",
        post.replyTarget
      );
      if (resolved) replyRef = resolved;
    }

    const existingRkey = existingByCollection.get("app.bsky.feed.post");
    writes.push({
      action: existingRkey ? "update" : "create",
      collection: "app.bsky.feed.post",
      rkey: existingRkey,
      postId: post.id,
      record: {
        $type: "app.bsky.feed.post",
        text,
        createdAt,
        ...(facets.length > 0 ? { facets } : {}),
        ...(embed ? { embed } : {}),
        ...(replyRef ? { reply: replyRef } : {}),
      },
    });
  }

  // 2. site.standard.document for titled long-form articles (never for replies)
  if (post.kind === "post" && site.pdsConfig.publishStandardDocument && post.title && post.title.trim()) {
    const existingRkey = existingByCollection.get("site.standard.document");
    const plainText = htmlToPlainText(post.html);
    const description = plainText.slice(0, 280);
    writes.push({
      action: existingRkey ? "update" : "create",
      collection: "site.standard.document",
      rkey: existingRkey,
      postId: post.id,
      record: {
        $type: "site.standard.document",
        site: site.url.replace(/\/+$/, ""),
        path: post.urlPath,
        title: post.title.trim(),
        description,
        textContent: plainText,
        publishedAt: createdAt,
        updatedAt: post.updatedAt,
        ...(post.categories.length > 0 ? { tags: post.categories } : {}),
      },
    });
  }

  if (writes.length > 0) {
    await applyRepoWrites(runtime, account, writes, site);
  }
}

export async function deletePostFromEmbeddedPds(
  runtime: SumiRuntime,
  post: PostRecord
): Promise<void> {
  if (post.kind !== "post" && post.kind !== "reply") return;
  const rows = await runtime.db.query<{ collection: string; rkey: string }>(
    "SELECT collection, rkey FROM pds_records WHERE post_id = ?",
    [post.id]
  );
  if (rows.length === 0) return;

  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
  if (!site.features.atprotoPds || !site.url) return;

  const account = await ensurePdsAccount(runtime.db, site, site.url);
  if (!account.active) return;

  const writes: RepoWriteOp[] = rows.map((row) => ({
    action: "delete",
    collection: row.collection,
    rkey: row.rkey,
  }));

  await applyRepoWrites(runtime, account, writes, site);
}

let pdsHooksRegistered = false;

export function registerPdsHooks(): void {
  if (pdsHooksRegistered) return;
  pdsHooksRegistered = true;

  registerPdsRelayJob();

  registerPostPublishedHook(async (post, runtime) => {
    await publishPostToEmbeddedPds(runtime, post);
  });

  registerPostDeletedHook(async (post, runtime) => {
    await deletePostFromEmbeddedPds(runtime, post);
  });
}
