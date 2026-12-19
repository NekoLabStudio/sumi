import type { AppContext } from "../core/context.js";
import { getPostById, mergePostSyndication } from "../db/posts.js";
import { getSiteSettings, type SiteSettings } from "../db/site.js";
import type { SumiRuntime } from "../ports/index.js";
import { embeddedPdsCarriesBluesky } from "../pds/keys.js";
import { fediverseCarriesMastodon } from "../activitypub/moved.js";
import { enqueueJob } from "../db/jobs.js";
import { registerJobHandler, registerPostDeletedHook, registerPostPublishedHook } from "../jobs/runner.js";
import {
  deleteFromSyndicationTarget,
  fetchBufferPostOutcome,
  syndicateToTarget,
  type SyndicationDeleteEntry,
} from "./providers.js";
import { isBskyTargetUrl } from "./reply-resolver.js";

function isFlickrTargetUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "flickr.com" || host === "www.flickr.com" || host === "m.flickr.com" || host === "flic.kr";
  } catch {
    return false;
  }
}

export const SYNDICATE_POST_JOB = "syndicate:post";
export const SYNDICATION_DELETE_JOB = "syndicate:delete";
export const SYNDICATION_BUFFER_LINK_JOB = "syndicate:buffer-link";

/** Buffer sends a "share now" post within a minute or two; checks then space out (1, 2, 4... minutes, about four hours in all). */
const BUFFER_LINK_FIRST_CHECK_MS = 60_000;
const BUFFER_LINK_MAX_CHECKS = 8;

async function scheduleBufferLinkCheck(
  runtime: SumiRuntime,
  payload: { postId: string; target: string; bufferPostId: string },
  check: number
): Promise<void> {
  await enqueueJob(
    runtime.db,
    SYNDICATION_BUFFER_LINK_JOB,
    { ...payload, check },
    {
      runAt: new Date(Date.now() + BUFFER_LINK_FIRST_CHECK_MS * 2 ** check).toISOString(),
      maxAttempts: 4,
      alarms: runtime.alarms,
    }
  );
}

let hooksRegistered = false;

/**
 * Targets the site already reaches natively: Mastodon through ActivityPub and Bluesky through the
 * embedded PDS, but only while those accounts haven't moved elsewhere (cross-posting takes over then).
 */
async function filterRedundantTargets(runtime: SumiRuntime, site: SiteSettings, targets: string[]): Promise<string[]> {
  const blueskyIsNative = await embeddedPdsCarriesBluesky(runtime.db, site.features.atprotoPds);
  const mastodonIsNative = await fediverseCarriesMastodon(runtime.db, site.features.activitypub);
  return targets.filter((raw) => {
    const provider = raw.trim().toLowerCase().split(":")[0];
    if (mastodonIsNative && provider === "mastodon") return false;
    if (blueskyIsNative && provider === "bluesky") return false;
    return true;
  });
}

