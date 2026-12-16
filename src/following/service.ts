import { registerJobHandler } from "../jobs/runner.js";
import { hasWebsiteFeed } from "./presentation.js";
import { CLEANUP_WEBSITE_FOLLOW, storeWebsites } from "./websites.js";
import { listReaderLenses } from "./lenses.js";
import { readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import type { SumiRuntime } from "../ports/index.js";
import { getSiteSettings, type SiteSettings } from "../db/site.js";
import { ensurePdsAccount, type PdsAccount } from "../pds/keys.js";
import { applyRepoWrites } from "../pds/repo.js";
import { prepareActivityPubFollow, sendActivityPubUndoFollow } from "../activitypub/federation.js";
import {
  deleteFollowingById,
  findFollowingByUrl,
  getFollowingById,
  getFollowingByTarget,
  listFollowing,
  normalizeMatchUrl,
  upsertFollowing,
  type FollowingRecord,
  type FollowingRole,
  type FollowingSource,
} from "./db.js";
import {
  discoverFollowTargets,
  type DiscoveredActivityPubTarget,
  type DiscoveredAtprotoTarget,
  type DiscoveredFollowTarget,
} from "./discover.js";

export interface FollowRequestInput {
  kind?: "activitypub" | "atproto" | "rss";
  role?: FollowingRole;
  url?: string;
  feedUrl?: string;
  postUrls?: string[];
  handle?: string;
  actorUri?: string;
  did?: string;
  displayName?: string;
  source?: FollowingSource;
}

/** The repo's follow record for `did`, reusing one already there (from an imported repo, say). */
async function writeAtprotoFollowRecord(
  runtime: SumiRuntime,
  site: SiteSettings,
  account: PdsAccount,
  did: string
): Promise<{ rkey: string | null; reused: boolean }> {
  const existingRecs = await runtime.db.query<{ rkey: string; value_json: string }>(
    "SELECT rkey, value_json FROM pds_records WHERE collection = 'app.bsky.graph.follow'"
  );
  for (const row of existingRecs) {
    try {
      if ((JSON.parse(row.value_json) as { subject?: string }).subject === did) return { rkey: row.rkey, reused: true };
    } catch {
      // ignore
    }
  }
  const commit = await applyRepoWrites(
    runtime,
    account,
    [
      {
        action: "create",
        collection: "app.bsky.graph.follow",
        record: { $type: "app.bsky.graph.follow", subject: did, createdAt: new Date().toISOString() },
      },
    ],
    site
  );
  return { rkey: commit.results[0]?.rkey ?? null, reused: false };
}

/**
 * Writes the follow records for Bluesky accounts followed while the embedded
 * PDS wasn't live yet (before a migration's cutover). Call once it goes live.
 */
export async function writePendingAtprotoFollows(runtime: SumiRuntime, site: SiteSettings, fallbackOrigin: string): Promise<number> {
  if (!site.features.atprotoPds) return 0;
  const account = await ensurePdsAccount(runtime.db, site, fallbackOrigin);
  if (!account.active) return 0;
  const pending = (await listFollowing(runtime.db, { kind: "atproto" })).filter((f) => !f.rkey && f.status === "active");
  for (const follow of pending) {
    const { rkey, reused } = await writeAtprotoFollowRecord(runtime, site, account, follow.targetId);
    if (reused) await runtime.db.execute("DELETE FROM website_discovery WHERE actor_id = ?", [follow.id]);
    if (rkey) await upsertFollowing(runtime.db, { kind: "atproto", targetId: follow.targetId, rkey, status: follow.status, source: follow.source });
  }
  return pending.length;
}

async function applyAtprotoFollow(
  runtime: SumiRuntime,
  site: SiteSettings,
  target: DiscoveredAtprotoTarget,
  fallbackOrigin: string,
  source: FollowingSource,
  displayNameOverride?: string
): Promise<{ record: FollowingRecord; created: boolean; reused: boolean }> {
  const existing = await getFollowingByTarget(runtime.db, "atproto", target.targetId);
  const account = await ensurePdsAccount(runtime.db, site, fallbackOrigin);

  let rkey = existing?.rkey ?? null;
  let reused = false;
  if (!rkey && account.active) {
    ({ rkey, reused } = await writeAtprotoFollowRecord(runtime, site, account, target.targetId));
  }

  const result = await upsertFollowing(runtime.db, {
    kind: "atproto",
    targetId: target.targetId,
    handle: target.handle,
    displayName: displayNameOverride?.trim() || target.displayName,
    profileUrl: target.profileUrl,
    siteUrl: target.siteUrl,
    feedUrl: target.feedUrl,
    rkey,
    status: "active",
    source,
  });
  return { ...result, reused };
}

async function applyActivityPubFollow(
  runtime: SumiRuntime,
  site: SiteSettings,
  target: DiscoveredActivityPubTarget,
  fallbackOrigin: string,
  source: FollowingSource,
  displayNameOverride?: string
): Promise<{ record: FollowingRecord; created: boolean }> {
  const existing = await getFollowingByTarget(runtime.db, "activitypub", target.targetId);
  const follow = !existing || existing.status === "rejected"
    ? await prepareActivityPubFollow(runtime, site,
        { actorUri: target.targetId, inboxUri: target.inboxUri }, fallbackOrigin)
    : null;
  const result = await upsertFollowing(runtime.db, {
    kind: "activitypub",
    targetId: target.targetId,
    handle: target.handle,
    displayName: displayNameOverride?.trim() || target.displayName,
    profileUrl: target.profileUrl,
    siteUrl: target.siteUrl,
    feedUrl: target.feedUrl,
    inboxUri: target.inboxUri,
    activityId: follow?.activityId,
    status: follow ? "pending" : undefined,
    source,
  });
  if (!follow) return result;
  try {
    await follow.send();
  } catch (error) {
    // Only undo this attempt if no response or newer request superseded it.
    const condition = "WHERE id = ? AND activity_id = ? AND status = 'pending'";
    const args = [result.record.id, follow.activityId];
    if (result.created) {
      await runtime.db.execute("DELETE FROM following " + condition, args);
    } else {
      await runtime.db.execute("UPDATE following SET status = 'rejected', activity_id = ? " + condition,
        [existing?.activityId ?? null, ...args]);
    }
    throw error;
  }
  const current = await getFollowingById(runtime.db, result.record.id);
  return { record: current ?? result.record, created: result.created };
}

export async function retryPendingFollow(runtime: SumiRuntime, id: string, origin: string): Promise<boolean> {
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.activitypub) return false;
  const item = await getFollowingById(runtime.db, id);
  if (item?.kind !== "activitypub" || item.status !== "pending" || !item.inboxUri) return false;
  const follow = await prepareActivityPubFollow(runtime, site,
    { actorUri: item.targetId, inboxUri: item.inboxUri }, origin);
  const updated = await runtime.db.execute(
    `UPDATE following SET activity_id = ?, updated_at = ?
     WHERE id = ? AND status = 'pending' AND target_id = ? AND activity_id IS ?`,
    [follow.activityId, new Date().toISOString(), id, item.targetId, item.activityId]
  );
  if (!updated.changes) return false;
  try {
    await follow.send();
  } catch (error) {
    await runtime.db.execute("UPDATE following SET activity_id = ? WHERE id = ? AND activity_id = ? AND status = 'pending'",
      [item.activityId, id, follow.activityId]);
    throw error;
  }
  return true;
}

