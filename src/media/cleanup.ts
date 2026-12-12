import type { Database, SumiRuntime } from "../ports/index.js";
import type { PostRecord } from "../db/posts.js";
import type { CollectionItemRecord } from "../collections/db.js";

const MEDIA_PATH_REGEX = /\/media\/[A-Za-z0-9._~/%+-]+/g;

function normalizeMediaKey(rawUrlOrPath: string | null | undefined): string | null {
  if (!rawUrlOrPath) return null;
  const trimmed = rawUrlOrPath.trim();
  if (!trimmed) return null;
  try {
    const pathname = trimmed.startsWith("http://") || trimmed.startsWith("https://")
      ? new URL(trimmed).pathname
      : trimmed;
    const decoded = decodeURIComponent(pathname).replace(/^\/+/, "");
    return decoded.startsWith("media/") ? decoded : null;
  } catch {
    return null;
  }
}

export function extractMediaKeysFromText(text: string | null | undefined): Set<string> {
  const keys = new Set<string>();
  if (!text) return keys;
  const matches = text.match(MEDIA_PATH_REGEX);
  if (!matches) return keys;
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)}\]]+$/, "");
    const key = normalizeMediaKey(cleaned);
    if (key) keys.add(key);
  }
  return keys;
}

export function extractMediaKeysFromPost(post: Pick<PostRecord, "markdown" | "photos" | "videos" | "poster">): Set<string> {
  const keys = extractMediaKeysFromText(post.markdown);
  for (const photo of post.photos) {
    const k = normalizeMediaKey(photo.url);
    if (k) keys.add(k);
  }
  for (const video of post.videos) {
    const k = normalizeMediaKey(video.url);
    if (k) keys.add(k);
    const p = normalizeMediaKey(video.poster);
    if (p) keys.add(p);
  }
  const posterKey = normalizeMediaKey(post.poster);
  if (posterKey) keys.add(posterKey);
  return keys;
}

export function extractMediaKeysFromCollectionItem(
  item: Pick<CollectionItemRecord, "fields" | "markdown">
): Set<string> {
  const keys = extractMediaKeysFromText(item.markdown);
  for (const val of Object.values(item.fields)) {
    if (typeof val !== "string") continue;
    const direct = normalizeMediaKey(val);
    if (direct) keys.add(direct);
    for (const k of extractMediaKeysFromText(val)) keys.add(k);
  }
  return keys;
}

/** Every string anywhere inside a JSON document; malformed JSON yields none. */
function jsonStringValues(json: string | null | undefined): string[] {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  try {
    walk(JSON.parse(json || "null"));
  } catch {
    // ignore malformed JSON
  }
  return out;
}

