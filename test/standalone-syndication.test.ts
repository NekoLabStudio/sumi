import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStandaloneRuntime, type StandaloneRuntimeHandle } from "../src/adapters/standalone/runtime.js";
import { runMigrations } from "../src/db/migrations.js";
import { createPost, getPostById, mergePostSyndication, updatePost } from "../src/db/posts.js";
import { getSiteSettings, updateSiteSettings } from "../src/db/site.js";
import { triggerPostPublishedHooks } from "../src/jobs/runner.js";
import { upsertProviderCredential } from "../src/syndication/credentials.js";
import { registerSyndicationHooks } from "../src/syndication/jobs.js";

// Node-only: these drive the runtime from inside a mocked provider call, which the
// Workers pool can't do while a Durable Object request is in flight
describe("Standalone cross-posting", () => {
  let cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.reverse()) await fn();
    cleanups = [];
  });

  async function runtime(): Promise<StandaloneRuntimeHandle> {
    const dir = await mkdtemp(join(tmpdir(), "sumi-v3-syndication-"));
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

  it("keeps a share completed between an edit's read and write", async () => {
    const { db } = (await runtime()).runtime;
    const post = await createPost(db, { markdown: "Hello" }, "dated");
    const share = { mastodon: { id: "123", status: "published" } };
    const [edited, merged] = await Promise.all([
      updatePost(db, post.id, { title: "Edited" }, "dated"),
      mergePostSyndication(db, post.id, share),
    ]);
    expect(merged).toBe(true);
    expect(edited?.syndication).toEqual(share);
    expect((await getPostById(db, post.id))?.syndication).toEqual(share);
    expect((await updatePost(db, post.id, { syndication: {} }, "dated"))?.syndication).toEqual({});
  });

  it("takes down a cross-post whose post was deleted while it was being shared", async () => {
    registerSyndicationHooks();
    const handle = await runtime();
    const { db } = handle.runtime;
    const fallback = "https://example.test";
    await updateSiteSettings(db, { features: { ...(await getSiteSettings(db, fallback)).features, syndication: true, activitypub: false }, syndicationConfig: { targets: ["mastodon"], settings: {} } }, fallback);
    await upsertProviderCredential(db, { provider: "mastodon", credentials: { instanceUrl: "https://social.example.org", accessToken: "tok" } });

    const post = await createPost(db, { kind: "post", markdown: "Gone soon.", status: "published" }, "dated");
    const deleted: string[] = [];
    handle.runtime.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://social.example.org/api/v1/statuses" && init?.method === "POST") {
        // The owner deletes the post while Mastodon is still answering
        await db.execute("UPDATE posts SET status = 'deleted' WHERE id = ?", [post.id]);
        return Response.json({ id: "s1", url: "https://social.example.org/@me/s1" });
      }
      if (init?.method === "DELETE") {
        deleted.push(url);
        return Response.json({});
      }
      return new Response("Not Found", { status: 404 });
    };

    await triggerPostPublishedHooks(post, handle.runtime, { firstPublish: true });
    expect((await handle.runScheduled()).failedJobs).toBe(0);
    await handle.runScheduled();
    expect(deleted).toEqual(["https://social.example.org/api/v1/statuses/s1"]);
    expect((await getPostById(db, post.id))?.syndication).toEqual({});
  });
});