export async function followTarget(
  runtime: SumiRuntime,
  input: FollowRequestInput,
  fallbackOrigin: string
): Promise<{ items: FollowingRecord[]; created: number; discovered: number }> {
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? fallbackOrigin);
  const role: FollowingRole = input.role === "lens_only" ? "lens_only" : "standalone";
  const source: FollowingSource = input.source ?? "api";

  // Lens-only source feeds never trigger ActivityPub/ATProto discovery or reciprocity.
  // If a previously standalone feed was demoted to lens_only, undo its protocol follows cleanly.
  if (role === "lens_only") {
    const rawUrl = (input.feedUrl || input.url || "").trim();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      return { items: [], created: 0, discovered: 0 };
    }
    const feedUrl = input.feedUrl?.trim() || rawUrl;
    const blog = await getFollowingByTarget(runtime.db, "rss", feedUrl);
    if (blog) await unlinkWebsite(runtime, site, blog.id, fallbackOrigin);
    for (const prev of await findFollowingByUrl(runtime.db, feedUrl)) {
      if (prev.feedUrl !== feedUrl || prev.source !== "api") continue;
      if (!blog && prev.importDecision !== "website" && prev.kind !== "rss") {
        await undoSingleFollow(runtime, site, prev, fallbackOrigin);
      }
    }
    const siteUrl = input.url?.trim() || null;
    const res = await upsertFollowing(runtime.db, {
      kind: "rss",
      role: "lens_only",
      targetId: feedUrl,
      displayName: input.displayName?.trim() || null,
      profileUrl: siteUrl ?? feedUrl,
      siteUrl,
      feedUrl,
      status: "active",
      source,
    });
    return { items: [res.record], created: res.created ? 1 : 0, discovered: 1 };
  }

  const wantActivityPub = Boolean(site.features.activitypub);
  const wantAtproto = Boolean(site.features.atprotoPds);

  const targets: DiscoveredFollowTarget[] = await discoverFollowTargets(runtime, {
    kind: input.kind,
    url: input.url,
    feedUrl: input.feedUrl,
    postUrls: input.postUrls,
    handle: input.handle,
    actorUri: input.actorUri,
    did: input.did,
    displayName: input.displayName,
    wantActivityPub,
    wantAtproto,
  });

  // If promoting a previously lens_only RSS feed and protocol targets were discovered,
  // remove the old lens_only placeholder row so there are no duplicate rows for the same feed.
  const hasProtocolTargets = targets.some((t) => t.kind === "activitypub" || t.kind === "atproto");
  if (hasProtocolTargets && (input.feedUrl || input.url)) {
    const prior = [
      ...(input.url ? await findFollowingByUrl(runtime.db, input.url) : []),
      ...(input.feedUrl ? await findFollowingByUrl(runtime.db, input.feedUrl) : []),
    ];
    for (const row of prior) {
      if (row.kind === "rss" && row.role === "lens_only" && targets.some(t => t.feedUrl === row.feedUrl)) {
        await deleteFollowingById(runtime.db, row.id);
      }
    }
  }

  const explicitActor = input.kind || input.actorUri || input.did || input.handle?.replace(/^@/, "").includes("@")
    || (input.handle && !input.url && !input.feedUrl) || /^https?:\/\/bsky\.app\/profile\//i.test(input.url ?? input.feedUrl ?? "");
  const websiteCandidates: FollowingRecord[] = [];
  const createdProfiles = new Set<string>();
  const items: FollowingRecord[] = [];
  let created = 0;

  for (const target of targets) {
    if (target.kind === "atproto") {
      // A direct or imported account keeps its own subscription URL and name.
      // Use the discovery metadata only to create the separate website.
      if (!explicitActor && source === "api" && target.feedUrl && target.siteUrl) {
        const existing = await getFollowingByTarget(runtime.db, target.kind, target.targetId);
        if (existing) {
          const candidate = { ...existing, ...target, source, displayName: input.displayName || target.displayName };
          if (hasWebsiteFeed(candidate) && !await runtime.db.first("SELECT 1 FROM website_discovery WHERE actor_id = ?", [existing.id])) {
            items.push(existing);
            websiteCandidates.push(candidate);
            continue;
          }
        }
      }
      const res = await applyAtprotoFollow(runtime, site, target, fallbackOrigin, source, input.displayName);
      websiteCandidates.push(res.record);
      items.push(res.record);
      if (res.created) created++;
      if (res.created && !res.reused) createdProfiles.add(res.record.id);
    } else if (target.kind === "activitypub") {
      const res = await applyActivityPubFollow(runtime, site, target, fallbackOrigin, source, input.displayName);
      websiteCandidates.push(res.record);
      items.push(res.record);
      if (res.created) {
        created++;
        createdProfiles.add(res.record.id);
      }
    } else {
      const res = await upsertFollowing(runtime.db, {
        kind: "rss",
        role: "standalone",
        targetId: target.targetId,
        displayName: input.displayName?.trim() || target.displayName,
        profileUrl: target.profileUrl,
        siteUrl: target.siteUrl,
        feedUrl: target.feedUrl,
        status: "active",
        source,
      });
      items.push(res.record);
      if (res.created) created++;
    }
  }

  if (hasProtocolTargets && source === "api" && !explicitActor) {
    const blogs = await storeWebsites(runtime.db, websiteCandidates, createdProfiles);
    items.push(...blogs.items);
    created += blogs.created;
  } else {
    for (const actor of items.filter(item => item.kind !== "rss")) {
      await runtime.db.execute("DELETE FROM website_discovery WHERE actor_id = ?", [actor.id]);
    }
  }
  return { items, created, discovered: items.length };
}

