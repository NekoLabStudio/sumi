import type { Database } from "../ports/index.js";
import type { PostRecord } from "../db/posts.js";

export interface MediaVariantInfo {
  r2Key: string;
  width: number | null;
  height: number | null;
  variants: Record<string, string>;
  srcset: string | null;
}

const DEFAULT_PHOTO_SIZES = "(max-width: 820px) 100vw, 760px";

export function extractMediaKeyFromUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const pathname = trimmed.startsWith("http://") || trimmed.startsWith("https://")
      ? new URL(trimmed).pathname
      : trimmed.split(/[?#]/, 1)[0] ?? "";
    const clean = decodeURIComponent(pathname).replace(/^\/+/, "");
    return clean.startsWith("media/") ? clean : null;
  } catch {
    const clean = trimmed.split(/[?#]/, 1)[0]?.replace(/^\/+/, "") ?? "";
    return clean.startsWith("media/") ? clean : null;
  }
}

export function buildResponsiveSrcset(
  primaryUrl: string,
  width: number | null,
  variants: Record<string, string>
): string | null {
  const entries: Array<{ width: number; url: string }> = [];
  for (const [wStr, variantUrl] of Object.entries(variants)) {
    const w = Number(wStr);
    if (Number.isFinite(w) && w > 0 && variantUrl) {
      entries.push({ width: Math.round(w), url: variantUrl });
    }
  }
  if (entries.length === 0) return null;

  if (width && width > 0 && !entries.some((e) => e.width === width)) {
    entries.push({ width: Math.round(width), url: primaryUrl });
  }
  entries.sort((a, b) => a.width - b.width);
  return entries.map((e) => `${e.url} ${e.width}w`).join(", ");
}

function collectMediaKeysFromHtml(html: string | null | undefined, out: Set<string>): void {
  if (!html) return;
  const imgRe = /<img\b[^>]*\bsrc=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = imgRe.exec(html)) !== null) {
    const key = extractMediaKeyFromUrl(match[1]!);
    if (key) out.add(key);
  }
}

export async function loadMediaVariantMap(
  db: Database,
  posts: PostRecord[]
): Promise<Map<string, MediaVariantInfo>> {
  const keys = new Set<string>();
  for (const post of posts) {
    for (const photo of post.photos) {
      const key = extractMediaKeyFromUrl(photo.url);
      if (key) keys.add(key);
    }
    collectMediaKeysFromHtml(post.html, keys);
    collectMediaKeysFromHtml(post.excerptHtml, keys);
  }

  const map = new Map<string, MediaVariantInfo>();
  if (keys.size === 0) return map;

  const keyList = Array.from(keys);
  // SQLite parameter limit safety: chunk IN queries by 80 keys
  for (let i = 0; i < keyList.length; i += 80) {
    const chunk = keyList.slice(i, i + 80);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = await db.query<{
      r2_key: string;
      width: number | null;
      height: number | null;
      variants_json: string | null;
    }>(
      `SELECT r2_key, width, height, variants_json FROM media WHERE r2_key IN (${placeholders})`,
      chunk
    );
    for (const row of rows) {
      let variants: Record<string, string> = {};
      if (row.variants_json) {
        try {
          const parsed = JSON.parse(row.variants_json) as Record<string, unknown>;
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "string" && v) variants[k] = v;
          }
        } catch {
          // Ignore malformed JSON
        }
      }
      const primaryUrl = `/${row.r2_key}`;
      map.set(row.r2_key, {
        r2Key: row.r2_key,
        width: row.width ?? null,
        height: row.height ?? null,
        variants,
        srcset: buildResponsiveSrcset(primaryUrl, row.width ?? null, variants),
      });
    }
  }

  return map;
}

export function enrichHtmlWithResponsiveImages(
  html: string,
  variantMap: Map<string, MediaVariantInfo>,
  sizes = DEFAULT_PHOTO_SIZES
): string {
  if (!html || variantMap.size === 0 || !html.includes("<img")) return html;
  return html.replace(/<img\b([^>]*)>/gi, (fullTag, rawAttrs: string) => {
    const srcMatch = /\bsrc=["']([^"']+)["']/i.exec(rawAttrs);
    if (!srcMatch) return fullTag;
    const key = extractMediaKeyFromUrl(srcMatch[1]!);
    if (!key) return fullTag;
    const info = variantMap.get(key);
    if (!info) return fullTag;

    let extra = "";
    if (info.srcset && !/\bsrcset=/i.test(rawAttrs)) {
      extra += ` srcset="${info.srcset}"`;
      if (!/\bsizes=/i.test(rawAttrs)) {
        extra += ` sizes="${sizes}"`;
      }
    }
    if (info.width && info.height && !/\bwidth=/i.test(rawAttrs) && !/\bheight=/i.test(rawAttrs)) {
      extra += ` width="${info.width}" height="${info.height}"`;
    }
    if (!/\bloading=/i.test(rawAttrs)) {
      extra += ` loading="lazy"`;
    }
    if (!/\bdecoding=/i.test(rawAttrs)) {
      extra += ` decoding="async"`;
    }
    if (!extra) return fullTag;

    const selfClosing = rawAttrs.trimEnd().endsWith("/");
    const cleanAttrs = selfClosing ? rawAttrs.trimEnd().slice(0, -1).trimEnd() : rawAttrs;
    return selfClosing ? `<img${cleanAttrs}${extra} />` : `<img${cleanAttrs}${extra}>`;
  });
}

export const DEFAULT_RESPONSIVE_SIZES = DEFAULT_PHOTO_SIZES;
