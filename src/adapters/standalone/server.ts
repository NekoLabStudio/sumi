import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { createApp } from "../../routes.js";
import { getSiteSettings } from "../../db/site.js";
import { replayFirehoseToSocket } from "../../pds/xrpc.js";
import type { FirehoseSocket } from "../../ports/index.js";
import type { StandaloneRuntimeHandle } from "./runtime.js";

export interface StandaloneServerOptions {
  host?: string;
  port?: number;
  onFirehoseConnect?: (
    request: Request,
    socket: FirehoseSocket
  ) => void | Promise<void>;
}

export interface RunningStandaloneServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

const FIREHOSE_PATH = "/xrpc/com.atproto.sync.subscribeRepos";
const MAX_FIREHOSE_SUBSCRIBERS = 50;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const LARGE_UPLOAD_MAX_BODY_BYTES = 50 * 1024 * 1024;
const SAFE_HOST_HEADER_RE = /^[a-z0-9.\-:\[\]]+$/i;

class BadRequestError extends Error {
  constructor(message = "Bad Request") {
    super(message);
    this.name = "BadRequestError";
  }
}

class PayloadTooLargeError extends Error {
  constructor(message = "Payload Too Large") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

function maxBodyBytesForPath(pathname: string): number {
  if (
    pathname === "/media" ||
    pathname.startsWith("/api/v1/import") ||
    pathname.startsWith("/api/v1/backups") ||
    pathname.startsWith("/api/v1/themes") ||
    pathname.startsWith("/api/v1/migrate") ||
    pathname.startsWith("/xrpc/com.atproto.repo.")
  ) {
    return LARGE_UPLOAD_MAX_BODY_BYTES;
  }
  return DEFAULT_MAX_BODY_BYTES;
}

function buildNodeRequest(
  req: IncomingMessage,
  fallbackOrigin: string,
  trustProxy: boolean
): Request {
  const fallbackHost = new URL(fallbackOrigin).host;
  const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
  if (rawHost && !SAFE_HOST_HEADER_RE.test(rawHost)) {
    throw new BadRequestError("Malformed Host header");
  }
  const host = rawHost || fallbackHost;

  let proto = "http";
  if (trustProxy && typeof req.headers["x-forwarded-proto"] === "string") {
    const first = req.headers["x-forwarded-proto"].split(",", 1)[0]?.trim().toLowerCase();
    if (first === "https" || first === "http") {
      proto = first;
    }
  }

  const rawPath = req.url ?? "/";
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new BadRequestError("Malformed request target");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(`${proto}://${host}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}`);
  } catch {
    throw new BadRequestError("Malformed request URL");
  }

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    // Strip any client-spoofed internal remote-address header
    if (key.toLowerCase() === "x-sumi-remote-addr") continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  if (req.socket?.remoteAddress) {
    headers.set("x-sumi-remote-addr", req.socket.remoteAddress);
  }

  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const maxBodyBytes = maxBodyBytesForPath(parsedUrl.pathname);
  if (hasBody) {
    const declaredLen = Number(req.headers["content-length"] ?? "");
    if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      throw new PayloadTooLargeError();
    }
  }

  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
  };
  if (hasBody) {
    let receivedBytes = 0;
    init.body = new ReadableStream<Uint8Array>({
      start(controller) {
        req.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.byteLength;
          if (receivedBytes > maxBodyBytes) {
            req.destroy();
            controller.error(new PayloadTooLargeError());
            return;
          }
          controller.enqueue(new Uint8Array(chunk));
        });
        req.on("end", () => controller.close());
        req.on("error", (err) => controller.error(err));
      },
    });
    init.duplex = "half";
  }
  return new Request(parsedUrl.toString(), init);
}

async function writeNodeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") {
      const existing = res.getHeader("set-cookie");
      if (Array.isArray(existing)) {
        res.setHeader("set-cookie", [...existing, value]);
      } else if (typeof existing === "string") {
        res.setHeader("set-cookie", [existing, value]);
      } else {
        res.setHeader("set-cookie", [value]);
      }
    } else {
      res.setHeader(key, value);
    }
  });

  if (!response.body) {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        res.write(value);
      }
    }
  } finally {
    reader.releaseLock();
    res.end();
  }
}