async function undoSingleFollow(
  runtime: SumiRuntime,
  site: SiteSettings,
  record: FollowingRecord,
  fallbackOrigin: string
): Promise<void> {
  if (record.kind === "atproto") {
    if (site.features.atprotoPds && record.rkey) {
      const account = await ensurePdsAccount(runtime.db, site, fallbackOrigin);
      if (account.active) {
        await applyRepoWrites(
          runtime,
          account,
          [{ action: "delete", collection: "app.bsky.graph.follow", rkey: record.rkey }],
          site
        );
      }
    }
  } else if (record.kind === "activitypub") {
    if (site.features.activitypub && record.inboxUri) {
      await sendActivityPubUndoFollow(
        runtime,
        site,
        {
          actorUri: record.targetId,
          inboxUri: record.inboxUri,
          activityId: record.activityId,
        },
        fallbackOrigin
      );
    }
  }
  await deleteFollowingById(runtime.db, record.id);
}

export function registerWebsiteCleanup() {
  registerJobHandler(CLEANUP_WEBSITE_FOLLOW, async ({ payload }, runtime) => {
    if (typeof payload.id !== "string") return;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    const actor = await getFollowingById(runtime.db, payload.id);
    if (!actor || actor.kind !== "atproto" || actor.importDecision !== "website" ||
        actor.inBlogroll || actor.status !== "active" || !hasWebsiteFeed(actor) ||
        actor.updatedAt !== payload.revision || actor.targetId !== payload.target ||
        actor.rkey !== payload.rkey || actor.feedUrl !== payload.feed) return;
    const linked = await runtime.db.first(
      "SELECT 1 FROM following WHERE kind = 'rss' AND feed_url = ? UNION ALL SELECT 1 FROM website_discovery WHERE actor_id = ? LIMIT 1",
      [actor.feedUrl, actor.id]
    );
    if (linked) return;
    if (actor.rkey) {
      if (!site.features.atprotoPds) return;
      const account = await ensurePdsAccount(runtime.db, site, site.url);
      if (!account.active) return;
      const record = await runtime.db.first<{ value_json: string }>(
        "SELECT value_json FROM pds_records WHERE collection = 'app.bsky.graph.follow' AND rkey = ?", [actor.rkey]
      );
      if (!record || JSON.parse(record.value_json)?.subject !== actor.targetId) return;
    }
    await undoSingleFollow(runtime, site, actor, site.url);
  });
}

