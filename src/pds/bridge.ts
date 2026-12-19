import { isMediaPost } from "../syndication/presentation.js";
import { blueskyPresentation } from "../syndication/bluesky-presentation.js";
import type { SumiRuntime } from "../ports/index.js";
import { getPostById, type PostRecord } from "../db/posts.js";
import { effectiveSiteAuthor, getSiteSettings, type SiteSettings } from "../db/site.js";
import { registerJobHandler, registerPostDeletedHook, registerPostPublishedHook } from "../jobs/runner.js";
import { enqueueJob } from "../db/jobs.js";
import { inferMimeType } from "../media/dimensions.js";
import {
  canonicalPostUrl,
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

const PDS_SYNCED_AVATAR_URL_KEY = "pds:synced_avatar_url";

function stableJsonEqual(a: Record<string, unknown> | null, b: Record<string, unknown>): boolean {
  if (!a) return false;
  const sortKeys = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(sortKeys);
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        const v = (val as Record<string, unknown>)[k];
        if (v !== undefined) out[k] = sortKeys(v);
      }
      return out;
    }
    return val;
  };
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

/**
 * Syncs the site's identity (display name, description/bio and avatar) into
 * `app.bsky.actor.profile/self` and `site.standard.publication/self` on the
 * embedded ATProto PDS. Preserves Bluesky-only fields (banner, pinnedPost,
 * labels, createdAt) and only writes a repo commit when something changed.
 */
