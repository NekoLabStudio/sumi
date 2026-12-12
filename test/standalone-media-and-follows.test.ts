import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStandaloneRuntime, type StandaloneRuntimeHandle } from "../src/adapters/standalone/runtime.js";
import { runMigrations } from "../src/db/migrations.js";
import { getSiteSettings, updateSiteSettings } from "../src/db/site.js";
import { storeSiteMedia } from "../src/media/store.js";
import { upsertFollowing, getFollowingByTarget } from "../src/following/db.js";
import { writePendingAtprotoFollows } from "../src/following/service.js";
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
