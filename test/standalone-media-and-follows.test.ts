import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStandaloneRuntime, type StandaloneRuntimeHandle } from "../src/adapters/standalone/runtime.js";
import { runMigrations } from "../src/db/migrations.js";
import { getSiteSettings, updateSiteSettings } from "../src/db/site.js";
import { storeSiteMedia } from "../src/media/store.js";
import { upsertFollowing, getFollowingByTarget } from "../src/following/db.js";
import { upsertReaderLens } from "../src/following/lenses.js";
import { setFollowingBlogroll } from "../src/following/db.js";
import { confirmReaderImport, reconcileFailedImport, writePendingAtprotoFollows } from "../src/following/service.js";
import { deleteProviderCredential, getStoredProviderCredential, refreshBufferOAuthToken, upsertProviderCredential } from "../src/syndication/credentials.js";
import { ensurePdsAccount } from "../src/pds/keys.js";

describe("Standalone media sweep and pending Bluesky follows", () => {
  let cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.reverse()) await fn();
    cleanups = [];
  });

  async function runtime(): Promise<StandaloneRuntimeHandle> {
    const dir = await mkdtemp(join(tmpdir(), "sumi-v3-sweep-"));
    const handle = await createStandaloneRuntime({
      dataDir: dir,
      siteUrl: "https://example.test",
      enableAlarmTimers: false,
      enableImageProcessing: false,
    });
    await runMigrations(handle.runtime.db);
    cleanups.push(async () => {
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    });
    return handle;
  }

  it("requires an independent 410 and rechecks sync, recommendations and lens membership", async () => {
    const { runtime: rt } = await runtime();
    const origin = "https://example.test";
    const feedUrl = "https://blog.example.org/feed";
    const { record } = await upsertFollowing(rt.db, { kind: "rss", targetId: feedUrl, feedUrl, source: "api" });
    const features = (await getSiteSettings(rt.db, origin)).features;
    await updateSiteSettings(rt.db, { features: { ...features, feedSync: false } });
    let calls = 0;
    let status = 410;
    let recommend = false;
    const client = { ...rt, resolveHostIps: async () => ["1.1.1.1"], fetch: async () => {
      calls++;
      if (recommend) await setFollowingBlogroll(rt.db, record.id, true);
      return new Response(null, { status });
    }};
    const check = () => reconcileFailedImport(client, origin, record.id, feedUrl, feedUrl, "gone");
    expect(await check()).toBe(false);
    await updateSiteSettings(rt.db, { features: { ...features, feedSync: true } });
    await upsertReaderLens(rt.db, { id: "lens", title: "Read", sourceFeedUrls: [feedUrl], paused: true });
    expect(await check()).toBe(false);
    expect(calls).toBe(0);
    await upsertReaderLens(rt.db, { id: "lens", title: "Read", sourceFeedUrls: [] });
    for (status of [200, 301, 403, 404, 429, 503]) expect(await check()).toBe(false);
    status = 410;
    recommend = true;
    expect(await check()).toBe(false);
    recommend = false;
    expect(await check()).toBe(false);
    await setFollowingBlogroll(rt.db, record.id, false);
    expect(await check()).toBe(true);
    expect(await getFollowingByTarget(rt.db, "rss", feedUrl)).toBeNull();
  });

  it("does not restore Buffer after disconnecting during a token refresh", async () => {
    const { runtime: rt } = await runtime();
    const stored = await upsertProviderCredential(rt.db, {
      provider: "buffer", credentials: { refreshToken: "old", clientId: "test", authType: "oauth" }
    });
    await expect(refreshBufferOAuthToken({ ...rt, fetch: async () => {
      await deleteProviderCredential(rt.db, "buffer");
      return Response.json({ access_token: "new", refresh_token: "rotated" });
    } }, stored)).rejects.toThrow("connection changed");
    expect(await getStoredProviderCredential(rt.db, "buffer")).toBeNull();
  });

  it("requires both a self-imposed restriction and a fresh RSS denial for the same account", async () => {
    const { runtime: rt } = await runtime();
    const origin = "https://example.test";
    const did = "did:plc:restricted";
    const feedUrl = "https://bsky.app/profile/" + did + "/rss";
    const features = (await getSiteSettings(rt.db, origin)).features;
    await updateSiteSettings(rt.db, { features: { ...features, feedSync: true } });
    const { record } = await upsertFollowing(rt.db, { kind: "atproto", targetId: did, feedUrl, source: "api" });
    const check = (src: string, status: number, revision = record.updatedAt) => reconcileFailedImport({
      ...rt, resolveHostIps: async () => ["1.1.1.1"],
      fetch: async input => String(input).includes("getProfile")
        ? Response.json({ did, labels: [{ src, val: "!no-unauthenticated" }] })
        : new Response("", { status })
    }, origin, record.id, feedUrl, did, "blueskyRestricted", revision);
    expect(await check("did:plc:other", 403)).toBe(false);
    expect(await check(did, 200)).toBe(false);
    expect(await check(did, 503)).toBe(false);
    expect(await check(did, 403, "old")).toBe(false);
    expect(await check(did, 403)).toBe(true);
    expect(await getFollowingByTarget(rt.db, "atproto", did)).toBeNull();
  });

  it("only removes a Bluesky follow for explicit deletion of the exact DID", async () => {
    const { runtime: rt } = await runtime();
    const origin = "https://example.test";
    const did = "did:plc:abcdef";
    const feedUrl = "https://bsky.app/profile/" + did + "/rss";
    const features = (await getSiteSettings(rt.db, origin)).features;
    await updateSiteSettings(rt.db, { features: { ...features, feedSync: true } });
    const { record } = await upsertFollowing(rt.db, { kind: "atproto", targetId: did, feedUrl, source: "api" });
    const check = (status: string, active = false, returned = did) => reconcileFailedImport({
      ...rt, resolveHostIps: async () => ["1.1.1.1"],
      fetch: async () => Response.json({ did: returned, active, status })
    }, origin, record.id, feedUrl, did, "blueskyUnavailable");
    for (const reason of ["deactivated", "suspended", "takendown", "desynchronized", ""]) expect(await check(reason)).toBe(false);
    expect(await check("deleted", true)).toBe(false);
    expect(await check("deleted", false, "did:plc:another")).toBe(false);
    expect(await check("deleted")).toBe(true);
    expect(await getFollowingByTarget(rt.db, "atproto", did)).toBeNull();
  });

  it("protects a successful import on another device during verification", async () => {
    const { runtime: rt } = await runtime();
    const origin = "https://example.test";
    const features = (await getSiteSettings(rt.db, origin)).features;
    await updateSiteSettings(rt.db, { features: { ...features, feedSync: true } });
    const url = "https://blog.example.org/feed";
    const { record } = await upsertFollowing(rt.db, { kind: "rss", targetId: url, feedUrl: url, source: "api" });
    const client = { ...rt, resolveHostIps: async () => ["1.1.1.1"], fetch: async () => {
      expect(await confirmReaderImport(rt, origin, record.id, url, url, record.updatedAt)).toBe(true);
      return new Response(null, { status: 404 });
    }};
    expect(await reconcileFailedImport(client, origin, record.id, url, url, "missing", record.updatedAt)).toBe(false);
    expect((await getFollowingByTarget(rt.db, "rss", url))?.importDecision).toBe("imported");
  });

  it("requires a current revision and independent 404 for repeated missing feeds", async () => {
    const { runtime: rt } = await runtime();
    const origin = "https://example.test";
    const features = (await getSiteSettings(rt.db, origin)).features;
    await updateSiteSettings(rt.db, { features: { ...features, feedSync: true } });
    const url = "https://blog.example.org/feed";
    const { record } = await upsertFollowing(rt.db, { kind: "rss", targetId: url, feedUrl: url, source: "api" });
    const check = (status: number, revision = record.updatedAt) => reconcileFailedImport({
      ...rt, resolveHostIps: async () => ["1.1.1.1"], fetch: async () => new Response(null, { status })
    }, origin, record.id, url, url, "missing", revision);
    expect(await check(404, "stale")).toBe(false);
    for (const code of [200, 403, 429, 503]) expect(await check(code)).toBe(false);
    expect(await check(404)).toBe(true);
    expect(await getFollowingByTarget(rt.db, "rss", url)).toBeNull();
  });

  const bytes = (text: string) => new TextEncoder().encode(text);

  it("keeps imported media dated years ago while its post is still being imported", async () => {
    const handle = await runtime();
    const stored = await storeSiteMedia(handle.runtime, {
      bytes: bytes("old photo"),
      filename: "old.jpg",
      contentType: "image/jpeg",
      createdAtIso: "2019-05-01T10:00:00.000Z",
      dedupeExisting: true,
    });
    expect(stored!.key).toMatch(/^media\/2019\/05\//);
    expect((await handle.runScheduled()).prunedMedia).toBe(0);

    // Seen again by a re-run import a day later: the grace period starts over
    await handle.runtime.db.execute("UPDATE media SET created_at = ?", ["2020-01-01T00:00:00.000Z"]);
    await storeSiteMedia(handle.runtime, {
      bytes: bytes("old photo"),
      filename: "old.jpg",
      contentType: "image/jpeg",
      createdAtIso: "2019-05-01T10:00:00.000Z",
      dedupeExisting: true,
    });
    expect((await handle.runScheduled()).prunedMedia).toBe(0);
  });

  it("keeps media used by navigation, social links and theme settings", async () => {
    const handle = await runtime();
    const store = async (name: string) =>
      (await storeSiteMedia(handle.runtime, { bytes: bytes(name), filename: name, contentType: "image/png" }))!;
    const navIcon = await store("cv.pdf");
    const socialIcon = await store("social.png");
    const header = await store("header.png");
    const unused = await store("unused.png");

    await updateSiteSettings(handle.runtime.db, {
      navigation: [{ name: "CV", url: navIcon.path }],
      social: [{ name: "Card", url: `https://example.test${socialIcon.path}` }],
      themeSettings: { header_image: header.path },
    });

    const later = new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString();
    expect((await handle.runScheduled(later)).prunedMedia).toBe(1);
    const left = await handle.runtime.db.query<{ r2_key: string }>("SELECT r2_key FROM media ORDER BY r2_key");
    expect(left.map((r) => r.r2_key).sort()).toEqual([navIcon.key, socialIcon.key, header.key].sort());
    expect(left.some((r) => r.r2_key === unused.key)).toBe(false);
  });

  it("writes Bluesky follows made before the account went live once it does", async () => {
    const handle = await runtime();
    const db = handle.runtime.db;
    await updateSiteSettings(db, {
      features: { ...(await getSiteSettings(db, "https://example.test")).features, atprotoPds: true },
    });
    await db.execute("INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:active', 'false', NULL)");
    await upsertFollowing(db, { kind: "atproto", targetId: "did:plc:friend", status: "active", source: "api" });

    const site = await getSiteSettings(db, "https://example.test");
    expect(await writePendingAtprotoFollows(handle.runtime, site, "https://example.test")).toBe(0);

    await db.execute("INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:active', 'true', NULL)");
    expect((await ensurePdsAccount(db, site, "https://example.test")).active).toBe(true);
    expect(await writePendingAtprotoFollows(handle.runtime, site, "https://example.test")).toBe(1);

    const follow = await getFollowingByTarget(db, "atproto", "did:plc:friend");
    expect(follow!.rkey).toBeTruthy();
    const record = await db.first<{ value_json: string }>(
      "SELECT value_json FROM pds_records WHERE collection = 'app.bsky.graph.follow' AND rkey = ?",
      [follow!.rkey]
    );
    expect(JSON.parse(record!.value_json)).toMatchObject({ subject: "did:plc:friend" });

    // Running again finds nothing left to write
    expect(await writePendingAtprotoFollows(handle.runtime, site, "https://example.test")).toBe(0);
  });
});
