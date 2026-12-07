import type { SumiRuntime } from "../ports/index.js";
import { sha256Hex } from "../auth/crypto.js";
import { extractImageDimensions, isResizableImageMime, isVideoMime } from "../media/dimensions.js";
import { extractMediaKeyFromUrl } from "../media/variants.js";

export type SyndicationImageTarget = "bluesky" | "mastodon" | "pixelfed" | "flickr" | "buffer";

export interface SyndicationMediaAsset {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  absoluteUrl: string;
  width?: number;
  height?: number;
}

export interface NetworkImageLimits {
  label: string;
  maxBytes: number;
  maxDimension: number;
  allowedMimes: Set<string>;
  preferredFormat: "image/jpeg" | "image/webp";
  steps: Array<{ maxDimension: number; quality: number }>;
}

export const SYNDICATION_IMAGE_LIMITS: Record<SyndicationImageTarget, NetworkImageLimits> = {
  // ATProto app.bsky.embed.images enforces a hard 1,000,000-byte blob cap (both on bsky.social and self-hosted PDSes).
  bluesky: {
    label: "Bluesky",
    maxBytes: 950_000,
    maxDimension: 2000,
    allowedMimes: new Set(["image/jpeg", "image/png", "image/webp"]),
    preferredFormat: "image/jpeg",
    steps: [
      { maxDimension: 2000, quality: 82 },
      { maxDimension: 1600, quality: 78 },
      { maxDimension: 1280, quality: 72 },
      { maxDimension: 1000, quality: 66 },
      { maxDimension: 800, quality: 58 },
      { maxDimension: 640, quality: 52 },
    ],
  },
  mastodon: {
    label: "Mastodon",
    maxBytes: 8 * 1024 * 1024,
    maxDimension: 4096,
    allowedMimes: new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]),
    preferredFormat: "image/jpeg",
    steps: [
      { maxDimension: 3200, quality: 84 },
      { maxDimension: 2400, quality: 80 },
      { maxDimension: 1800, quality: 74 },
      { maxDimension: 1280, quality: 68 },
    ],
  },
  pixelfed: {
    label: "Pixelfed",
    maxBytes: 8 * 1024 * 1024,
    maxDimension: 4096,
    allowedMimes: new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]),
    preferredFormat: "image/jpeg",
    steps: [
      { maxDimension: 3200, quality: 84 },
      { maxDimension: 2400, quality: 80 },
      { maxDimension: 1800, quality: 74 },
      { maxDimension: 1280, quality: 68 },
    ],
  },
  // Flickr reliably accepts JPEG, PNG and GIF (not WebP or AVIF).
  flickr: {
    label: "Flickr",
    maxBytes: 20 * 1024 * 1024,
    maxDimension: 4096,
    allowedMimes: new Set(["image/jpeg", "image/png", "image/gif"]),
    preferredFormat: "image/jpeg",
    steps: [
      { maxDimension: 4096, quality: 88 },
      { maxDimension: 3000, quality: 84 },
      { maxDimension: 2048, quality: 78 },
    ],
  },
  // Buffer pulls public image URLs for Instagram, X, Threads, LinkedIn, Pinterest, etc.
  // JPEG under 4.5 MB / 2048px is universally accepted across all Buffer channels.
  buffer: {
    label: "Buffer",
    maxBytes: 4_500_000,
    maxDimension: 2048,
    allowedMimes: new Set(["image/jpeg", "image/png"]),
    preferredFormat: "image/jpeg",
    steps: [
      { maxDimension: 2048, quality: 84 },
      { maxDimension: 1600, quality: 78 },
      { maxDimension: 1280, quality: 72 },
    ],
  },
};

function replaceFilenameExtension(filename: string, mime: string): string {
  const ext = mime === "image/jpeg" ? ".jpg" : mime === "image/webp" ? ".webp" : mime === "image/png" ? ".png" : "";
  if (!ext) return filename;
  const dot = filename.lastIndexOf(".");
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  return `${base}${ext}`;
}

async function readStreamToBytes(body: ReadableStream<Uint8Array> | Uint8Array): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function tryLoadStoredFittingVariant(
  runtime: SumiRuntime,
  asset: SyndicationMediaAsset,
  limits: NetworkImageLimits
): Promise<SyndicationMediaAsset | null> {
  if (!runtime.media || !limits.allowedMimes.has("image/webp")) return null;
  const key = extractMediaKeyFromUrl(asset.absoluteUrl);
  if (!key) return null;

  const row = await runtime.db.first<{ variants_json: string | null }>(
    "SELECT variants_json FROM media WHERE r2_key = ?",
    [key]
  );
  if (!row?.variants_json) return null;

  let variants: Record<string, string> = {};
  try {
    variants = JSON.parse(row.variants_json) as Record<string, string>;
  } catch {
    return null;
  }

  // Try largest variant first so we preserve as much resolution as possible within limits.
  const ordered = Object.entries(variants)
    .map(([w, path]) => ({ width: Number(w), path }))
    .filter((entry) => Number.isFinite(entry.width) && entry.width > 0 && entry.width <= limits.maxDimension && entry.path)
    .sort((a, b) => b.width - a.width);

  for (const entry of ordered) {
    const variantKey = entry.path.replace(/^\/+/, "");
    const obj = await runtime.media.get(variantKey);
    if (!obj || obj.size > limits.maxBytes) continue;
    const bytes = await readStreamToBytes(obj.body);
    if (bytes.byteLength > limits.maxBytes) continue;
    const contentType = obj.contentType || "image/webp";
    if (!limits.allowedMimes.has(contentType.toLowerCase())) continue;
    const dims = extractImageDimensions(bytes, contentType);
    return {
      bytes,
      contentType,
      filename: replaceFilenameExtension(asset.filename, contentType),
      absoluteUrl: asset.absoluteUrl,
      width: dims?.width,
      height: dims?.height,
    };
  }
  return null;
}