async function collectAllReferencedMediaKeys(db: Database): Promise<Set<string>> {
  const referenced = new Set<string>();

  const rows = await db.query<{
    markdown: string;
    photos_json: string;
    videos_json: string;
    poster: string | null;
  }>("SELECT markdown, photos_json, videos_json, poster FROM posts WHERE status != 'deleted'");

  for (const row of rows) {
    for (const k of extractMediaKeysFromText(row.markdown)) referenced.add(k);
    try {
      const photos = JSON.parse(row.photos_json || "[]") as { url?: string }[];
      for (const p of photos) {
        const k = normalizeMediaKey(p.url);
        if (k) referenced.add(k);
      }
    } catch {
      // ignore
    }
    try {
      const videos = JSON.parse(row.videos_json || "[]") as { url?: string; poster?: string }[];
      for (const v of videos) {
        const k = normalizeMediaKey(v.url);
        if (k) referenced.add(k);
        const pk = normalizeMediaKey(v.poster);
        if (pk) referenced.add(pk);
      }
    } catch {
      // ignore
    }
    const posterKey = normalizeMediaKey(row.poster);
    if (posterKey) referenced.add(posterKey);
  }

  const siteRow = await db.first<{
    avatar: string | null;
    navigation_json: string | null;
    social_json: string | null;
    theme_settings_json: string | null;
  }>("SELECT avatar, navigation_json, social_json, theme_settings_json FROM site_settings WHERE id = 1");
  const avatarKey = normalizeMediaKey(siteRow?.avatar);
  if (avatarKey) referenced.add(avatarKey);
  // Navigation links, social icons and theme settings (a header image, say) can point at uploads
  for (const json of [siteRow?.navigation_json, siteRow?.social_json, siteRow?.theme_settings_json]) {
    for (const value of jsonStringValues(json)) {
      const direct = normalizeMediaKey(value);
      if (direct) referenced.add(direct);
      for (const k of extractMediaKeysFromText(value)) referenced.add(k);
    }
  }

  try {
    const itemRows = await db.query<{
      fields_json: string;
      markdown: string;
    }>("SELECT fields_json, markdown FROM collection_items");
    for (const item of itemRows) {
      for (const k of extractMediaKeysFromText(item.markdown)) referenced.add(k);
      try {
        const fields = JSON.parse(item.fields_json || "{}") as Record<string, unknown>;
        for (const val of Object.values(fields)) {
          if (typeof val !== "string") continue;
          const direct = normalizeMediaKey(val);
          if (direct) referenced.add(direct);
          for (const k of extractMediaKeysFromText(val)) referenced.add(k);
        }
      } catch {
        // ignore malformed JSON
      }
    }
  } catch {
    // collection_items table may not exist in pre-0004 test fixtures
  }

  return referenced;
}

interface MediaDeleteRow {
  id: string;
  r2_key: string;
  variants_json: string | null;
}

async function deleteMediaRowAndObjects(runtime: SumiRuntime, row: MediaDeleteRow): Promise<void> {
  if (runtime.media) {
    try {
      await runtime.media.delete(row.r2_key);
      const variants = row.variants_json ? (JSON.parse(row.variants_json) as Record<string, string>) : {};
      for (const variantPath of Object.values(variants)) {
        const key = variantPath.replace(/^\/+/, "");
        if (key) await runtime.media.delete(key);
      }
    } catch {
      // Ignore storage errors if already absent
    }
  }
  await runtime.db.execute("DELETE FROM media WHERE id = ?", [row.id]);
}

/**
 * Deletes any media keys in `candidateKeys` that are no longer referenced by any
 * active post, page or site avatar.
 */
export async function pruneUnusedMediaKeys(
  runtime: SumiRuntime,
  candidateKeys: Iterable<string>
): Promise<number> {
  const candidates = Array.from(new Set(candidateKeys));
  if (candidates.length === 0) return 0;

  const referenced = await collectAllReferencedMediaKeys(runtime.db);
  let deleted = 0;

  for (const key of candidates) {
    if (referenced.has(key)) continue;
    const row = await runtime.db.first<MediaDeleteRow>(
      "SELECT id, r2_key, variants_json FROM media WHERE imported = 0 AND r2_key = ?",
      [key]
    );
    if (!row) continue;
    await deleteMediaRowAndObjects(runtime, row);
    deleted++;
  }

  return deleted;
}

/**
 * Sweeps abandoned media uploads older than `graceMs` (default 24 hours) that are
 * not referenced by any post, page or site avatar.
 */
export async function sweepAbandonedMedia(
  runtime: SumiRuntime,
  nowIso: string = new Date().toISOString(),
  graceMs = 24 * 60 * 60 * 1000
): Promise<number> {
  const cutoffIso = new Date(Date.parse(nowIso) - graceMs).toISOString();
  // An imported archive can include files linked only from external sites.
  const oldRows = await runtime.db.query<MediaDeleteRow>(
    "SELECT id, r2_key, variants_json FROM media WHERE imported = 0 AND created_at <= ?",
    [cutoffIso]
  );
  if (oldRows.length === 0) return 0;

  const referenced = await collectAllReferencedMediaKeys(runtime.db);
  let deleted = 0;

  for (const row of oldRows) {
    if (referenced.has(row.r2_key)) continue;
    await deleteMediaRowAndObjects(runtime, row);
    deleted++;
  }

  return deleted;
}
