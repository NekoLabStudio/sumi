import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { decodeFirst } from "@atcute/cbor";
import { createStandaloneRuntime } from "../src/adapters/standalone/runtime.js";
import { startStandaloneServer } from "../src/adapters/standalone/server.js";
import { runMigrations } from "../src/db/migrations.js";
import { createBearerToken } from "../src/db/auth.js";
import { updateSiteSettings } from "../src/db/site.js";

describe("Standalone HTTP + WebSocket firehose server", () => {
  let cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanupFns.reverse()) {
      await fn();
    }
    cleanupFns = [];
  });

  it("serves HTTP and streams ATProto subscribeRepos firehose frames (cursor replay + live broadcast)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sumi-v3-ws-"));
    const handle = await createStandaloneRuntime({
      dataDir: dir,
      enableAlarmTimers: false,
      enableImageProcessing: false,
    });
    const server = await startStandaloneServer(handle, { host: "127.0.0.1", port: 0 });
    cleanupFns.push(async () => {
      await server.close();
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    });

    await runMigrations(handle.runtime.db);
    await updateSiteSettings(
      handle.runtime.db,
      {
        title: "Live Server",
        url: server.url,
        author: "Writer",
        features: { atprotoPds: true },
        pdsConfig: { handle: "127.0.0.1", relayUrl: "", publishBskyPost: true, publishStandardDocument: true },
      },
      server.url
    );
    const { token } = await createBearerToken(handle.runtime.db, {
      name: "Admin",
      scopes: ["admin", "create", "update", "delete", "media"],
    });

    // Publish first post BEFORE WebSocket connects (tests cursor=1 backlog replay)
    const p1 = await fetch(`${server.url}/api/v1/posts`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "First Firehose Post", markdown: "Hello relay." }),
    });
    expect(p1.status).toBe(201);

    // Connect real WebSocket client with cursor=1
    const wsUrl = server.url.replace("http://", "ws://") + "/xrpc/com.atproto.sync.subscribeRepos?cursor=1";
    const receivedFrames: Uint8Array[] = [];

    const waitForFrames = (count: number) =>
      new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(() => rejectWait(new Error(`Timed out waiting for ${count} firehose frames`)), 4000);
        const check = () => {
          if (receivedFrames.length >= count) {
            clearTimeout(timer);
            resolveWait();
          }
        };
        ws.on("message", (data: Buffer) => {
          receivedFrames.push(new Uint8Array(data));
          check();
        });
        check();
      });

    const ws = new WebSocket(wsUrl);
    cleanupFns.push(async () => {
      ws.close();
    });

    const gotReplay = waitForFrames(1);
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });
    await gotReplay;

    const [h1, rest1] = decodeFirst(receivedFrames[0]!);
    const [b1] = decodeFirst(rest1);
    expect(h1).toEqual({ op: 1, t: "#commit" });
    expect((b1 as { seq: number }).seq).toBe(1);

    // Now publish a second post while subscribed -> should receive live frame seq=2
    const gotLive = waitForFrames(2);
    const p2 = await fetch(`${server.url}/api/v1/posts`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ markdown: "Live note over WebSocket!" }),
    });
    expect(p2.status).toBe(201);
    await gotLive;

    const [h2, rest2] = decodeFirst(receivedFrames[1]!);
    const [b2] = decodeFirst(rest2);
    expect(h2).toEqual({ op: 1, t: "#commit" });
    expect((b2 as { seq: number }).seq).toBe(2);
  });

  it("H-05: survives malformed Host headers with 400, enforces body size limits (413) and rejects firehose when PDS is disabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sumi-v3-dos-"));
    const handle = await createStandaloneRuntime({
      dataDir: dir,
      enableAlarmTimers: false,
      enableImageProcessing: false,
    });
    const server = await startStandaloneServer(handle, { host: "127.0.0.1", port: 0 });
    cleanupFns.push(async () => {
      await server.close();
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    });

    await runMigrations(handle.runtime.db);
    const port = Number(new URL(server.url).port);

    // 1. Raw HTTP request with malformed Host header must return 400 and not crash server
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write("GET / HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n");
      });
      let out = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        out += chunk;
      });
      sock.on("end", () => resolve(out));
      sock.on("error", reject);
    });
    expect(rawResponse).toContain("400");

    // Server is still alive and serves normal requests
    const healthRes = await fetch(`${server.url}/`);
    expect(healthRes.status).toBe(200);

    // 2. Oversized request body (> 2 MiB on standard API route) returns 413
    const bigBody = "a".repeat(2 * 1024 * 1024 + 4096);
    const bigRes = await fetch(`${server.url}/api/v1/posts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bigBody,
    });
    expect(bigRes.status).toBe(413);

    // Both media upload paths take large files (the auth check answers instead of a 413)
    for (const path of ["/media", "/api/v1/media"]) {
      const uploadRes = await fetch(`${server.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(3 * 1024 * 1024),
      });
      expect(uploadRes.status).not.toBe(413);
    }

    // 3. Firehose WS rejects upgrade when atprotoPds feature is disabled (default)
    const wsUrl = server.url.replace("http://", "ws://") + "/xrpc/com.atproto.sync.subscribeRepos";
    const wsRejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsUrl);
      ws.once("open", () => {
        ws.close();
        resolve(false);
      });
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode === 404 || res.statusCode === 403);
      });
      ws.once("error", () => resolve(true));
    });
    expect(wsRejected).toBe(true);
  });
});