/**
 * Ensures an image asset fits a destination network's file format, dimension and
 * byte-size limits before uploading. Uses `runtime.images` (Cloudflare Images or
 * standalone WASM) to resize/transcode progressively, falling back to stored
 * responsive variants when available.
 */
export async function prepareSyndicationImage(
  runtime: SumiRuntime,
  asset: SyndicationMediaAsset,
  target: SyndicationImageTarget
): Promise<SyndicationMediaAsset> {
  const normalizedMime = asset.contentType.split(";", 1)[0]!.trim().toLowerCase();
  if (isVideoMime(normalizedMime)) {
    return asset;
  }

  const limits = SYNDICATION_IMAGE_LIMITS[target];
  const initialDims = extractImageDimensions(asset.bytes, normalizedMime);
  const formatAllowed = limits.allowedMimes.has(normalizedMime);
  const sizeAllowed = asset.bytes.byteLength <= limits.maxBytes;
  const dimsAllowed =
    !initialDims || (initialDims.width <= limits.maxDimension && initialDims.height <= limits.maxDimension);

  if (formatAllowed && sizeAllowed && dimsAllowed) {
    return {
      ...asset,
      contentType: normalizedMime,
      width: initialDims?.width,
      height: initialDims?.height,
    };
  }

  if (runtime.images.available && isResizableImageMime(normalizedMime)) {
    let best: SyndicationMediaAsset | null = null;
    for (const step of limits.steps) {
      const targetMax = Math.min(step.maxDimension, limits.maxDimension);
      try {
        const resized = await runtime.images.resize(asset.bytes, normalizedMime, {
          maxWidth: targetMax,
          maxHeight: targetMax,
          format: limits.preferredFormat,
          quality: step.quality,
        });
        if (!resized || resized.data.byteLength === 0) continue;
        const dims =
          extractImageDimensions(resized.data, resized.contentType) ??
          (resized.width && resized.height ? { width: resized.width, height: resized.height } : null);
        const candidate: SyndicationMediaAsset = {
          bytes: resized.data,
          contentType: resized.contentType,
          filename: replaceFilenameExtension(asset.filename, resized.contentType),
          absoluteUrl: asset.absoluteUrl,
          width: dims?.width,
          height: dims?.height,
        };
        if (!best || candidate.bytes.byteLength < best.bytes.byteLength) {
          best = candidate;
        }
        if (candidate.bytes.byteLength <= limits.maxBytes) {
          return candidate;
        }
      } catch {
        // Try next smaller step
      }
    }
    if (best && best.bytes.byteLength <= limits.maxBytes) {
      return best;
    }
  }

  const storedVariant = await tryLoadStoredFittingVariant(runtime, asset, limits);
  if (storedVariant) {
    return storedVariant;
  }

  if (!sizeAllowed) {
    const mb = (limits.maxBytes / (1024 * 1024)).toFixed(limits.maxBytes < 1024 * 1024 ? 2 : 0);
    throw new Error(
      `Image '${asset.filename}' (${Math.round(asset.bytes.byteLength / 1024)} KB) exceeds ${limits.label}'s ${mb} MB limit and could not be resized automatically.`
    );
  }

  if (!formatAllowed) {
    throw new Error(
      `Image '${asset.filename}' (${normalizedMime}) is not accepted by ${limits.label} and could not be converted automatically.`
    );
  }

  return {
    ...asset,
    contentType: normalizedMime,
    width: initialDims?.width,
    height: initialDims?.height,
  };
}

/**
 * Returns a Buffer-compatible public image URL (JPEG/PNG under 4.5 MB / 2048px).
 * When the original stored photo is WebP/AVIF or oversized and media + image
 * processing are available, writes a cached JPEG derivative under
 * `media/syndication/<hash>.jpg` so Instagram, Pinterest, LinkedIn and X accept it.
 */
export async function resolveBufferCompatibleImageUrl(
  runtime: SumiRuntime,
  siteUrl: string,
  asset: SyndicationMediaAsset
): Promise<string> {
  const limits = SYNDICATION_IMAGE_LIMITS.buffer;
  const normalizedMime = asset.contentType.split(";", 1)[0]!.trim().toLowerCase();
  const dims = extractImageDimensions(asset.bytes, normalizedMime);
  const alreadyCompatible =
    limits.allowedMimes.has(normalizedMime) &&
    asset.bytes.byteLength <= limits.maxBytes &&
    (!dims || (dims.width <= limits.maxDimension && dims.height <= limits.maxDimension));

  if (alreadyCompatible || !runtime.media || !runtime.images.available || !isResizableImageMime(normalizedMime)) {
    return asset.absoluteUrl;
  }

  try {
    const prepared = await prepareSyndicationImage(runtime, asset, "buffer");
    if (prepared.bytes === asset.bytes) return asset.absoluteUrl;
    const hash = await sha256Hex(
      prepared.bytes.buffer.slice(prepared.bytes.byteOffset, prepared.bytes.byteOffset + prepared.bytes.byteLength) as ArrayBuffer
    );
    const key = `media/syndication/${hash.slice(0, 16)}.jpg`;
    await runtime.media.put(key, prepared.bytes, { contentType: prepared.contentType });
    return `${siteUrl.replace(/\/+$/, "")}/${key}`;
  } catch {
    return asset.absoluteUrl;
  }
}
