import { DurableObject } from "cloudflare:workers";
import type { CloudflareEnv } from "../../env.js";
import type { AlarmScheduler, FirehoseHub, FirehoseSocket, SumiRuntime } from "../../ports/index.js";
import { createApp } from "../../routes.js";
import { runScheduledTasks, type CronRunSummary } from "../../jobs/runner.js";
import { DurableObjectSqlDatabase } from "./sql.js";
import { R2MediaStore } from "./r2.js";
import { CloudflareImageProcessor } from "./images.js";

function extractSecrets(env: CloudflareEnv): Record<string, string | undefined> {
  const secrets: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      secrets[key] = value;
    }
  }
  return secrets;
}

export class SumiSiteObject extends DurableObject<CloudflareEnv> {
  readonly runtime: SumiRuntime;
  private readonly app: ReturnType<typeof createApp>;

  constructor(ctx: DurableObjectState, env: CloudflareEnv) {
    super(ctx, env);

    const db = new DurableObjectSqlDatabase(ctx.storage);
    const media = env.MEDIA ? new R2MediaStore(env.MEDIA) : null;
    const images = new CloudflareImageProcessor(env.IMAGES);

    const alarms: AlarmScheduler = {
      schedule: async (runAtMs: number) => {
        const current = await ctx.storage.getAlarm();
        const target = Math.max(Date.now() + 250, runAtMs);
        if (current === null || target < current) {
          await ctx.storage.setAlarm(target);
        }
      },
      waitUntil: (promise: Promise<unknown>) => {
        ctx.waitUntil(promise);
      },
    };

    const firehose: FirehoseHub = {
      broadcast: (frame: Uint8Array) => {
        const sockets = ctx.getWebSockets("firehose");
        for (const ws of sockets) {
          try {
            ws.send(frame);
          } catch {
            try {
              ws.close(1011, "send failed");
            } catch {
              // ignore
            }
          }
        }
      },
      subscriberCount: () => ctx.getWebSockets("firehose").length,
      acceptUpgrade: (request: Request, onConnect?: (socket: FirehoseSocket) => void | Promise<void>) => {
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return null;
        }
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        ctx.acceptWebSocket(server, ["firehose"]);
        if (onConnect) {
          const wrapped: FirehoseSocket = {
            send: (data) => server.send(data),
            close: (code, reason) => server.close(code, reason),
          };
          const res = onConnect(wrapped);
          if (res instanceof Promise) {
            ctx.waitUntil(res);
          }
        }
        return new Response(null, { status: 101, webSocket: client });
      },
    };

    this.runtime = {
      runtime: "cloudflare",
      db,
      media,
      images,
      alarms,
      firehose,
      config: {
        bootstrapToken: env.BOOTSTRAP_TOKEN,
        recoveryToken: env.RECOVERY_TOKEN,
        siteUrl: env.SITE_URL,
        secrets: extractSecrets(env),
      },
      fetch: globalThis.fetch.bind(globalThis),
    };

    this.app = createApp(this.runtime);
  }

  override async fetch(request: Request): Promise<Response> {
    return this.app.fetch(request);
  }

  override async alarm(): Promise<void> {
    await runScheduledTasks(this.runtime);
  }

  async runScheduled(nowIso?: string): Promise<CronRunSummary> {
    return runScheduledTasks(this.runtime, nowIso);
  }

  override webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): void {
    // Firehose is server -> client push only; ignore incoming frames.
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  override webSocketError(ws: WebSocket): void {
    try {
      ws.close(1011, "socket error");
    } catch {
      // ignore
    }
  }
}
