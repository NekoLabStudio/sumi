import { enqueueJob } from "../db/jobs.js";
import type { Database } from "../ports/index.js";
import { getFollowingByTarget, listFollowing, upsertFollowing, type FollowingRecord } from "./db.js";
import { hasWebsiteFeed } from "./presentation.js";

// The reader subscribes to the website once. Keep the original feed URL on
// discovered profiles for matching, without treating it as another subscription.
export async function storeWebsites(db: Database, profiles: FollowingRecord[], createdProfiles?: Set<string>) {
  const websites = new Map<string, FollowingRecord>();
  let created = 0;
  for (const profile of profiles) {
    if (!hasWebsiteFeed(profile) || profile.importDecision === "removing") continue;
    const url = profile.feedUrl;
    let blog = websites.get(url) ?? await getFollowingByTarget(db, "rss", url);
    if (!blog) {
      const result = await upsertFollowing(db, {
        kind: "rss", targetId: url, siteUrl: profile.siteUrl, profileUrl: profile.siteUrl,
        displayName: profile.displayName, feedUrl: url, createdAt: profile.createdAt
      });
      blog = result.record;
      if (result.created) created++;
    }
    if (blog.role !== "standalone" || blog.feedUrl !== url) continue;
    websites.set(url, blog);
    // Only new or already-linked accounts belong to the website. Existing
    // independent profiles must retain their reader import state.
    if (createdProfiles && !createdProfiles.has(profile.id) &&
        !await db.first("SELECT 1 FROM website_discovery WHERE actor_id = ?", [profile.id])) continue;
    await db.execute("INSERT OR IGNORE INTO website_discovery (website_id, actor_id) VALUES (?, ?)", [blog.id, profile.id]);
    if (profile.importDecision === "imported" && blog.importDecision === "pending") {
      await db.execute("UPDATE following SET import_decision = 'imported' WHERE id = ? AND import_decision IS NULL", [blog.id]);
      blog.importDecision = "imported";
    }
    if (profile.importDecision !== "website") {
      await db.execute("UPDATE following SET import_decision = 'website' WHERE id = ? AND feed_url = ?", [profile.id, url]);
      profile.importDecision = "website";
    }
  }
  return { items: [...websites.values()], created };
}

export async function backfillWebsites(db: Database) {
  await storeWebsites(db, await listFollowing(db, { role: "standalone", includeRejected: false }));
}

// The first website migration marked Atmosphere profiles but only linked
// Fediverse actors. Never recreate an RSS subscription that was removed.
export const CLEANUP_WEBSITE_FOLLOW = "following:cleanup-website";

export async function repairAtmosphereLinks(db: Database) {
  const items = await listFollowing(db);
  const feeds = new Map(items.filter(f => f.kind === "rss").map(f => [f.feedUrl, f]));
  for (const profile of items) {
    if (profile.kind !== "atproto" || profile.importDecision !== "website" ||
        profile.status !== "active" || !hasWebsiteFeed(profile)) continue;
    const blog = feeds.get(profile.feedUrl);
    if (blog?.role === "standalone") {
      await db.execute("INSERT OR IGNORE INTO website_discovery (website_id, actor_id) VALUES (?, ?)", [blog.id, profile.id]);
    } else if (!blog && !profile.inBlogroll) {
      await enqueueJob(db, CLEANUP_WEBSITE_FOLLOW, {
        id: profile.id, target: profile.targetId, feed: profile.feedUrl, revision: profile.updatedAt, rkey: profile.rkey
      });
    }
  }
}
