import type { SumiRuntime } from "../ports/index.js";
import { getSiteSettings, type SiteSettings } from "../db/site.js";
import { ensurePdsAccount, type PdsAccount } from "../pds/keys.js";
import { applyRepoWrites } from "../pds/repo.js";
import { sendActivityPubFollow, sendActivityPubUndoFollow } from "../activitypub/federation.js";
import {
  deleteFollowingById,
  findFollowingByUrl,
  getFollowingById,
  getFollowingByTarget,
  listFollowing,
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
): Promise<string | null> {
  const existingRecs = await runtime.db.query<{ rkey: string; value_json: string }>(
    "SELECT rkey, value_json FROM pds_records WHERE collection = 'app.bsky.graph.follow'"
  );
  for (const row of existingRecs) {
    try {
      if ((JSON.parse(row.value_json) as { subject?: string }).subject === did) return row.rkey;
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
  return commit.results[0]?.rkey ?? null;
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
    const rkey = await writeAtprotoFollowRecord(runtime, site, account, follow.targetId);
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
): Promise<{ record: FollowingRecord; created: boolean }> {
  const existing = await getFollowingByTarget(runtime.db, "atproto", target.targetId);
  const account = await ensurePdsAccount(runtime.db, site, fallbackOrigin);

  let rkey = existing?.rkey ?? null;
  if (!rkey && account.active) {
    rkey = await writeAtprotoFollowRecord(runtime, site, account, target.targetId);
  }

  return upsertFollowing(runtime.db, {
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
  let activityId = existing?.activityId ?? null;
  let status = existing?.status;

  // Only send a Follow activity if this is a brand-new follow (or was previously rejected)
  if (!existing || existing.status === "rejected") {
    const sent = await sendActivityPubFollow(
      runtime,
      site,
      { actorUri: target.targetId, inboxUri: target.inboxUri },
      fallbackOrigin
    );
    activityId = sent.activityId;
    status = "pending";
  }

  return upsertFollowing(runtime.db, {
    kind: "activitypub",
    targetId: target.targetId,
    handle: target.handle,
    displayName: displayNameOverride?.trim() || target.displayName,
    profileUrl: target.profileUrl,
    siteUrl: target.siteUrl,
    feedUrl: target.feedUrl,
    inboxUri: target.inboxUri,
    activityId,
    status,
    source,
  });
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
    const existingForUrl = [
      ...(input.url ? await findFollowingByUrl(runtime.db, input.url) : []),
      ...(input.feedUrl ? await findFollowingByUrl(runtime.db, input.feedUrl) : []),
    ];
    const seenIds = new Set<string>();
    for (const prev of existingForUrl) {
      if (seenIds.has(prev.id)) continue;
      seenIds.add(prev.id);
      if (prev.kind === "activitypub" || prev.kind === "atproto") {
        await undoSingleFollow(runtime, site, prev, fallbackOrigin);
      }
    }
    const feedUrl = input.feedUrl?.trim() || rawUrl;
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
      if (row.kind === "rss" && row.role === "lens_only") {
        await deleteFollowingById(runtime.db, row.id);
      }
    }
  }

  const items: FollowingRecord[] = [];
  let created = 0;

  for (const target of targets) {
    if (target.kind === "atproto") {
      const res = await applyAtprotoFollow(runtime, site, target, fallbackOrigin, source, input.displayName);
      items.push(res.record);
      if (res.created) created++;
    } else if (target.kind === "activitypub") {
      const res = await applyActivityPubFollow(runtime, site, target, fallbackOrigin, source, input.displayName);
      items.push(res.record);
      if (res.created) created++;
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

  return { items, created, discovered: targets.length };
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

export async function unfollowById(
  runtime: SumiRuntime,
  id: string,
  fallbackOrigin: string
): Promise<{ deleted: boolean; id: string }> {
  const existing = await getFollowingById(runtime.db, id);
  if (!existing) return { deleted: false, id };
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? fallbackOrigin);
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
