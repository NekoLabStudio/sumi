import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { HTTPException } from "hono/http-exception";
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
const LINGERING_CLOSE_MS = 2000;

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
    pathname === "/api/v1/media" ||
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

interface IncomingRequestParts {
  method: string;
  rawHost: string;
  rawPath: string;
  headers: Iterable<[string, string]>;
  socketAddress: string | null;
  body: ReadableStream<Uint8Array> | null;
}

/**
 * The address rate limiting should key on. Behind a trusted proxy this is the
 * last `X-Forwarded-For` entry (the peer the proxy itself saw); earlier
 * entries are client-supplied and trivially spoofed.
 */
function resolveClientAddress(forwardedFor: string | null, socketAddress: string | null, trustProxy: boolean): string | null {
  if (trustProxy && forwardedFor) {
    const last = forwardedFor.split(",").map((part) => part.trim()).filter(Boolean).pop();
    if (last) return last;
  }
  return socketAddress;
}

/** Set when a request body outgrows its limit mid-stream, so the server can answer 413 itself. */
interface BodyLimitState {
  exceeded: boolean;
}

function limitBodyStream(
  body: ReadableStream<Uint8Array>,
  maxBodyBytes: number,
  state: BodyLimitState
): ReadableStream<Uint8Array> {
  let receivedBytes = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        receivedBytes += chunk.byteLength;
        if (receivedBytes > maxBodyBytes) {
          state.exceeded = true;
          // An HTTPException lets the app answer 413 quietly instead of logging a server error
          controller.error(new HTTPException(413, { message: "Payload Too Large" }));
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
}

const PAYLOAD_TOO_LARGE_HEADERS = { "content-type": "text/plain; charset=utf-8" };

/**
 * Builds the Request the app sees from either server (Node or Bun), so both
 * apply the same Host validation, forwarded-protocol handling, client address
 * and body size limits.
 */
function buildAppRequest(
  parts: IncomingRequestParts,
  fallbackOrigin: string,
  trustProxy: boolean,
  bodyLimit: BodyLimitState = { exceeded: false }
): Request {
  const fallbackHost = new URL(fallbackOrigin).host;
  const rawHost = parts.rawHost.trim();
  if (rawHost && !SAFE_HOST_HEADER_RE.test(rawHost)) {
    throw new BadRequestError("Malformed Host header");
  }
  const host = rawHost || fallbackHost;

  const headers = new Headers();
  for (const [key, value] of parts.headers) {
    // Strip any client-spoofed internal remote-address header
    if (key.toLowerCase() === "x-sumi-remote-addr") continue;
    headers.append(key, value);
  }

  let proto = "http";
  if (trustProxy) {
    const first = headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim().toLowerCase();
    if (first === "https" || first === "http") {
      proto = first;
    }
  }

  const rawPath = parts.rawPath || "/";
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new BadRequestError("Malformed request target");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(`${proto}://${host}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}`);
  } catch {
    throw new BadRequestError("Malformed request URL");
  }

  const clientAddress = resolveClientAddress(headers.get("x-forwarded-for"), parts.socketAddress, trustProxy);
  if (clientAddress) {
    headers.set("x-sumi-remote-addr", clientAddress);
  }

  const method = parts.method;
  const hasBody = method !== "GET" && method !== "HEAD" && parts.body !== null;
  const maxBodyBytes = maxBodyBytesForPath(parsedUrl.pathname);
  if (hasBody) {
    const declaredLen = Number(headers.get("content-length") ?? "");
    if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      throw new PayloadTooLargeError();
    }
  }

  const init: RequestInit & { duplex?: "half" } = { method, headers };
  if (hasBody) {
    init.body = limitBodyStream(parts.body!, maxBodyBytes, bodyLimit);
    init.duplex = "half";
  }
  return new Request(parsedUrl.toString(), init);
}

function nodeHeaderEntries(req: IncomingMessage): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const v of value) entries.push([key, v]);
    } else if (value !== undefined) {
      entries.push([key, value]);
    }
  }
  return entries;
}

function nodeBodyStream(req: IncomingMessage): ReadableStream<Uint8Array> {
  // Node keeps emitting events after the stream is cancelled; forwarding them then would throw
  let open = true;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      req.on("data", (chunk: Buffer) => {
        if (open) controller.enqueue(new Uint8Array(chunk));
      });
      req.on("end", () => {
        if (open) {
          open = false;
          controller.close();
        }
      });
      req.on("error", (err) => {
        if (open) {
          open = false;
          controller.error(err);
        }
      });
    },
    cancel() {
      // Stop reading; the connection is closed once the 413 response is sent
      open = false;
      req.pause();
    },
  });
}

