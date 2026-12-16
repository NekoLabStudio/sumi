import { env as rawEnv } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { CloudflareEnv } from "../src/env.js";
import type { SumiSiteObject } from "../src/adapters/cloudflare/site-object.js";
import { resetMigrationCache, runMigrations } from "../src/db/migrations.js";
import { createBearerToken, createSession } from "../src/db/auth.js";
import { updateSiteSettings } from "../src/db/site.js";
import { enqueueJob } from "../src/db/jobs.js";
import type { CronRunSummary } from "../src/jobs/runner.js";

export interface TestHarness {
  readonly adapter: "cloudflare" | "standalone";
  request(path: string, init?: RequestInit): Promise<Response>;
  runScheduled(nowIso?: string): Promise<CronRunSummary>;
  createAdminToken(name?: string): Promise<string>;
  createSessionCookie(): Promise<string>;
  enqueueJob(
    type: string,
    payload: Record<string, unknown>,
    options?: { maxAttempts?: number; runAt?: string }
  ): Promise<string>;
  queryDb<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  firstDb<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  executeDb(sql: string, params?: unknown[]): Promise<void>;
  setMockFetch(fn: typeof fetch | null): Promise<void>;
  setSecret(key: string, value: string | undefined): Promise<void>;
  setReleasePublicKey(spkiB64: string | undefined): Promise<void>;
  setMediaEnabled(enabled: boolean): Promise<void>;
  deleteMedia(key: string): Promise<void>;
  cleanup(): Promise<void>;
}

let suiteCounter = 0;

export async function createTestHarness(): Promise<TestHarness> {
  const env = rawEnv as unknown as CloudflareEnv;
  const objectName = `test-site-${Date.now()}-${++suiteCounter}`;
  const id = env.SITE.idFromName(objectName);
  const stub = env.SITE.get(id) as DurableObjectStub<SumiSiteObject>;

  const originalMedia = await runInDurableObject(stub, async (instance: SumiSiteObject) => {
    const media = instance.runtime.media;
    resetMigrationCache();
    await runMigrations(instance.runtime.db);
    await updateSiteSettings(
      instance.runtime.db,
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
    return media !== null;
  });

  let savedMedia: unknown = null;
  const defaultFetch = globalThis.fetch.bind(globalThis);

  return {
    adapter: "cloudflare",
    async request(path: string, init: RequestInit = {}): Promise<Response> {
      const url = path.startsWith("http") ? path : `https://example.test${path}`;
      return stub.fetch(new Request(url, { redirect: "manual", ...init }));
    },
    async runScheduled(nowIso?: string): Promise<CronRunSummary> {
      return stub.runScheduled(nowIso);
    },
    async createAdminToken(name = "Sample Client"): Promise<string> {
      return runInDurableObject(stub, async (instance: SumiSiteObject) => {
        const { token } = await createBearerToken(instance.runtime.db, {
          name,
          scopes: ["admin", "create", "update", "delete", "media"],
        });
        return token;
      });
    },
    async createSessionCookie(): Promise<string> {
      return runInDurableObject(stub, async (instance: SumiSiteObject) => {
        const token = await createSession(instance.runtime.db);
        return `sumi_session=${token}`;
      });
    },
    async enqueueJob(type, payload, options): Promise<string> {
      return runInDurableObject(stub, async (instance: SumiSiteObject) => {
        const job = await enqueueJob(instance.runtime.db, type, payload, {
          ...options,
          alarms: instance.runtime.alarms,
        });
        return job.id;
      });
    },
    async queryDb<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      return runInDurableObject(stub, async (instance: SumiSiteObject) => {
        return instance.runtime.db.query<T>(sql, params);
      });
    },
    async firstDb<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      return runInDurableObject(stub, async (instance: SumiSiteObject) => {
        return instance.runtime.db.first<T>(sql, params);
      });
    },
    async executeDb(sql: string, params: unknown[] = []): Promise<void> {
      await runInDurableObject(stub, async (instance: SumiSiteObject) => {
        await instance.runtime.db.execute(sql, params);
      });
    },
    async setMockFetch(fn: typeof fetch | null): Promise<void> {
      await runInDurableObject(stub, async (instance: SumiSiteObject) => {
        instance.runtime.fetch = fn ?? defaultFetch;
      });
    },
    async setSecret(key: string, value: string | undefined): Promise<void> {
      await runInDurableObject(stub, async (instance: SumiSiteObject) => {
        instance.runtime.config.secrets[key] = value;
      });
    },
    async setReleasePublicKey(spkiB64: string | undefined): Promise<void> {
      await runInDurableObject(stub, async (instance: SumiSiteObject) => {
        instance.runtime.config.releasePublicKeySpkiB64 = spkiB64;
      });
    },
    async deleteMedia(key: string) {
      await runInDurableObject(stub, async (instance: SumiSiteObject) => {
        await instance.runtime.media!.delete(key);
      });
    },
    async setMediaEnabled(enabled: boolean): Promise<void> {
      if (!originalMedia) return;
      await runInDurableObject(stub, async (instance: SumiSiteObject) => {
        if (!enabled) {
          if (instance.runtime.media) {
            savedMedia = instance.runtime.media;
            instance.runtime.media = null;
          }
        } else if (!instance.runtime.media && savedMedia) {
          instance.runtime.media = savedMedia as SumiSiteObject["runtime"]["media"];
        }
      });
    },
    async cleanup(): Promise<void> {
      // Durable Object storage is isolated per unique name in vitest-plugin.
    },
  };
}
