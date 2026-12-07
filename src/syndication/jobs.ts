import type { SumiRuntime } from "../ports/index.js";
import type { AppContext } from "../core/context.js";
import { getPostById, mergePostSyndication } from "../db/posts.js";
import { getSiteSettings } from "../db/site.js";
import { enqueueJob } from "../db/jobs.js";
import { registerJobHandler, registerPostDeletedHook, registerPostPublishedHook } from "../jobs/runner.js";
import { deleteFromSyndicationTarget, syndicateToTarget, type SyndicationDeleteEntry } from "./providers.js";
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

let hooksRegistered = false;

function filterRedundantTargets(
  targets: string[],
  features: { activitypub?: boolean; atprotoPds?: boolean }
): string[] {
  return targets.filter((raw) => {
    const provider = raw.trim().toLowerCase().split(":")[0];
    if (features.activitypub && provider === "mastodon") return false;
    if (features.atprotoPds && provider === "bluesky") return false;
    return true;
  });
}

export function registerSyndicationHooks(): void {
  if (hooksRegistered) return;
  hooksRegistered = true;

  registerPostPublishedHook(async (post, runtime) => {
    if ((post.kind !== "post" && post.kind !== "reply") || post.status !== "published") return;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");

    const rawExplicit = Array.isArray(post.meta.syndicateTo)
      ? post.meta.syndicateTo.map(String)
      : [];
    const hasExplicitTargets = rawExplicit.length > 0;
    const explicitTargets = rawExplicit.filter((t) => t !== "webmention");

    if (!site.features.syndication && explicitTargets.length === 0) return;

    let targets: string[] = [];
    if (post.kind === "reply") {
      if (hasExplicitTargets) {
        targets = explicitTargets;
      } else {
        const configured = site.syndicationConfig.targets ?? [];
        if (isBskyTargetUrl(post.inReplyTo)) {
          if (configured.includes("bluesky") && !site.features.atprotoPds) {
            targets = ["bluesky"];
          }
        } else if (isFlickrTargetUrl(post.inReplyTo)) {
          if (configured.includes("flickr")) {
            targets = ["flickr"];
          }
        } else if (post.inReplyTo) {
          // Route non-Bluesky social replies to Mastodon/Pixelfed if configured (and not already sent via AP)
          if (!site.features.activitypub) {
            if (configured.includes("mastodon")) targets.push("mastodon");
            if (configured.includes("pixelfed") && (post.photos.length > 0 || post.videos.length > 0)) {
              targets.push("pixelfed");
            }
          }
        }
      }
    } else {
      targets = explicitTargets.length > 0 ? explicitTargets : (site.syndicationConfig.targets ?? []);
    }

    targets = filterRedundantTargets(targets, site.features);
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
    const requestedTargets = filterRedundantTargets(
      Array.isArray(job.payload.targets)
        ? job.payload.targets.map(String)
        : (site.syndicationConfig.targets ?? []),
      site.features
    );

    const failures: string[] = [];

    for (const target of requestedTargets) {
      const existing = post.syndication[target];
      if (existing && (existing.status === "published" || existing.status === "skipped")) {
        continue;
      }
      try {
        const result = await syndicateToTarget(runtime, site, post, target);
        await mergePostSyndication(runtime.db, post.id, {
          [target]: {
            status: result.status,
            id: result.id,
            url: result.url,
            publishedAt: new Date().toISOString(),
            ...(result.reason ? { error: result.reason } : {}),
          },
        });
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
    { postId: post.id, targets },
    { maxAttempts: 4, alarms: runtime.alarms }
  );
  return c.json({ queued: true, jobId: job.id, targets }, 202);
}
