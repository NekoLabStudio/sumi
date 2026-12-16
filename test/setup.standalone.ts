import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStandaloneRuntime } from "../src/adapters/standalone/runtime.js";
import { createApp } from "../src/routes.js";
import { resetMigrationCache, runMigrations } from "../src/db/migrations.js";
import { createBearerToken, createSession } from "../src/db/auth.js";
import { updateSiteSettings } from "../src/db/site.js";
import { enqueueJob } from "../src/db/jobs.js";
import type { CronRunSummary } from "../src/jobs/runner.js";
import type { TestHarness } from "./setup.js";

export type { TestHarness };

export async function createTestHarness(): Promise<TestHarness> {
  const tempDir = await mkdtemp(join(tmpdir(), "sumi-v3-test-"));
  const handle = await createStandaloneRuntime({
    dataDir: tempDir,
    siteUrl: "https://example.test",
    enableAlarmTimers: false,
  });
  const app = createApp(handle.runtime);
  const originalMedia = handle.runtime.media;
  const defaultFetch = globalThis.fetch.bind(globalThis);

  resetMigrationCache();
  await runMigrations(handle.runtime.db);
  await updateSiteSettings(
    handle.runtime.db,
    {
      title: "Test Journal",
      url: "https://example.test",
      author: "Writer",
      description: "Notes and photographs.",
      urlStyle: "dated",
      themeId: "editorial",
    },
    "https://example.test"
  );

  return {
    adapter: "standalone",
    async request(path: string, init: RequestInit = {}): Promise<Response> {
      const url = path.startsWith("http") ? path : `https://example.test${path}`;
      return app.fetch(new Request(url, init));
    },
    async runScheduled(nowIso?: string): Promise<CronRunSummary> {
      return handle.runScheduled(nowIso);
    },
    async createAdminToken(name = "Sample Client"): Promise<string> {
      const { token } = await createBearerToken(handle.runtime.db, {
        name,
        scopes: ["admin", "create", "update", "delete", "media"],
      });
      return token;
    },
    async createSessionCookie(): Promise<string> {
      const token = await createSession(handle.runtime.db);
      return `sumi_session=${token}`;
    },
    async enqueueJob(type, payload, options): Promise<string> {
      const job = await enqueueJob(handle.runtime.db, type, payload, {
        ...options,
        alarms: handle.runtime.alarms,
      });
      return job.id;
    },
    async queryDb<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      return handle.runtime.db.query<T>(sql, params);
    },
    async firstDb<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      return handle.runtime.db.first<T>(sql, params);
    },
    async executeDb(sql: string, params: unknown[] = []): Promise<void> {
      await handle.runtime.db.execute(sql, params);
    },
    async setMockFetch(fn: typeof fetch | null): Promise<void> {
      handle.runtime.fetch = fn ?? defaultFetch;
    },
    async setSecret(key: string, value: string | undefined): Promise<void> {
      handle.runtime.config.secrets[key] = value;
    },
    async setReleasePublicKey(spkiB64: string | undefined): Promise<void> {
      handle.runtime.config.releasePublicKeySpkiB64 = spkiB64;
    },
    async deleteMedia(key: string) {
      await handle.runtime.media!.delete(key);
    },
    async setMediaEnabled(enabled: boolean): Promise<void> {
      handle.runtime.media = enabled ? originalMedia : null;
    },
    async cleanup(): Promise<void> {
      await handle.close();
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}
