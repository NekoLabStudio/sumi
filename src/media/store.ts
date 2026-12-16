import type { SumiRuntime } from "../ports/index.js";
import { randomId, sha256Hex } from "../auth/crypto.js";
import {
  extensionForMime,
  extractImageDimensions,
  inferMimeType,
  isAllowedMediaMime,
  isBlockedMediaFilename,
  isImageMime,
  isResizableImageMime,
  looksLikeActiveMarkup,
  normalizeMimeType,
  sniffMimeType,
} from "./dimensions.js";

export const MAX_MEDIA_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 25_000_000;
export const MAX_IMAGE_EDGE = 8192;

export class MediaUploadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaUploadValidationError";
  }
}

export class MediaStorageConfirmationRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaStorageConfirmationRequiredError";
  }
}

export function sanitizeMediaFilename(rawName: string, mimeType?: string): string {
  const withoutQuery = (rawName || "").split(/[?#]/, 1)[0] ?? "";
  const baseSegment = withoutQuery.split("/").pop() ?? withoutQuery;
  const cleaned = baseSegment
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const fallbackExt = mimeType ? extensionForMime(mimeType) : "bin";
  if (!cleaned) return `media.${fallbackExt}`;
  if (!cleaned.includes(".") && fallbackExt !== "bin") {
    return `${cleaned}.${fallbackExt}`;
  }
  return cleaned;
}

function replaceExtensionForMime(filename: string, mime: string): string {
  const ext =
    mime === "image/webp"
      ? ".webp"
      : mime === "image/jpeg"
        ? ".jpg"
        : mime === "image/png"
          ? ".png"
          : "";
  if (!ext) return filename;
  const dot = filename.lastIndexOf(".");
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  return `${base}${ext}`;
}

export interface StoreSiteMediaOptions {
  bytes: Uint8Array;
  filename: string;
  contentType?: string | null;
  /** When the media was originally published (imports); sets its storage path, not its age. */
  createdAtIso?: string;
  alt?: string | null;
  sha256?: string;
  optimize?: boolean;
  generateVariants?: boolean;
  dedupeExisting?: boolean;
}

export interface StoredSiteMedia {
  id: string;
  key: string;
  path: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  variants: Record<string, string>;
  sha256: string;
}

/**
 * Shared media ingestion pipeline used by direct uploads (`POST /media`),
 * Mastodon migrations and Bluesky PDS migrations. Normalises and sniffs MIME
 * types, computes raw SHA-256 for deduplication, extracts dimensions and
 * optionally optimises + generates responsive WebP variants.
 */
export async function storeSiteMedia(
  runtime: SumiRuntime,
  options: StoreSiteMediaOptions
): Promise<StoredSiteMedia | null> {
  if (!runtime.media) return null;

  let bytes = options.bytes;
  if (bytes.byteLength > MAX_MEDIA_UPLOAD_BYTES) {
    throw new MediaUploadValidationError(
      `Media file exceeds the ${Math.round(MAX_MEDIA_UPLOAD_BYTES / (1024 * 1024))} MiB upload limit.`
    );
  }
  const normalizedExplicit = normalizeMimeType(options.contentType);
  if (
    isBlockedMediaFilename(options.filename) ||
    (normalizedExplicit &&
      normalizedExplicit !== "application/octet-stream" &&
      !isAllowedMediaMime(normalizedExplicit))
  ) {
    throw new MediaUploadValidationError(
      "Unsupported media type. Active web content such as HTML, SVG, XML and scripts cannot be uploaded to /media."
    );
  }
  const sniffed = sniffMimeType(bytes);
  const inferredFromName = inferMimeType(options.filename, normalizedExplicit);
  let contentType =
    sniffed && isAllowedMediaMime(sniffed)
      ? sniffed === "video/mp4" && inferredFromName === "audio/mp4"
        ? "audio/mp4"
        : sniffed
      : inferredFromName;
  if (!isAllowedMediaMime(contentType)) {
    throw new MediaUploadValidationError(
      "Unsupported media type. Allowed formats are raster images, audio, video, PDF and plain text."
    );
  }
  if (!sniffed && looksLikeActiveMarkup(bytes)) {
    throw new MediaUploadValidationError(
      "Upload rejected because its contents resemble active HTML, SVG or XML markup."
    );
  }
  let filename = sanitizeMediaFilename(options.filename, contentType);

  const hash =
    options.sha256 ??
    (await sha256Hex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer));

  const createdAt = options.createdAtIso ? new Date(options.createdAtIso) : new Date();
  const validDate = Number.isNaN(createdAt.getTime()) ? new Date() : createdAt;
  // The row records when Sumi received the file: the cleanup sweep's grace period counts from
  // here, so an import's old dates can't make media look abandoned before its post exists
  const addedAtIso = new Date().toISOString();
  const year = String(validDate.getUTCFullYear());
  const month = String(validDate.getUTCMonth() + 1).padStart(2, "0");

  let dims = isImageMime(contentType) ? extractImageDimensions(bytes, contentType) : null;
  if (
    dims &&
    (dims.width > MAX_IMAGE_EDGE ||
      dims.height > MAX_IMAGE_EDGE ||
      dims.width * dims.height > MAX_IMAGE_PIXELS)
  ) {
    throw new MediaUploadValidationError(
      `Image dimensions (${dims.width}x${dims.height}) exceed the maximum supported limit (${MAX_IMAGE_EDGE}px edge, 25 megapixels).`
    );
  }

  // Fast idempotent dedupe for bulk migrations: reuse existing media row if same r2_key already stored.
  const initialKey = `media/${year}/${month}/${hash.slice(0, 12)}-${filename}`;
  if (options.dedupeExisting && !options.optimize && !options.generateVariants) {
    const existing = await runtime.db.first<{
      id: string;
      r2_key: string;
      filename: string;
      content_type: string;
      size_bytes: number;
      width: number | null;
      height: number | null;
      variants_json: string | null;
      sha256: string | null;
    }>(
      "SELECT id, r2_key, filename, content_type, size_bytes, width, height, variants_json, sha256 FROM media WHERE r2_key = ?",
      [initialKey]
    );
    if (existing) {
      // Restart the sweep's grace period: the post about to use this file may not exist yet
      await runtime.db.execute("UPDATE media SET created_at = ? WHERE id = ?", [new Date().toISOString(), existing.id]);
      let existingVariants: Record<string, string> = {};
      if (existing.variants_json) {
        try {
          existingVariants = JSON.parse(existing.variants_json) as Record<string, string>;
        } catch {
          existingVariants = {};
        }
      }
      return {
        id: existing.id,
        key: existing.r2_key,
        path: `/${existing.r2_key}`,
        filename: existing.filename,
        contentType: existing.content_type,
        sizeBytes: existing.size_bytes,
        width: existing.width,
        height: existing.height,
        variants: existingVariants,
        sha256: existing.sha256 ?? hash,
      };
    }
  }

  if (options.optimize && runtime.images.available && isResizableImageMime(contentType)) {
    try {
      const targetFormat =
        contentType === "image/webp" || contentType === "image/png" ? "image/webp" : "image/jpeg";
      const needsResize = Boolean(dims && (dims.width > 2400 || dims.height > 2400));
      const needsReformat = contentType === "image/avif";
      const optimised = await runtime.images.resize(bytes, contentType, {
        maxWidth: 2400,
        maxHeight: 2400,
        format: targetFormat,
        quality: 84,
      });
      if (
        optimised &&
        optimised.data.byteLength > 0 &&
        (needsResize || needsReformat || optimised.data.byteLength < bytes.byteLength)
      ) {
        bytes = optimised.data;
        contentType = normalizeMimeType(optimised.contentType) || contentType;
        filename = replaceExtensionForMime(filename, contentType);
        dims =
          extractImageDimensions(bytes, contentType) ??
          (optimised.width && optimised.height
            ? { width: optimised.width, height: optimised.height }
            : dims);
      }
    } catch {
      // Keep original bytes if optimisation fails
    }
  }

  const key = `media/${year}/${month}/${hash.slice(0, 12)}-${filename}`;
  await runtime.media.put(key, bytes, { contentType });

  const variants: Record<string, string> = {};
  if (options.generateVariants && runtime.images.available && isResizableImageMime(contentType)) {
    for (const width of [640, 1280]) {
      if (dims && dims.width <= width) continue;
      try {
        const transformed = await runtime.images.resize(bytes, contentType, {
          maxWidth: width,
          format: "image/webp",
          quality: 82,
        });
        if (transformed && transformed.data.byteLength > 0) {
          const variantKey = `media/${year}/${month}/${hash.slice(0, 12)}-${width}w.webp`;
          await runtime.media.put(variantKey, transformed.data, { contentType: transformed.contentType });
          variants[String(width)] = `/${variantKey}`;
        }
      } catch {
        // Optional responsive variant failure should never fail upload
      }
    }
  }

  const id = randomId();
  const variantsJson = Object.keys(variants).length > 0 ? JSON.stringify(variants) : "{}";
  await runtime.db.execute(
    `INSERT OR REPLACE INTO media (
      id, r2_key, filename, content_type, size_bytes, width, height, alt, variants_json, sha256, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      key,
      filename,
      contentType,
      bytes.byteLength,
      dims?.width ?? null,
      dims?.height ?? null,
      options.alt ?? null,
      variantsJson,
      hash,
      addedAtIso,
    ]
  );

  return {
    id,
    key,
    path: `/${key}`,
    filename,
    contentType,
    sizeBytes: bytes.byteLength,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    variants,
    sha256: hash,
  };
}
