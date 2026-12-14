import { expect, it } from "vitest";
import { followingRows } from "../src/following/presentation.js";
import type { FollowingRecord } from "../src/following/db.js";

const base: FollowingRecord = {
  id: "one", role: "standalone", kind: "atproto", targetId: "did:plc:a", displayName: null,
  profileUrl: null, feedUrl: null, siteUrl: null, handle: null, activityId: null, inboxUri: null,
  rkey: null, status: "active", source: "api", inBlogroll: false, createdAt: "", updatedAt: ""
};

it("resolves both kinds of Bluesky follows, retrying omitted accounts and retaining custom names", async () => {
  const a = { did: "did:plc:a", handle: "a.bsky.social", displayName: "Alice", avatar: "https://cdn.bsky.app/a.jpg" };
  const b = { did: "did:plc:b", handle: "b.test", displayName: "Bob" };
  const rows = await followingRows({
    fetch: async input => Response.json(String(input).includes("getProfiles") ? { profiles: [a] } : b)
  }, [base, { ...base, id: "two", kind: "rss", feedUrl: "https://bsky.app/profile/did:plc:b/rss", displayName: "@b.test - Friend" }]);
  expect(rows.map(row => row.label)).toEqual(["Alice", "Friend"]);
  expect(rows.map(row => row.subtitle)).toEqual(["a.bsky.social", "b.test"]);
  expect(rows.map(row => row.source)).toEqual(["Atmosphere", "Atmosphere"]);
  expect(rows[0]?.icon).toBe(a.avatar);
});

it("keeps usable subtitles without AppView and distinguishes two feeds on a site", async () => {
  const site = "https://example.org";
  const blog = { ...base, kind: "rss" as const, displayName: "Author", siteUrl: site, feedUrl: site + "/blog" };
  const rows = await followingRows({ fetch: async () => new Response(null, { status: 503 }) },
    [base, { ...base, displayName: "@a.test - Alice" }, blog, { ...blog, feedUrl: site + "/photos" }]);
  expect(rows.map(row => row.subtitle)).toEqual(["a.test", "example.org/blog", "example.org/photos", "Profile unavailable"]);
  expect(rows.find(row => row.label === "Author")?.icon).toBe(site + "/favicon.ico");
});

it("labels different networks independently of identical names and domains", async () => {
  const common = { ...base, displayName: "Author", siteUrl: "https://example.org" };
  const rows = await followingRows({ fetch: async () => new Response(null, { status: 503 }) }, [
    { ...common, kind: "activitypub", handle: "@author@example.org" },
    { ...common, kind: "rss", feedUrl: "https://example.org/feed" },
    { ...common, kind: "rss", siteUrl: "https://x.com/author" }
  ]);
  expect(rows.map(row => [row.source, row.subtitle])).toEqual([
    ["Fediverse", "@author@example.org"], ["Website", "example.org"], ["X", "x.com/author"]
  ]);
});

it("offers the discovered website once alongside its two social profiles", async () => {
  const client = { fetch: async () => new Response(null, { status: 503 }) };
  const site = { ...base, displayName: "Ricky", siteUrl: "https://ricky.test", feedUrl: "https://ricky.test/feed.xml" };
  const follows = [{ ...site, handle: "ricky.test" }, { ...site, id: "ap", kind: "activitypub" as const, handle: "ricky@social.test" }];
  const rows = await followingRows(client, follows);
  expect(rows.map(row => row.source)).toEqual(["Atmosphere", "Fediverse", "Website"]);
  expect(rows[2]?.item).toMatchObject({ id: "", inBlogroll: false, targetId: site.feedUrl });
  const saved = await followingRows(client, [...follows, { ...site, kind: "rss", id: "blog", inBlogroll: true }]);
  expect(saved).toHaveLength(3);
  expect(saved[2]?.item).toMatchObject({ id: "blog", inBlogroll: true });
  const account = await followingRows(client, [{ ...follows[1]!, feedUrl: "https://social.test/@ricky.rss" }]);
  expect(account.map(row => row.source)).toEqual(["Fediverse"]);
});
