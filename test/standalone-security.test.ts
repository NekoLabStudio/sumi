import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStandaloneRuntime } from "../src/adapters/standalone/runtime.js";
import { startStandaloneServer } from "../src/adapters/standalone/server.js";
import { createBearerToken } from "../src/db/auth.js";
import { runMigrations } from "../src/db/migrations.js";

describe("Standalone server request hardening and bootstrap key lifecycle", () => {
  let cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanupFns.reverse()) {
      await fn();
    }
    cleanupFns = [];
  });

  async function startServer(options: { trustProxy?: boolean; bootstrapToken?: string } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "sumi-v3-sec-"));
    const handle = await createStandaloneRuntime({
      dataDir: dir,
      enableAlarmTimers: false,
      enableImageProcessing: false,
      ...options,
    });
    await runMigrations(handle.runtime.db);
    const server = await startStandaloneServer(handle, { host: "127.0.0.1", port: 0 });
    cleanupFns.push(async () => {
      await server.close();
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    });
    return { handle, server };
  }

  async function failedLoginKey(serverUrl: string, db: { query: <T>(sql: string) => Promise<T[]> }, headers: Record<string, string>) {
    const res = await fetch(`${serverUrl}/auth/password/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: serverUrl, ...headers },
      body: JSON.stringify({ username: "nobody", password: "wrong password here" }),
    });
    expect(res.status).toBe(401);
    const rows = await db.query<{ key: string }>("SELECT key FROM auth_rate_limits WHERE key LIKE 'login:%' AND key != 'login:owner'");
    return rows.map((r) => r.key);
  }

  it("keys rate limits on the socket address, ignoring client-supplied address headers", async () => {
    const { handle, server } = await startServer();
    const keys = await failedLoginKey(server.url, handle.runtime.db, {
      "x-sumi-remote-addr": "9.9.9.9",
      "x-forwarded-for": "8.8.8.8",
    });
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^login:(?:::ffff:)?127\.0\.0\.1$/);
  });

  it("behind a trusted proxy, keys rate limits on the address the proxy saw, not the client's claim", async () => {
    const { handle, server } = await startServer({ trustProxy: true });
    const keys = await failedLoginKey(server.url, handle.runtime.db, {
      "x-forwarded-for": "6.6.6.6, 203.0.113.7",
    });
    expect(keys).toEqual(["login:203.0.113.7"]);
  });

  it("answers 413 when a body without a Content-Length outgrows its limit", async () => {
    const { handle, server } = await startServer();
    const { token } = await createBearerToken(handle.runtime.db, { name: "Admin", scopes: ["admin"] });
    const { port } = new URL(server.url);
    const response = await new Promise<string>((resolveResponse, rejectResponse) => {
      const socket = createConnection({ host: "127.0.0.1", port: Number(port) });
      let received = "";
      const timer = setTimeout(() => {
        socket.destroy();
        rejectResponse(new Error(`No response (received ${JSON.stringify(received)})`));
      }, 5000);
      socket.on("data", (data) => {
        received += data.toString("latin1");
        if (received.includes("\r\n\r\n")) {
          clearTimeout(timer);
          socket.destroy();
          resolveResponse(received);
        }
      });
      socket.on("error", () => {
        // Reported through the timeout above if no response arrived
      });
      socket.write(
        `POST /api/v1/posts HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\n` +
          "Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
      );
      const chunk = "a".repeat(256 * 1024);
      for (let i = 0; i < 12; i++) {
        socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
      }
      socket.write("0\r\n\r\n");
    });
    expect(response.split("\r\n", 1)[0]).toBe("HTTP/1.1 413 Payload Too Large");
    const posts = await handle.runtime.db.query("SELECT id FROM posts");
    expect(posts).toHaveLength(0);
  });

  it("accepts the bootstrap key only until the site has its first permanent credential", async () => {
    const bootstrapToken = "sumi-bootstrap-test-key-0123456789";
    const { server } = await startServer({ bootstrapToken });
    const asBootstrap = { authorization: `Bearer ${bootstrapToken}`, "content-type": "application/json" };

    const before = await fetch(`${server.url}/api/v1/tokens`, { headers: asBootstrap });
    expect(before.status).toBe(200);

    const minted = await fetch(`${server.url}/api/v1/tokens`, {
      method: "POST",
      headers: asBootstrap,
      body: JSON.stringify({ name: "Permanent", scopes: ["admin", "create", "update", "delete", "media"] }),
    });
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };

    const after = await fetch(`${server.url}/api/v1/tokens`, { headers: asBootstrap });
    expect(after.status).toBe(401);

    const login = await fetch(`${server.url}/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.url },
      body: JSON.stringify({ token: bootstrapToken }),
    });
    expect(login.status).toBe(401);

    const permanent = await fetch(`${server.url}/api/v1/tokens`, { headers: { authorization: `Bearer ${token}` } });
    expect(permanent.status).toBe(200);
  });
});