export async function syncPdsProfileFromSite(
  runtime: SumiRuntime,
  site: SiteSettings,
  options: { fallbackOrigin?: string } = {}
): Promise<boolean> {
  if (!site.features.atprotoPds) return false;
  const siteUrl = (site.url || options.fallbackOrigin || runtime.config.siteUrl || "").replace(/\/+$/, "");
  if (!siteUrl) return false;

  const account = await ensurePdsAccount(runtime.db, site, siteUrl);
  if (!account.active) return false;

  const [existingProfileRow, existingPubRow, syncedAvatarRow] = await Promise.all([
    runtime.db.first<{ value_json: string }>(
      "SELECT value_json FROM pds_records WHERE collection = 'app.bsky.actor.profile' AND rkey = 'self'"
    ),
    runtime.db.first<{ value_json: string }>(
      "SELECT value_json FROM pds_records WHERE collection = 'site.standard.publication' AND rkey = 'self'"
    ),
    runtime.db.first<{ value: string }>(
      "SELECT value FROM kv_store WHERE key = ?",
      [PDS_SYNCED_AVATAR_URL_KEY]
    ),
  ]);

  let existingProfile: Record<string, unknown> | null = null;
  if (existingProfileRow?.value_json) {
    try {
      const parsed = JSON.parse(existingProfileRow.value_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingProfile = parsed as Record<string, unknown>;
      }
    } catch {
      existingProfile = null;
    }
  }

  let existingPub: Record<string, unknown> | null = null;
  if (existingPubRow?.value_json) {
    try {
      const parsed = JSON.parse(existingPubRow.value_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingPub = parsed as Record<string, unknown>;
      }
    } catch {
      existingPub = null;
    }
  }

  const nowIso = new Date().toISOString();
  const displayName = effectiveSiteAuthor(site).trim().slice(0, 64);
  const description = (site.description ?? "").trim().slice(0, 256);
  const siteAvatar = (site.avatar ?? "").trim();
  const previousSyncedAvatar = (syncedAvatarRow?.value ?? "").trim();

  const nextProfile: Record<string, unknown> = {
    ...(existingProfile ?? {}),
    $type: "app.bsky.actor.profile",
    displayName,
    createdAt:
      typeof existingProfile?.createdAt === "string" && existingProfile.createdAt
        ? existingProfile.createdAt
        : nowIso,
  };
  if (description) {
    nextProfile.description = description;
  } else {
    delete nextProfile.description;
  }

  let nextSyncedAvatarValue: string | null = null;
  if (siteAvatar) {
    const needsAvatarUpload = !existingProfile?.avatar || previousSyncedAvatar !== siteAvatar;
    if (needsAvatarUpload) {
      const loaded = await loadLocalMediaForBlob(runtime, siteUrl, siteAvatar);
      if (loaded) {
        const prepared = await prepareSyndicationImage(
          runtime,
          {
            bytes: loaded.bytes,
            contentType: loaded.mimeType,
            filename: siteAvatar.split("/").pop() || "avatar.jpg",
            absoluteUrl: canonicalPostUrl(siteUrl, siteAvatar),
          },
          "bluesky"
        );
        const blob = await uploadPdsBlob(runtime, prepared.bytes, prepared.contentType);
        nextProfile.avatar = blob;
        nextSyncedAvatarValue = siteAvatar;
      }
    }
  } else if (previousSyncedAvatar) {
    delete nextProfile.avatar;
    nextSyncedAvatarValue = "";
  }

  const writes: RepoWriteOp[] = [];
  if (!stableJsonEqual(existingProfile, nextProfile)) {
    writes.push({
      action: existingProfile ? "update" : "create",
      collection: "app.bsky.actor.profile",
      rkey: "self",
      record: nextProfile,
    });
  }

  const pubName = (site.title || effectiveSiteAuthor(site)).trim();
  const nextPub: Record<string, unknown> = {
    ...(existingPub ?? {}),
    $type: "site.standard.publication",
    url: siteUrl,
    name: pubName,
    ...(description ? { description } : {}),
  };
  if (!description) {
    delete nextPub.description;
  }

  if (!stableJsonEqual(existingPub, nextPub)) {
    writes.push({
      action: existingPub ? "update" : "create",
      collection: "site.standard.publication",
      rkey: "self",
      record: nextPub,
    });
  }

  if (writes.length > 0) {
    await applyRepoWrites(runtime, account, writes, site);
  }

  if (nextSyncedAvatarValue !== null) {
    await runtime.db.execute(
      "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, NULL)",
      [PDS_SYNCED_AVATAR_URL_KEY, nextSyncedAvatarValue]
    );
  }

  return writes.length > 0;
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
    let embed: Record<string, unknown> | undefined;

    if (isMediaPost(post) && runtime.media) {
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
    if (isBskyTargetUrl(post.inReplyTo) || post.replyTarget?.uri) {
      const resolved = await resolveBskyReplyRefs(
        runtime,
        post.inReplyTo ?? post.replyTarget?.uri ?? "",
        post.replyTarget
      );
      // A reply whose parent is gone would read as a standalone post, so it isn't published
      if (!resolved) return;
      replyRef = resolved;
    }

    const { text, facets, attachment } = await blueskyPresentation(runtime, post, canonicalUrl, embed);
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
        ...(attachment ? { embed: attachment } : {}),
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

export const PDS_PUBLISH_POST_JOB = "pds:publish_post";

export function registerPdsHooks(): void {
  if (pdsHooksRegistered) return;
  pdsHooksRegistered = true;

  registerPdsRelayJob();

  // Publish straight away so the post shows on Bluesky at once; a failure (such as a reply's
  // parent not loading) is retried as a job instead of being lost
  registerPostPublishedHook(async (post, runtime) => {
    try {
      await publishPostToEmbeddedPds(runtime, post);
    } catch {
      await enqueueJob(runtime.db, PDS_PUBLISH_POST_JOB, { postId: post.id }, { maxAttempts: 4, alarms: runtime.alarms });
    }
  });

  registerJobHandler(PDS_PUBLISH_POST_JOB, async (job, runtime) => {
    const postId = typeof job.payload.postId === "string" ? job.payload.postId : "";
    const post = postId ? await getPostById(runtime.db, postId) : null;
    if (post) await publishPostToEmbeddedPds(runtime, post);
  });

  registerPostDeletedHook(async (post, runtime) => {
    await deletePostFromEmbeddedPds(runtime, post);
  });
}