function buildNodeRequest(
  req: IncomingMessage,
  fallbackOrigin: string,
  trustProxy: boolean,
  bodyLimit?: BodyLimitState
): Request {
  const method = req.method ?? "GET";
  return buildAppRequest(
    {
      method,
      rawHost: typeof req.headers.host === "string" ? req.headers.host : "",
      rawPath: req.url ?? "/",
      headers: nodeHeaderEntries(req),
      socketAddress: req.socket?.remoteAddress ?? null,
      body: method !== "GET" && method !== "HEAD" ? nodeBodyStream(req) : null,
    },
    fallbackOrigin,
    trustProxy,
    bodyLimit
  );
}

function buildBunRequest(
  req: Request,
  socketAddress: string | null,
  fallbackOrigin: string,
  trustProxy: boolean,
  bodyLimit: BodyLimitState
): Request {
  const url = new URL(req.url);
  return buildAppRequest(
    {
      method: req.method,
      rawHost: req.headers.get("host") ?? "",
      rawPath: `${url.pathname}${url.search}`,
      headers: req.headers.entries(),
      socketAddress,
      body: req.body,
    },
    fallbackOrigin,
    trustProxy,
    bodyLimit
  );
}

function errorResponse(err: unknown): Response {
  if (err instanceof PayloadTooLargeError) {
    return new Response("Payload Too Large", { status: 413, headers: PAYLOAD_TOO_LARGE_HEADERS });
  }
  return new Response("Bad Request", { status: 400 });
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
    const fallbackOrigin = `http://${host}:${port}`;
    const server = bunGlobal.serve({
      hostname: host,
      port,
      maxRequestBodySize: LARGE_UPLOAD_MAX_BODY_BYTES,
      async fetch(
        req: Request,
        srv: {
          upgrade: (r: Request, opts?: unknown) => boolean;
          requestIP: (r: Request) => { address: string } | null;
        }
      ) {
        let appRequest: Request;
        const bodyLimit: BodyLimitState = { exceeded: false };
        try {
          appRequest = buildBunRequest(req, srv.requestIP(req)?.address ?? null, fallbackOrigin, trustProxy, bodyLimit);
        } catch (err) {
          return errorResponse(err);
        }
        const pathname = new URL(appRequest.url).pathname;
        if (
          pathname === FIREHOSE_PATH &&
          req.headers.get("upgrade")?.toLowerCase() === "websocket"
        ) {
          if (handle.firehoseHub.subscriberCount() >= MAX_FIREHOSE_SUBSCRIBERS) {
            return new Response("Too many firehose subscribers", { status: 503 });
          }
          const site = await getSiteSettings(
            handle.runtime.db,
            handle.runtime.config.siteUrl ?? new URL(appRequest.url).origin
          );
          if (!site.features.atprotoPds) {
            return new Response("Not Found", { status: 404 });
          }
          if (srv.upgrade(req, { data: { request: appRequest } })) {
            return undefined;
          }
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        try {
          const response = await app.fetch(appRequest);
          return bodyLimit.exceeded ? errorResponse(new PayloadTooLargeError()) : response;
        } catch (err) {
          if (bodyLimit.exceeded || err instanceof PayloadTooLargeError) return errorResponse(new PayloadTooLargeError());
          throw err;
        }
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
    const bodyLimit: BodyLimitState = { exceeded: false };
    let webRequest: Request;
    try {
      webRequest = buildNodeRequest(req, fallbackOrigin, trustProxy, bodyLimit);
    } catch (err) {
      void writeNodeResponse(res, errorResponse(err));
      return;
    }
    const tooLarge = () => {
      // Lingering close: closing with unread client data would reset the connection and
      // discard the 413 before the client reads it, so drain briefly before closing.
      res.on("finish", () => {
        req.resume();
        setTimeout(() => req.destroy(), LINGERING_CLOSE_MS).unref();
      });
      return writeNodeResponse(res, errorResponse(new PayloadTooLargeError()));
    };
    void Promise.resolve(app.fetch(webRequest))
      .then((response) => (bodyLimit.exceeded ? tooLarge() : writeNodeResponse(res, response)))
      .catch((err) => {
        if (res.headersSent) {
          res.end();
        } else if (bodyLimit.exceeded || err instanceof PayloadTooLargeError) {
          void tooLarge();
        } else {
          res.statusCode = 500;
          res.end("Internal Server Error");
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