async function unlinkWebsite(runtime: SumiRuntime, site: SiteSettings, id: string, origin: string) {
  const exclusive = await runtime.db.query<{ actor_id: string }>(
    `SELECT actor_id FROM website_discovery WHERE website_id = ?
       AND actor_id NOT IN (SELECT actor_id FROM website_discovery WHERE website_id != ?)`,
    [id, id]
  );
  for (const { actor_id } of exclusive) {
    const actor = await getFollowingById(runtime.db, actor_id);
    if (actor && actor.kind !== "rss" && actor.source === "api") {
      await undoSingleFollow(runtime, site, actor, origin);
    }
  }
  await runtime.db.execute("DELETE FROM website_discovery WHERE website_id = ?", [id]);
}

export async function unfollowById(
  runtime: SumiRuntime,
  id: string,
  fallbackOrigin: string
): Promise<{ deleted: boolean; id: string }> {
  const existing = await getFollowingById(runtime.db, id);
  if (!existing) return { deleted: false, id };
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? fallbackOrigin);
  if (existing.kind === "rss" && existing.role === "standalone") {
    await unlinkWebsite(runtime, site, existing.id, fallbackOrigin);
  }
  await undoSingleFollow(runtime, site, existing, fallbackOrigin);
  return { deleted: true, id };
}