export async function startStandaloneServer(
  handle: StandaloneRuntimeHandle,
  options: StandaloneServerOptions = {}
): Promise<RunningStandaloneServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3000;
  const app = createApp(handle.runtime);
  const trustProxy = Boolean(handle.runtime.config.trustProxy);
  const onFirehoseConnect =
    options.onFirehoseConnect ??
    ((req: Request, socket: FirehoseSocket) => replayFirehoseToSocket(handle.runtime, req.url, socket));

  const bunGlobal = (globalThis as {
    Bun?: {
      serve: (opts: unknown) => {
        port: number;
        stop: (closeActive?: boolean) => void;
      };
    };
  }).Bun;

  if (bunGlobal) {
    const server = bunGlobal.serve({
      hostname: host,
      port,
      maxRequestBodySize: LARGE_UPLOAD_MAX_BODY_BYTES,
      async fetch(req: Request, srv: { upgrade: (r: Request, opts?: unknown) => boolean }) {
        let pathname = "/";
        try {
          pathname = new URL(req.url).pathname;
        } catch {
          return new Response("Bad Request", { status: 400 });
        }
        if (
          pathname === FIREHOSE_PATH &&
          req.headers.get("upgrade")?.toLowerCase() === "websocket"
        ) {
          if (handle.firehoseHub.subscriberCount() >= MAX_FIREHOSE_SUBSCRIBERS) {
            return new Response("Too many firehose subscribers", { status: 503 });
          }
          const site = await getSiteSettings(
            handle.runtime.db,
            handle.runtime.config.siteUrl ?? new URL(req.url).origin
          );
          if (!site.features.atprotoPds) {
            return new Response("Not Found", { status: 404 });
          }
          if (srv.upgrade(req, { data: { request: req } })) {
            return undefined;
          }
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        return app.fetch(req);
      },
      websocket: {
        maxPayloadLength: 1024,
        open(ws: {
          send: (d: Uint8Array | string) => void;
          close: (c?: number, r?: string) => void;
          data?: { request?: Request; wrapped?: FirehoseSocket };
        }) {
          const wrapped: FirehoseSocket = {
            send: (data) => ws.send(data),
            close: (code, reason) => ws.close(code, reason),
          };
          if (ws.data) {
            ws.data.wrapped = wrapped;
          }
          handle.firehoseHub.add(wrapped);
          if (ws.data?.request) {
            void onFirehoseConnect(ws.data.request, wrapped);
          }
        },
        message() {
          // Server-push firehose only
        },
        close(ws: { data?: { wrapped?: FirehoseSocket } }) {
          if (ws.data?.wrapped) {
            handle.firehoseHub.remove(ws.data.wrapped);
          }
        },
      },
    });
    const actualPort = server.port;
    return {
      url: `http://${host}:${actualPort}`,
      port: actualPort,
      close: async () => {
        server.stop(true);
      },
    };
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const server = createServer((req, res) => {
    const fallbackOrigin = `http://${host}:${port}`;
    let webRequest: Request;
    try {
      webRequest = buildNodeRequest(req, fallbackOrigin, trustProxy);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.statusCode = 413;
        res.end("Payload Too Large");
        return;
      }
      res.statusCode = 400;
      res.end("Bad Request");
      return;
    }
    void Promise.resolve(app.fetch(webRequest))
      .then((response) => writeNodeResponse(res, response))
      .catch((err) => {
        if (!res.headersSent) {
          if (err instanceof PayloadTooLargeError) {
            res.statusCode = 413;
            res.end("Payload Too Large");
          } else {
            res.statusCode = 500;
            res.end("Internal Server Error");
          }
        } else {
          res.end();
        }
      });
  });

  server.on("upgrade", (req, socket, head) => {
    const fallbackOrigin = `http://${host}:${port}`;
    let webReq: Request;
    let pathname: string;
    try {
      webReq = buildNodeRequest(req, fallbackOrigin, trustProxy);
      pathname = new URL(webReq.url).pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== FIREHOSE_PATH) {
      socket.destroy();
      return;
    }
    if (handle.firehoseHub.subscriberCount() >= MAX_FIREHOSE_SUBSCRIBERS) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      socket.destroy();
      return;
    }
    void getSiteSettings(handle.runtime.db, handle.runtime.config.siteUrl ?? fallbackOrigin)
      .then((site) => {
        if (!site.features.atprotoPds) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws: WsSocket) => {
          const wrapped: FirehoseSocket = {
            send: (data) => {
              if (ws.readyState === ws.OPEN) {
                ws.send(data);
              }
            },
            close: (code, reason) => ws.close(code, reason),
          };
          handle.firehoseHub.add(wrapped);
          ws.on("close", () => handle.firehoseHub.remove(wrapped));
          ws.on("error", () => handle.firehoseHub.remove(wrapped));
          void onFirehoseConnect(webReq, wrapped);
        });
      })
      .catch(() => {
        socket.destroy();
      });
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(port, host, () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    close: async () => {
      for (const client of wss.clients) {
        client.close(1001, "shutdown");
      }
      wss.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
