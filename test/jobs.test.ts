import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerJobHandler } from "../src/jobs/runner.js";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Scheduled posts and SQLite background job runner", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("publishes scheduled posts automatically once their publish time arrives", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const createRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Future Essay",
        markdown: "Scheduled for later.",
        publishedAt: future,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { status: string; urlPath: string };
    expect(created.status).toBe("scheduled");

    expect((await h.request(created.urlPath)).status).toBe(404);

    const afterFuture = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const summary = await h.runScheduled(afterFuture);
    expect(summary.publishedScheduledPosts).toBe(1);

    const liveRes = await h.request(created.urlPath);
    expect(liveRes.status).toBe(200);
    expect(await liveRes.text()).toContain("Future Essay");
  });

  it("returns undated schedules to draft and keeps them out of the publisher", async () => {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const create = async (publishedAt?: string) => {
      const res = await h.request("/api/v1/posts", {
        method: "POST", headers, body: JSON.stringify({ markdown: "Later", status: "scheduled", publishedAt }),
      });
      return await res.json() as { id: string; status: string };
    };
    expect((await create()).status).toBe("draft");
    expect((await create("invalid")).status).toBe("draft");
    const post = await create(new Date(Date.now() + 3600000).toISOString());
    const res = await h.request("/api/v1/posts/" + post.id, {
      method: "PATCH", headers, body: JSON.stringify({ publishedAt: null }),
    });
    expect(await res.json()).toMatchObject({ status: "draft", publishedAt: null });
    expect((await h.runScheduled(new Date(Date.now() + 7200000).toISOString())).publishedScheduledPosts).toBe(0);
  });

  it("processes queued jobs and backs off on failure", async () => {
    const processed: string[] = [];
    registerJobHandler("test:ping", async (job) => {
      processed.push(String(job.payload.id));
    });
    registerJobHandler("test:flaky", async () => {
      throw new Error("temporary failure");
    });

    await h.enqueueJob("test:ping", { id: "abc" });
    await h.enqueueJob("test:flaky", { id: "def" }, { maxAttempts: 3 });

    const summary = await h.runScheduled();
    expect(summary.processedJobs).toBe(1);
    expect(summary.failedJobs).toBe(1);
    expect(processed).toEqual(["abc"]);

    const row = await h.firstDb<{
      status: string;
      attempts: number;
      last_error: string;
    }>("SELECT status, attempts, last_error FROM jobs WHERE type = 'test:flaky'");
    expect(row?.status).toBe("pending");
    expect(row?.attempts).toBe(1);
    expect(row?.last_error).toBe("temporary failure");
  });
});