export async function unfollowByUrl(
  runtime: SumiRuntime,
  rawUrl: string,
  fallbackOrigin: string
): Promise<{ deleted: number; ids: string[] }> {
  const matches = await findFollowingByUrl(runtime.db, rawUrl);
  if (matches.length === 0) return { deleted: 0, ids: [] };
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? fallbackOrigin);
  const ids: string[] = [];
  for (const record of matches) {
    await undoSingleFollow(runtime, site, record, fallbackOrigin);
    ids.push(record.id);
  }
  return { deleted: ids.length, ids };
}

// A failed reader import is only a hint. Check the original source independently
// and re-read the record after network I/O before touching a follow.
export async function reconcileFailedImport(
  runtime: SumiRuntime, origin: string, id: string, feedUrl: string, targetId: string, reason: string, updatedAt?: string
): Promise<boolean> {
  const siteUrl = runtime.config.siteUrl ?? origin;
  const eligible = async () => {
    const site = await getSiteSettings(runtime.db, siteUrl);
    if (!site.features.feedSync) return null;
    const item = await getFollowingById(runtime.db, id);
    if (!item || (updatedAt !== undefined && item.updatedAt !== updatedAt) || item.importDecision !== "pending" || item.inBlogroll || item.role !== "standalone" || item.kind === "activitypub" ||
        item.targetId !== targetId || item.feedUrl !== feedUrl || item.status !== "active") return null;
    const keys = new Set([item.feedUrl, item.profileUrl, item.siteUrl].map(normalizeMatchUrl).filter(Boolean));
    for (const actor of [item.handle?.replace(/^@/, ""), item.targetId]) {
      if (!actor || !item.feedUrl.includes("bsky.app/profile/")) continue;
      keys.add("bsky.app/profile/" + actor);
      keys.add("bsky.app/profile/" + actor + "/rss");
    }
    const lenses = await listReaderLenses(runtime.db);
    if (lenses.some(lens => lens.sourceFeedUrls.some(url => keys.has(normalizeMatchUrl(url))))) return null;
    return { site, item };
  };
  const original = await eligible();
  if (!original) return false;
  const { item } = original;
  const url = new URL(feedUrl);
  const bluesky = /^(www\.)?bsky\.app$/i.test(url.hostname);
  try {
    if (reason === "blueskyRestricted") {
      // A generic 403 (rate limit, proxy, outage) cannot authorise an unfollow.
      // Require an explicit account restriction and a fresh denial for this exact RSS URL.
      if (!updatedAt || !bluesky || url.protocol !== "https:" || url.port || url.search || url.hash ||
          url.username || url.password || !/^\/profile\/[^/]+\/rss$/.test(url.pathname)) return false;
      const actor = decodeURIComponent(url.pathname.split("/")[2]!);
      const profileURL = "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=" + encodeURIComponent(actor);
      const profileResponse = await safePublicFetch(runtime, profileURL, {}, { timeoutMs: 5000, maxRedirects: 0 });
      if (!profileResponse.ok) return false;
      const profile = JSON.parse(await readResponseTextWithLimit(profileResponse, 65536));
      if (typeof profile.did !== "string" || !profile.did.startsWith("did:") ||
          (actor !== profile.did && actor !== profile.handle) ||
          (item.kind === "atproto" && item.targetId !== profile.did) ||
          !Array.isArray(profile.labels) || !profile.labels.some((label: { val?: string; src?: string; neg?: boolean }) =>
            label.val === "!no-unauthenticated" && label.src === profile.did && !label.neg)) return false;
      const rss = await safePublicFetch(runtime, feedUrl, {}, { timeoutMs: 5000, maxRedirects: 0 });
      await rss.body?.cancel();
      if (rss.status !== 403) return false;
    } else if (item.kind === "atproto" || bluesky) {
      if (reason !== "blueskyUnavailable" || !bluesky) return false;
      const actor = decodeURIComponent(url.pathname.split("/")[2] ?? "");
      const did = item.kind === "atproto" ? item.targetId : actor;
      if (!did.startsWith("did:") || !url.pathname.startsWith("/profile/") ||
          (actor.startsWith("did:") && actor !== did)) return false;
      const statusURL = "https://bsky.network/xrpc/com.atproto.sync.getRepoStatus?did=" + encodeURIComponent(did);
      const response = await safePublicFetch(runtime, statusURL, {}, { timeoutMs: 5000, maxRedirects: 0 });
      if (!response.ok) return false;
      const status = JSON.parse(await readResponseTextWithLimit(response, 16384));
      if (status.did !== did || status.active !== false || status.status !== "deleted") return false;
    } else {
      if (item.kind !== "rss" || (reason !== "gone" && reason !== "missing")) return false;
      if (reason === "missing" && updatedAt === undefined) return false;
      const response = await safePublicFetch(runtime, feedUrl, { headers: { accept: "application/rss+xml, application/atom+xml, application/feed+json, */*" } },
        { requireHttps: true, timeoutMs: 5000, maxRedirects: 0 });
      await response.body?.cancel();
      if (response.status !== (reason === "missing" ? 404 : 410)) return false;
    }
  } catch {
    return false;
  }
  const current = await eligible();
  if (!current || current.item.updatedAt !== item.updatedAt || current.item.kind !== item.kind) return false;
  return removeFailedImport(runtime, current.site, current.item, origin);
}

