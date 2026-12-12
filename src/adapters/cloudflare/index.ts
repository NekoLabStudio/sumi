import type { CloudflareEnv } from "../../env.js";
import { parseHttpRangeHeader } from "../../ports/index.js";
import { getBuiltinTheme } from "../../themes/registry.js";
import { decodeThemeFileBody, themeFileContentType } from "../../themes/files.js";
import { resolveCanonicalWwwRedirect } from "../../routes.js";
import { isInlineSafeMediaMime } from "../../media/dimensions.js";
import { SumiSiteObject } from "./site-object.js";

export { SumiSiteObject };

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function getEdgeCache(): Cache | null {
  try {
    const cacheStorage = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
    return cacheStorage?.default ?? null;
  } catch {
    return null;
  }
}

function makeCacheRequest(request: Request): Request {
  return new Request(request.url, { method: "GET" });
}

function buildR2Response(
  object: R2ObjectBody,
  method: string,
  cacheControl: string,
  fallbackContentType?: string,
  range?: { start?: number; end?: number },
  sandboxMedia = false
): Response {
  const headers = new Headers();
  const servedMime = object.httpMetadata?.contentType || fallbackContentType || "application/octet-stream";
  headers.set("content-type", servedMime);
  headers.set("x-content-type-options", "nosniff");
  if (sandboxMedia) {
    headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    if (!isInlineSafeMediaMime(servedMime)) {
      headers.set("content-disposition", "attachment");
    }
  }
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", cacheControl);
  headers.set("accept-ranges", "bytes");

  if (range && object.range && "offset" in object.range && "length" in object.range) {
    const start = object.range.offset ?? 0;
    const length = object.range.length ?? Math.max(0, object.size - start);
    const end = start + length - 1;
    headers.set("content-range", `bytes ${start}-${end}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(method === "HEAD" ? null : object.body, { status: 206, headers });
  }

  headers.set("content-length", String(object.size));
  return new Response(method === "HEAD" ? null : object.body, { status: 200, headers });
}

async function handleDirectMediaRequest(
  request: Request,
  env: CloudflareEnv,
  ctx: ExecutionContext
): Promise<Response | null> {
  if (!env.MEDIA) return null;
  const url = new URL(request.url);
  let key: string;
  try {
    key = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  if (!key.startsWith("media/")) return null;

  const rangeHeader = request.headers.get("range");
  const parsedRange = parseHttpRangeHeader(rangeHeader);
  const cache = !rangeHeader ? getEdgeCache() : null;
  const cacheReq = cache ? makeCacheRequest(request) : null;

  if (cache && cacheReq) {
    const hit = await cache.match(cacheReq);
    if (hit) {
      return request.method === "HEAD"
        ? new Response(null, { status: hit.status, headers: hit.headers })
        : hit;
    }
  }

  if (parsedRange.kind === "unsatisfiable") {
    const head = await env.MEDIA.head(key);
    if (!head) return new Response("Not Found", { status: 404 });
    return new Response(null, {
      status: 416,
      headers: {
        "content-range": `bytes */${head.size}`,
        "accept-ranges": "bytes",
      },
    });
  }

  const r2Range =
    parsedRange.kind === "range"
      ? parsedRange.range.start !== undefined && parsedRange.range.end !== undefined
        ? { offset: parsedRange.range.start, length: parsedRange.range.end - parsedRange.range.start + 1 }
        : parsedRange.range.start !== undefined
          ? { offset: parsedRange.range.start }
          : parsedRange.range.end !== undefined
            ? { suffix: parsedRange.range.end }
            : undefined
      : undefined;

  const object = await env.MEDIA.get(key, r2Range ? { range: r2Range } : undefined);
  if (!object) {
    if (parsedRange.kind === "range") {
      const head = await env.MEDIA.head(key);
      if (head) {
        return new Response(null, {
          status: 416,
          headers: {
            "content-range": `bytes */${head.size}`,
            "accept-ranges": "bytes",
          },
        });
      }
    }
    return new Response("Not Found", { status: 404 });
  }

  if (parsedRange.kind === "range" && parsedRange.range.start !== undefined && parsedRange.range.start >= object.size) {
    return new Response(null, {
      status: 416,
      headers: {
        "content-range": `bytes */${object.size}`,
        "accept-ranges": "bytes",
      },
    });
  }

  const response = buildR2Response(
    object,
    request.method,
    IMMUTABLE_CACHE_CONTROL,
    undefined,
    parsedRange.kind === "range" ? parsedRange.range : undefined,
    true
  );

  if (cache && cacheReq && response.status === 200 && request.method === "GET") {
    ctx.waitUntil(cache.put(cacheReq, response.clone()));
  }
  return response;
}

async function handleDirectThemeAssetRequest(
  request: Request,
  env: CloudflareEnv,
  ctx: ExecutionContext
): Promise<Response | null> {
  const url = new URL(request.url);
  const versionedMatch = /^\/_sumi\/theme\/([^/]+)\/v\/([^/]+)\/(.+)$/.exec(url.pathname);
  const unversionedMatch = !versionedMatch ? /^\/_sumi\/theme\/([^/]+)\/(.+)$/.exec(url.pathname) : null;
  if (!versionedMatch && !unversionedMatch) return null;

  let themeId: string;
  let version: string | null;
  let assetPath: string;
  try {
    themeId = decodeURIComponent((versionedMatch ?? unversionedMatch)![1]!);
    version = versionedMatch ? decodeURIComponent(versionedMatch[2]!) : null;
    assetPath = decodeURIComponent(versionedMatch ? versionedMatch[3]! : unversionedMatch![2]!);
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  if (!themeId || !assetPath || assetPath.toLowerCase().endsWith(".liquid")) {
    return new Response("Not Found", { status: 404 });
  }

  const cache = getEdgeCache();
  const cacheReq = cache ? makeCacheRequest(request) : null;
  if (cache && cacheReq) {
    const hit = await cache.match(cacheReq);
    if (hit) {
      return request.method === "HEAD"
        ? new Response(null, { status: hit.status, headers: hit.headers })
        : hit;
    }
  }

  const cacheControl = version
    ? IMMUTABLE_CACHE_CONTROL
    : "public, max-age=3600, stale-while-revalidate=86400";

  // 1. Built-in themes are bundled right inside the Worker script: serve directly with zero DO/R2 I/O.
  const builtin = getBuiltinTheme(themeId);
  if (builtin) {
    const content = Object.hasOwn(builtin.files, assetPath) ? builtin.files[assetPath] : undefined;
    if (content === undefined) return new Response("Not Found", { status: 404 });
    const decoded = decodeThemeFileBody(content);
    const body = decoded instanceof Uint8Array ? decoded.slice().buffer : decoded;
    const response = new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "content-type": themeFileContentType(assetPath),
        "cache-control": cacheControl,
      },
    });
    if (cache && cacheReq && request.method === "GET") {
      ctx.waitUntil(cache.put(cacheReq, response.clone()));
    }
    return response;
  }

  // 2. Versioned custom theme assets live directly in R2 at themes/<id>/<version>/<asset>: zero DO wake!
  if (version && env.MEDIA) {
    const storageKey = `themes/${themeId}/${version}/${assetPath.replace(/^\/+/, "")}`;
    const object = await env.MEDIA.get(storageKey);
    if (object) {
      const response = buildR2Response(
        object,
        request.method,
        IMMUTABLE_CACHE_CONTROL,
        themeFileContentType(assetPath)
      );
      if (cache && cacheReq && request.method === "GET") {
        ctx.waitUntil(cache.put(cacheReq, response.clone()));
      }
      return response;
    }
  }

  // Fall through to DO (e.g. unversioned custom theme asset or editorial fallback stylesheet).
  return null;
}

function isEligibleForStaticEdgeCache(request: Request, pathname: string): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.has("authorization") || request.headers.has("cookie")) return false;
  if (
    pathname.startsWith("/admin") ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/micropub") ||
    pathname.startsWith("/mcp") ||
    pathname.startsWith("/xrpc/") ||
    pathname.startsWith("/inbox") ||
    pathname.startsWith("/users/")
  ) {
    return false;
  }
  const accept = (request.headers.get("accept") || "").toLowerCase();
  if (
    accept.includes("application/activity+json") ||
    accept.includes("application/ld+json") ||
    accept.includes("text/markdown") ||
    accept.includes("text/x-markdown")
  ) {
    return false;
  }
  return true;
}

export default {
  async fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 0. Redirect www <-> apex at the edge when SITE_URL is configured (zero Durable Object wake-ups).
    const wwwRedirect = resolveCanonicalWwwRedirect(url, env.SITE_URL);
    if (wwwRedirect) {
      const status = request.method === "GET" || request.method === "HEAD" ? 301 : 308;
      return Response.redirect(wwwRedirect, status);
    }

    // 1. Direct R2 + edge-cached media serving (never wakes the Durable Object).
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname.startsWith("/media/")) {
      const directMedia = await handleDirectMediaRequest(request, env, ctx);
      if (directMedia) return directMedia;
    }

    // 2. Direct built-in / versioned custom theme asset serving (never wakes the Durable Object).
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname.startsWith("/_sumi/theme/")) {
      const directTheme = await handleDirectThemeAssetRequest(request, env, ctx);
      if (directTheme) return directTheme;
    }

    // 3. Edge-cache static public theme files (e.g. public/favicon.ico, public/fonts/*, public/**/index.html)
    //    and unversioned theme assets marked with x-sumi-edge-cache: 1.
    const canEdgeCache = isEligibleForStaticEdgeCache(request, url.pathname);
    const cache = canEdgeCache ? getEdgeCache() : null;
    const cacheReq = cache ? makeCacheRequest(request) : null;
    if (cache && cacheReq) {
      const hit = await cache.match(cacheReq);
      if (hit) {
        return request.method === "HEAD"
          ? new Response(null, { status: hit.status, headers: hit.headers })
          : hit;
      }
    }

    const id = env.SITE.idFromName("site");
    const stub = env.SITE.get(id);
    const response = await stub.fetch(request);

    if (
      cache &&
      cacheReq &&
      request.method === "GET" &&
      response.status === 200 &&
      response.headers.get("x-sumi-edge-cache") === "1" &&
      !response.headers.has("set-cookie")
    ) {
      const cleanHeaders = new Headers(response.headers);
      cleanHeaders.delete("x-sumi-edge-cache");
      const cacheable = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: cleanHeaders,
      });
      ctx.waitUntil(cache.put(cacheReq, cacheable.clone()));
      return cacheable;
    }

    return response;
  },

  async scheduled(_controller: ScheduledController, env: CloudflareEnv, ctx: ExecutionContext): Promise<void> {
    const id = env.SITE.idFromName("site");
    const stub = env.SITE.get(id) as unknown as { runScheduled(nowIso?: string): Promise<unknown> };
    ctx.waitUntil(stub.runScheduled());
  },
};
