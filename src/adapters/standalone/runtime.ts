import { lookup } from "node:dns/promises";
import { join } from "node:path";
import type {
  AlarmScheduler,
  FirehoseHub,
  FirehoseSocket,
  ImageProcessor,
  MediaStore,
  SumiRuntime,
} from "../../ports/index.js";
import { runScheduledTasks, type CronRunSummary } from "../../jobs/runner.js";
import { LocalSqliteDatabase } from "./sqlite.js";
import { DiskMediaStore, S3MediaStore, type S3MediaStoreConfig } from "./media.js";
import { WasmImageProcessor } from "./images.js";

export interface StandaloneRuntimeOptions {
  dataDir: string;
  dbPath?: string;
  mediaDir?: string;
  s3?: S3MediaStoreConfig;
  siteUrl?: string;
  bootstrapToken?: string;
  trustProxy?: boolean;
  secrets?: Record<string, string | undefined>;
  enableImageProcessing?: boolean;
  enableAlarmTimers?: boolean;
  fetch?: typeof fetch;
}

export class LocalFirehoseHub implements FirehoseHub {
  private readonly sockets = new Set<FirehoseSocket>();

  add(socket: FirehoseSocket): void {
    this.sockets.add(socket);
  }

  remove(socket: FirehoseSocket): void {
    this.sockets.delete(socket);
  }

  broadcast(frame: Uint8Array): void {
    for (const socket of this.sockets) {
      try {
        socket.send(frame);
      } catch {
        this.sockets.delete(socket);
        try {
          socket.close(1011, "send failed");
        } catch {
          // ignore
        }
      }
    }
  }

  subscriberCount(): number {
    return this.sockets.size;
  }

  closeAll(): void {
    for (const socket of this.sockets) {
      try {
        socket.close(1001, "server shutting down");
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
  }
}

export interface StandaloneRuntimeHandle {
  runtime: SumiRuntime;
  firehoseHub: LocalFirehoseHub;
  runScheduled(nowIso?: string): Promise<CronRunSummary>;
  close(): Promise<void>;
}

const NOOP_IMAGES: ImageProcessor = {
  available: false,
  async resize() {
    return null;
  },
};

export async function createStandaloneRuntime(
  options: StandaloneRuntimeOptions
): Promise<StandaloneRuntimeHandle> {
  const dbPath = options.dbPath ?? join(options.dataDir, "sumi.sqlite");
  const mediaDir = options.mediaDir ?? join(options.dataDir, "media");
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);

  const db = await LocalSqliteDatabase.open(dbPath);
  const media: MediaStore = options.s3
    ? new S3MediaStore(options.s3, fetcher)
    : new DiskMediaStore(mediaDir);
  const images: ImageProcessor =
    options.enableImageProcessing === false ? NOOP_IMAGES : new WasmImageProcessor();

  const firehoseHub = new LocalFirehoseHub();
  let alarmTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAtMs: number | null = null;
  let closed = false;
  const pendingPromises = new Set<Promise<unknown>>();

  const alarms: AlarmScheduler = {
    schedule: async (runAtMs: number) => {
      if (closed || options.enableAlarmTimers === false) return;
      const target = Math.max(Date.now() + 250, runAtMs);
      if (scheduledAtMs !== null && scheduledAtMs <= target) return;
      if (alarmTimer) {
        clearTimeout(alarmTimer);
        alarmTimer = null;
      }
      scheduledAtMs = target;
      const delay = Math.max(10, target - Date.now());
      alarmTimer = setTimeout(() => {
        alarmTimer = null;
        scheduledAtMs = null;
        if (!closed) {
          void runScheduledTasks(runtime).catch(() => {});
        }
      }, delay);
      if (typeof alarmTimer === "object" && alarmTimer && "unref" in alarmTimer) {
        (alarmTimer as { unref?: () => void }).unref?.();
      }
    },
    waitUntil: (promise: Promise<unknown>) => {
      pendingPromises.add(promise);
      void promise.finally(() => pendingPromises.delete(promise));
    },
  };

  const trustProxy =
    options.trustProxy ??
    (process.env.SUMI_TRUST_PROXY === "1" || process.env.SUMI_TRUST_PROXY === "true");

  const resolveHostIps = async (hostname: string): Promise<string[]> => {
    // Only perform live OS DNS lookup when using the default live global fetch (not test mocks)
    if (options.fetch || runtime.fetch !== fetcher) {
      return [];
    }
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.map((r) => r.address);
  };

  const runtime: SumiRuntime = {
    runtime: "standalone",
    db,
    media,
    images,
    alarms,
    firehose: firehoseHub,
    config: {
      bootstrapToken: options.bootstrapToken,
      recoveryToken: options.secrets?.RECOVERY_TOKEN,
      siteUrl: options.siteUrl,
      trustProxy,
      secrets: options.secrets ?? {},
    },
    fetch: fetcher,
    resolveHostIps,
  };

  return {
    runtime,
    firehoseHub,
    runScheduled: (nowIso?: string) => runScheduledTasks(runtime, nowIso),
    close: async () => {
      if (closed) return;
      closed = true;
      if (alarmTimer) {
        clearTimeout(alarmTimer);
        alarmTimer = null;
      }
      firehoseHub.closeAll();
      await Promise.allSettled(Array.from(pendingPromises));
      db.close();
    },
  };
}