// Claim the exact revision before removing it. A successful import
// from another client must win over an outstanding failure check.
async function removeFailedImport(runtime: SumiRuntime, site: SiteSettings, item: FollowingRecord, origin: string) {
  const result = await runtime.db.execute(
    `UPDATE following SET import_decision = 'removing'
     WHERE id = ? AND target_id = ? AND feed_url = ? AND updated_at = ?
       AND role = 'standalone' AND import_decision IS NULL`,
    [item.id, item.targetId, item.feedUrl, item.updatedAt]
  );
  if (!result.changes) return false;
  try {
    await undoSingleFollow(runtime, site, item, origin);
    return true;
  } finally {
    await runtime.db.execute("UPDATE following SET import_decision = NULL WHERE id = ? AND import_decision = 'removing'", [item.id]);
  }
}

export async function confirmReaderImport(
  runtime: SumiRuntime, origin: string, id: string, targetId: string, feedUrl: string, updatedAt: string
): Promise<boolean> {
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.feedSync) return false;
  const item = await getFollowingById(runtime.db, id);
  if (!item || item.role !== "standalone" || item.feedUrl !== feedUrl || item.targetId !== targetId) return false;
  if (item.importDecision === "imported") return true;
  const result = await runtime.db.execute(
    `UPDATE following SET import_decision = 'imported', updated_at = ?
      WHERE id = ? AND target_id = ? AND feed_url = ? AND updated_at = ?
        AND role = 'standalone' AND import_decision IS NULL`,
    [new Date().toISOString(), id, targetId, feedUrl, updatedAt]
  );
  return result.changes > 0;
}
