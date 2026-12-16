import type { AppContext } from "../core/context.js";
import { parseHttpRangeHeader } from "../ports/index.js";
import { getSiteSettings } from "../db/site.js";
import { MediaUploadValidationError, storeSiteMedia } from "../media/store.js";
import { isInlineSafeMediaMime } from "../media/dimensions.js";

export async function handleMediaUpload(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  if (!runtime.media) {
    return c.json(
      {
        error: "media_storage_not_configured",
        message: "Media storage is not configured on this instance.",
      },
      503
    );
  }

  const form = await c.req.parseBody();
  const file = form.file;
  if (!(file instanceof File)) {
    return c.json({ error: "invalid_request", message: "Expected multipart form field 'file'." }, 400);
  }

  const rawBuffer = await file.arrayBuffer();
  const alt = typeof form.alt === "string" ? form.alt : null;
  let stored;
  try {
    stored = await storeSiteMedia(runtime, {
      bytes: new Uint8Array(rawBuffer),
      filename: file.name || "upload",
      contentType: file.type,
      alt,
      optimize: true,
      generateVariants: true,
    });
  } catch (err) {
    if (err instanceof MediaUploadValidationError) {
      return c.json({ error: "unsupported_media_type", message: err.message }, 400);
    }
    throw err;
  }
  if (!stored) {
    return c.json(
      {
        error: "media_storage_not_configured",
        message: "Media storage is not configured on this instance.",
      },
      503
    );
  }

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const publicUrl = `${site.url || origin}/${stored.key}`;

  return new Response(
    JSON.stringify({
      id: stored.id,
      url: publicUrl,
      path: stored.path,
      contentType: stored.contentType,
      sizeBytes: stored.sizeBytes,
      width: stored.width,
      height: stored.height,
      variants: stored.variants,
    }),
    {
      status: 201,
      headers: {
        "content-type": "application/json; charset=utf-8",
        location: publicUrl,
      },
    }
  );
}

export async function handleMediaServe(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  if (!runtime.media) {
    return c.notFound();
  }

  let key: string;
  try {
    key = decodeURIComponent(new URL(c.req.url).pathname.replace(/^\/+/, ""));
  } catch {
    return c.notFound();
  }
  if (!key.startsWith("media/") || key.includes("..") || key.includes("\\") || key.includes("\0")) {
    return c.notFound();
  }
  const rangeHeader = c.req.header("range");
  const parsedRange = parseHttpRangeHeader(rangeHeader);

  if (parsedRange.kind === "unsatisfiable") {
    const meta = await runtime.media.get(key);
    if (!meta) return c.notFound();
    return new Response(null, {
      status: 416,
      headers: {
        "content-range": `bytes */${meta.size}`,
        "accept-ranges": "bytes",
      },
    });
  }

  const object = await runtime.media.get(key, parsedRange.kind === "range" ? parsedRange.range : undefined);
  if (!object) {
    if (parsedRange.kind === "range") {
      const meta = await runtime.media.get(key);
      if (meta) {
        return new Response(null, {
          status: 416,
          headers: {
            "content-range": `bytes */${meta.size}`,
            "accept-ranges": "bytes",
          },
        });
      }
    }
    return c.notFound();
  }

  if (parsedRange.kind === "range") {
    const start = parsedRange.range.start;
    if (start !== undefined && start >= object.size) {
      return new Response(null, {
        status: 416,
        headers: {
          "content-range": `bytes */${object.size}`,
          "accept-ranges": "bytes",
        },
      });
    }
  }

  const headers = new Headers();
  const servedMime = object.contentType || "application/octet-stream";
  headers.set("content-type", servedMime);
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  if (!isInlineSafeMediaMime(servedMime)) {
    headers.set("content-disposition", "attachment");
  }
  headers.set("etag", object.etag);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  headers.set("accept-ranges", "bytes");

  const body = object.body instanceof Uint8Array ? object.body.slice().buffer : object.body;

  if (parsedRange.kind === "range" && object.range) {
    const length = object.range.end - object.range.start + 1;
    headers.set("content-range", `bytes ${object.range.start}-${object.range.end}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(c.req.method === "HEAD" ? null : body, { status: 206, headers });
  }

  headers.set("content-length", String(object.size));
  return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
}
