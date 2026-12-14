import type { SumiRuntime } from "../ports/index.js";
import { isSafePublicUrl, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import type { FollowingRecord } from "./db.js";

interface Profile {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
}

function actorFor(item: FollowingRecord): string | undefined {
  if (item.kind === "atproto" && item.targetId.startsWith("did:")) return item.targetId;
  for (const raw of [item.feedUrl, item.profileUrl, item.siteUrl]) {
    if (!raw) continue;
    const match = raw.match(/^https?:\/\/(?:www\.)?bsky\.app\/profile\/([^/?#]+)/i);
    if (match?.[1]) return match[1].replace(/%3a/ig, ":");
  }
  return item.kind === "atproto" ? item.handle?.replace(/^@/, "") : undefined;
}

type Client = Pick<SumiRuntime, "fetch" | "resolveHostIps">;

async function profilesFor(client: Client, actors: string[], single = false): Promise<Profile[]> {
  const url = new URL("https://public.api.bsky.app/xrpc/app.bsky.actor." + (single ? "getProfile" : "getProfiles"));
  for (const actor of actors) url.searchParams.append(single ? "actor" : "actors", actor);
  try {
    const response = await safePublicFetch(client, url, {}, { timeoutMs: 2500, maxRedirects: 0 });
    if (!response.ok) return [];
    const data = JSON.parse(await readResponseTextWithLimit(response, 1024 * 1024));
    const profiles: Profile[] = single ? [data] : data.profiles;
    return profiles.filter(p => typeof p?.did === "string" && typeof p.handle === "string" &&
      (actors.includes(p.did) || actors.includes(p.handle)));
  } catch {
    return [];
  }
}

function shortAddress(raw: string): string {
  return raw.replace(/^https?:\/\//i, "").replace(/\/$/, "");
}

function sourceLabel(item: FollowingRecord): string {
  if (item.kind === "activitypub") return "Fediverse";
  const hosts = [item.siteUrl, item.profileUrl, item.feedUrl].map(raw =>
    raw && URL.canParse(raw) ? new URL(raw).hostname.replace(/^(www|m|mobile|new|old)\./, "") : "");
  if (hosts.some(host => ["news.ycombinator.com", "hnrss.org"].includes(host))) return "Hacker News";
  if (hosts.some(host => ["reddit.com", "redditstatic.com"].includes(host))) return "Reddit";
  if (hosts.some(host => ["x.com", "twitter.com"].includes(host))) return "X";
  return "Website";
}

// A discovered account can carry the original blog feed. Offer it once,
// without writing a new follow just because the owner opened the page.
function missingWebsites(items: FollowingRecord[]): FollowingRecord[] {
  const key = (url: string) => shortAddress(url).replace(/^www\./i, "");
  const known = new Set(items.filter(f => f.kind === "rss" && f.feedUrl).map(f => key(f.feedUrl!)));
  const blogs: FollowingRecord[] = [];
  for (const f of items) {
    if (f.kind === "rss" || f.role !== "standalone" || f.source !== "api" || !f.feedUrl || !f.siteUrl) continue;
    const feed = isSafePublicUrl(f.feedUrl);
    if (!feed || feed.username || feed.password || /^(www\.)?bsky\.app$/i.test(feed.hostname) ||
        /^\/(?:@|users\/)/.test(feed.pathname) || known.has(key(f.feedUrl))) continue;
    const blog: FollowingRecord = {
      ...f, id: "", kind: "rss", targetId: f.feedUrl, handle: null, profileUrl: f.siteUrl,
      status: "active", inBlogroll: false, inboxUri: null, activityId: null, rkey: null
    };
    if (actorFor(blog) || sourceLabel(blog) !== "Website") continue;
    known.add(key(f.feedUrl));
    blogs.push(blog);
  }
  return blogs;
}

export async function followingRows(client: Client, items: FollowingRecord[]) {
  const actors = [...new Set(items.map(actorFor).filter((id): id is string => !!id))];
  const profiles = new Map<string, Profile>();
  const remember = (profile: Profile) => {
    profiles.set(profile.did, profile);
    if (profile.handle !== "handle.invalid") profiles.set(profile.handle, profile);
  };
  // Keep admin rendering bounded even if AppView is down.
  const batches: Promise<Profile[]>[] = [];
  for (let i = 0; i < actors.length; i += 25) batches.push(profilesFor(client, actors.slice(i, i + 25)));
  (await Promise.all(batches)).flat().forEach(remember);
  const missing = actors.filter(id => !profiles.has(id)).slice(0, 5);
  (await Promise.all(missing.map(id => profilesFor(client, [id], true)))).flat().forEach(remember);

  const rows = [...items, ...missingWebsites(items)].map(item => {
    const actor = actorFor(item);
    const name = item.displayName?.trim();
    if (actor) {
      const profile = profiles.get(actor);
      const legacy = name?.match(/^@([\w.-]+)(?:\s+[-–—]\s+(.+))?$/);
      const handle = [profile?.handle, item.handle?.replace(/^@/, ""), legacy?.[1], actor]
        .find(h => h && h !== "handle.invalid" && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h));
      const custom = legacy ? legacy[2] : name && !/bsky\.app\/profile\/|^did:|^Bluesky · …/i.test(name) && name !== handle ? name : undefined;
      const label = custom || (typeof profile?.displayName === "string" && profile.displayName.trim()) || handle || "Bluesky account";
      const avatar = typeof profile?.avatar === "string" ? isSafePublicUrl(profile.avatar, { requireHttps: true }) : null;
      return {
        item, label, link: "https://bsky.app/profile/" + encodeURIComponent(handle || actor),
        source: "Atmosphere",
        subtitle: handle || "Profile unavailable",
        icon: avatar?.hostname === "cdn.bsky.app" ? avatar.href : undefined
      };
    }
    const link = item.siteUrl || item.profileUrl || item.feedUrl || "";
    const site = isSafePublicUrl(link, { requireHttps: true });
    const subtitle = item.kind === "activitypub" && item.handle
      ? item.handle : shortAddress(link) || item.handle || item.kind;
    return {
      item, link, source: sourceLabel(item), label: name || item.handle || subtitle, subtitle,
      icon: site ? site.origin + "/favicon.ico" : undefined
    };
  });
  const counts = new Map<string, number>();
  const key = (row: typeof rows[number]) => JSON.stringify([row.label.toLowerCase(), row.source, row.subtitle]);
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  for (const row of rows) {
    if ((counts.get(key(row)) ?? 0) > 1 && !actorFor(row.item)) {
      row.subtitle = shortAddress(row.item.feedUrl || row.link);
    }
  }
  return rows.sort((a, b) => a.label.localeCompare(b.label) || a.source.localeCompare(b.source) || a.subtitle.localeCompare(b.subtitle));
}