export function registerSyndicationHooks(): void {
  if (hooksRegistered) return;
  hooksRegistered = true;

  registerPostPublishedHook(async (post, runtime, change) => {
    // Edits never cross-post; "Share now" (handleTriggerSyndicationApi) covers sharing an existing post
    if (!change.firstPublish) return;
    if ((post.kind !== "post" && post.kind !== "reply") || post.status !== "published") return;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");

    const rawExplicit = Array.isArray(post.meta.syndicateTo)
      ? post.meta.syndicateTo.map(String)
      : [];
    const hasExplicitTargets = Array.isArray(post.meta.syndicateTo);
    const explicitTargets = rawExplicit.filter((t) => t !== "webmention");

    if (!site.features.syndication && explicitTargets.length === 0) return;

    let targets: string[] = [];
    if (post.kind === "reply") {
      if (hasExplicitTargets) {
        targets = explicitTargets;
      } else {
        const configured = site.syndicationConfig.targets ?? [];
        if (isBskyTargetUrl(post.inReplyTo)) {
          if (configured.includes("bluesky")) {
            targets = ["bluesky"];
          }
        } else if (isFlickrTargetUrl(post.inReplyTo)) {
          if (configured.includes("flickr")) {
            targets = ["flickr"];
          }
        } else if (post.inReplyTo) {
          // Route non-Bluesky social replies to Mastodon/Pixelfed if configured (and not already sent via AP)
          if (!(await fediverseCarriesMastodon(runtime.db, site.features.activitypub))) {
            if (configured.includes("mastodon")) targets.push("mastodon");
            if (configured.includes("pixelfed") && (post.photos.length > 0 || post.videos.length > 0)) {
              targets.push("pixelfed");
            }
          }
        }
      }
    } else {
      targets = hasExplicitTargets ? explicitTargets : (site.syndicationConfig.targets ?? []);
    }

    targets = await filterRedundantTargets(runtime, site, targets);
    if (targets.length === 0) return;

    await enqueueJob(
      runtime.db,
      SYNDICATE_POST_JOB,
      { postId: post.id, targets },
      { maxAttempts: 4, alarms: runtime.alarms }
    );
  });

  registerJobHandler(SYNDICATE_POST_JOB, async (job, runtime) => {
    const postId = typeof job.payload.postId === "string" ? job.payload.postId : "";
    if (!postId) return;
    const post = await getPostById(runtime.db, postId);
    if (!post || post.status !== "published") return;

    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    const requestedTargets = await filterRedundantTargets(
      runtime,
      site,
      Array.isArray(job.payload.targets)
        ? job.payload.targets.map(String)
        : (site.syndicationConfig.targets ?? [])
    );

    const failures: string[] = [];
    // "Share now" retries skips too, since some (such as a reconnect being needed) can clear up
    const retrySkipped = job.payload.retrySkipped === true;

    for (const target of new Set(requestedTargets)) {
      const existing = post.syndication[target];
      if (existing?.status === "published" || (existing?.status === "skipped" && !retrySkipped)) {
        continue;
      }
      try {
        const result = await syndicateToTarget(runtime, site, post, target);
        const saved = await mergePostSyndication(runtime.db, post.id, {
          [target]: {
            status: result.status,
            ...(target.startsWith("buffer:") && result.id && !result.url ? { awaitingDelivery: true } : {}),
            id: result.id,
            url: result.url,
            publishedAt: new Date().toISOString(),
            ...(result.reason ? { error: result.reason } : {}),
          },
        });
        // Deleted while this was being shared: the delete step never saw this copy, so take it down too
        if (!saved) {
          if (result.status === "published" && (result.id || result.url)) {
            const entries: SyndicationDeleteEntry[] = [{ target, id: result.id, url: result.url, postKind: post.kind }];
            await enqueueJob(runtime.db, SYNDICATION_DELETE_JOB, { postId: post.id, entries }, { maxAttempts: 4, alarms: runtime.alarms });
          }
          return;
        }
        if (target.startsWith("buffer:") && result.status === "published" && result.id && !result.url) {
          // Buffer already owns the post. A polling failure must never cause a second share.
          try {
            await scheduleBufferLinkCheck(runtime, { postId: post.id, target, bufferPostId: result.id }, 0);
          } catch {
            // The delivery endpoint reports an unconfirmed outcome when no check is queued.
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push(`${target}: ${message}`);
        await mergePostSyndication(runtime.db, post.id, {
          [target]: {
            status: "failed",
            error: message,
          },
        });
      }
    }

    if (failures.length > 0) {
      throw new Error(failures.join(" | "));
    }
  });

  // Fills in where a Buffer cross-post ended up once Buffer has sent it, or records Buffer's failure
  registerJobHandler(SYNDICATION_BUFFER_LINK_JOB, async (job, runtime) => {
    const postId = typeof job.payload.postId === "string" ? job.payload.postId : "";
    const target = typeof job.payload.target === "string" ? job.payload.target : "";
    const bufferPostId = typeof job.payload.bufferPostId === "string" ? job.payload.bufferPostId : "";
    if (!postId || !target || !bufferPostId) return;
    const post = await getPostById(runtime.db, postId);
    const entry = post?.syndication[target];
    if (!post || post.status === "deleted" || !entry || entry.id !== bufferPostId || entry.url) return;

    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    const outcome = await fetchBufferPostOutcome(runtime, site, bufferPostId);
    if (outcome.status === "sent") {
      await mergePostSyndication(runtime.db, post.id, { [target]: { ...entry, awaitingDelivery: false, url: outcome.url } });
      return;
    }
    if (outcome.status === "error") {
      await mergePostSyndication(runtime.db, post.id, {
        [target]: { ...entry, awaitingDelivery: false, status: "failed", error: outcome.error ?? "Buffer couldn't send this post." },
      });
      return;
    }
    // Not sent yet is not a failure: look again later, and stop quietly if Buffer never sends it
    const check = typeof job.payload.check === "number" ? job.payload.check + 1 : 1;
    if (check < BUFFER_LINK_MAX_CHECKS) await scheduleBufferLinkCheck(runtime, { postId, target, bufferPostId }, check);
  });

  registerPostDeletedHook(async (post, runtime) => {
    if (post.kind !== "post" && post.kind !== "reply") return;
    const entries: SyndicationDeleteEntry[] = [];
    for (const [target, info] of Object.entries(post.syndication)) {
      if (info?.status !== "published") continue;
      if (!info.id && !info.url) continue;
      entries.push({
        target,
        id: info.id,
        url: info.url,
        postKind: post.kind,
      });
    }
    if (entries.length === 0) return;

    await enqueueJob(
      runtime.db,
      SYNDICATION_DELETE_JOB,
      { postId: post.id, entries },
      { maxAttempts: 4, alarms: runtime.alarms }
    );
  });

  registerJobHandler(SYNDICATION_DELETE_JOB, async (job, runtime) => {
    const rawEntries = Array.isArray(job.payload.entries)
      ? (job.payload.entries as SyndicationDeleteEntry[])
      : [];
    if (rawEntries.length === 0) return;

    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    const failures: string[] = [];

    for (const entry of rawEntries) {
      if (!entry || typeof entry.target !== "string") continue;
      try {
        await deleteFromSyndicationTarget(runtime, site, entry);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push(`${entry.target}: ${message}`);
      }
    }

    if (failures.length > 0) {
      throw new Error(failures.join(" | "));
    }
  });
}

export async function handleTriggerSyndicationApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const post = await getPostById(runtime.db, id);
  if (!post) return c.json({ error: "not_found" }, 404);

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  let body: { targets?: string[] } = {};
  try {
    body = (await c.req.json()) as { targets?: string[] };
  } catch {
    body = {};
  }
  const targets =
    Array.isArray(body.targets) && body.targets.length > 0
      ? body.targets
      : (site.syndicationConfig.targets ?? []);

  const job = await enqueueJob(
    runtime.db,
    SYNDICATE_POST_JOB,
    { postId: post.id, targets, retrySkipped: true },
    { maxAttempts: 4, alarms: runtime.alarms }
  );
  return c.json({ queued: true, jobId: job.id, targets }, 202);
}
