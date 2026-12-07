import type { Database, MediaStore } from "../ports/index.js";
import { sha256Hex } from "../auth/crypto.js";
import {
  normalizeThemeCollectionSchemas,
  reconcileThemeCollections,
  type SaveCollectionInput,
} from "../collections/db.js";
import {
  decodeThemeFileBody,
  isAllowedThemeFile,
  MAX_THEME_FILE_BYTES,
  MAX_THEME_FILES,
  themeFileContentType,
} from "../themes/files.js";

const MAX_THEME_TOTAL_BYTES = 25 * 1024 * 1024;
const SAFE_THEME_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export class ThemeValidationError extends Error {
  readonly status = 400;
  readonly code = "invalid_theme";

  constructor(message: string) {
    super(message);
    this.name = "ThemeValidationError";
  }
}

export interface ThemeSettingSchema {
  key: string;
  label: string;
  type: "text" | "color" | "select" | "boolean";
  default: string | boolean;
  options?: { value: string; label: string }[];
}

export interface ThemeManifest {
  id: string;
  name: string;
  description?: string;
  author?: string;
  version?: string;
  navigation?: boolean;
  settings?: ThemeSettingSchema[];
  collections?: SaveCollectionInput[];
}

export interface StoredThemeStaticFile {
  storageKey: string;
  contentType: string;
  sizeBytes: number;
}

export interface StoredTheme {
  id: string;
  name: string;
  source: "custom" | "github";
  manifest: ThemeManifest;
  /** Template files (`.liquid`) plus any legacy inline files from pre-0007 rows. */
  files: Record<string, string>;
  /** Static non-template files stored in MediaStore (R2 / local disk / S3). */
  staticFiles: Record<string, StoredThemeStaticFile>;
  versionHash: string;
  githubRepo: string | null;
  githubBranch: string | null;
  githubPath: string | null;
  githubCommitSha: string | null;
  githubAutoUpdate: boolean;
  githubLastCheckedAt: string | null;
  githubLastError: string | null;
  updatedAt: string;
}

export class ThemeStorageRequiredError extends Error {
  readonly status = 503;
  readonly code = "media_storage_not_configured";

  constructor(message = "Custom themes require media storage (Cloudflare R2 on Cloudflare Workers).") {
    super(message);
    this.name = "ThemeStorageRequiredError";
  }
}

interface ThemeRow {
  id: string;
  name: string;
  source: string;
  manifest_json: string;
  files_json: string;
  version_hash?: string | null;
  github_repo: string | null;
  github_branch: string | null;
  github_path?: string | null;
  github_commit_sha?: string | null;
  github_auto_update?: number | null;
  github_last_checked_at?: string | null;
  github_last_error?: string | null;
  updated_at: string;
}

interface ThemeFileRow {
  theme_id: string;
  path: string;
  storage_key: string | null;
  body: string | null;
  content_type: string;
  size_bytes: number;
}

const themeCache = new WeakMap<Database, Map<string, StoredTheme>>();

function getDbCache(db: Database): Map<string, StoredTheme> {
  let map = themeCache.get(db);
  if (!map) {
    map = new Map();
    themeCache.set(db, map);
  }
  return map;
}

export function invalidateThemeCache(db: Database, themeId?: string): void {
  const map = themeCache.get(db);
  if (!map) return;
  if (themeId) {
    map.delete(themeId);
  } else {
    map.clear();
  }
}

export function isLiquidTemplatePath(relPath: string): boolean {
  return relPath.toLowerCase().endsWith(".liquid");
}

function normalizeThemeFilePath(relPath: string): string {
  return relPath.replace(/^\/+/, "");
}

export function themeStaticStorageKey(themeId: string, versionHash: string, relPath: string): string {
  return `themes/${themeId}/${versionHash}/${normalizeThemeFilePath(relPath)}`;
}

async function computeThemeVersionHash(files: Record<string, string>): Promise<string> {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const payload = entries.map(([path, value]) => `${path}\0${value}`).join("\0\0");
  const full = await sha256Hex(payload);
  return full.slice(0, 12);
}

function hydrateTheme(row: ThemeRow, fileRows: ThemeFileRow[]): StoredTheme {
  const files: Record<string, string> = {};
  const staticFiles: Record<string, StoredThemeStaticFile> = {};

  if (fileRows.length > 0) {
    for (const f of fileRows) {
      if (f.storage_key) {
        staticFiles[f.path] = {
          storageKey: f.storage_key,
          contentType: f.content_type || themeFileContentType(f.path),
          sizeBytes: f.size_bytes ?? 0,
        };
      } else if (typeof f.body === "string") {
        files[f.path] = f.body;
      }
    }
  } else if (row.files_json && row.files_json !== "{}") {
    // Backwards-compatible read of pre-0007 inline theme rows.
    try {
      const legacy = JSON.parse(row.files_json) as Record<string, string>;
      for (const [k, v] of Object.entries(legacy)) {
        if (typeof v === "string") files[k] = v;
      }
    } catch {
      // Ignore malformed legacy JSON
    }
  }

  return {
    id: row.id,
    name: row.name,
    source: row.source === "github" ? "github" : "custom",
    manifest: JSON.parse(row.manifest_json) as ThemeManifest,
    files,
    staticFiles,
    versionHash: row.version_hash || row.updated_at.replace(/[^0-9a-z]/gi, "").slice(0, 12) || "1",
    githubRepo: row.github_repo,
    githubBranch: row.github_branch,
    githubPath: row.github_path ?? null,
    githubCommitSha: row.github_commit_sha ?? null,
    githubAutoUpdate: Boolean(row.github_auto_update),
    githubLastCheckedAt: row.github_last_checked_at ?? null,
    githubLastError: row.github_last_error ?? null,
    updatedAt: row.updated_at,
  };
}

export async function listCustomThemes(db: Database): Promise<StoredTheme[]> {
  const rows = await db.query<ThemeRow>("SELECT * FROM themes ORDER BY name ASC");
  if (rows.length === 0) return [];
  const fileRows = await db.query<ThemeFileRow>(
    "SELECT theme_id, path, storage_key, body, content_type, size_bytes FROM theme_files ORDER BY path ASC"
  );
  const byTheme = new Map<string, ThemeFileRow[]>();
  for (const f of fileRows) {
    const list = byTheme.get(f.theme_id) ?? [];
    list.push(f);
    byTheme.set(f.theme_id, list);
  }
  return rows.map((row) => hydrateTheme(row, byTheme.get(row.id) ?? []));
}

export async function getCustomTheme(db: Database, id: string): Promise<StoredTheme | null> {
  const cache = getDbCache(db);
  const cached = cache.get(id);
  if (cached) return cached;

  const row = await db.first<ThemeRow>("SELECT * FROM themes WHERE id = ?", [id]);
  if (!row) return null;

  const fileRows = await db.query<ThemeFileRow>(
    "SELECT theme_id, path, storage_key, body, content_type, size_bytes FROM theme_files WHERE theme_id = ? ORDER BY path ASC",
    [id]
  );
  const hydrated = hydrateTheme(row, fileRows);
  cache.set(id, hydrated);
  return hydrated;
}

export async function saveCustomTheme(
  db: Database,
  media: MediaStore | null,
  input: {
    id: string;
    name: string;
    source?: "custom" | "github";
    manifest: ThemeManifest;
    files: Record<string, string>;
    githubRepo?: string | null;
    githubBranch?: string | null;
    githubPath?: string | null;
    githubCommitSha?: string | null;
    githubAutoUpdate?: boolean;
    githubLastCheckedAt?: string | null;
    githubLastError?: string | null;
  }
): Promise<StoredTheme> {
  if (!media) {
    throw new ThemeStorageRequiredError();
  }
  if (!SAFE_THEME_ID_RE.test(input.id)) {
    throw new ThemeValidationError("Invalid theme ID.");
  }

  const now = new Date().toISOString();
  const source = input.source ?? "custom";
  const githubAutoUpdate = Boolean(input.githubAutoUpdate);

  const normalizedFiles: Record<string, string> = {};
  for (const [rawPath, rawValue] of Object.entries(input.files)) {
    const cleanPath = normalizeThemeFilePath(rawPath);
    if (!cleanPath || typeof rawValue !== "string") continue;
    if (!isAllowedThemeFile(cleanPath)) {
      throw new ThemeValidationError(`Disallowed theme file path: ${cleanPath}`);
    }
    normalizedFiles[cleanPath] = rawValue;
  }

  const fileEntries = Object.entries(normalizedFiles);
  if (fileEntries.length === 0) {
    throw new ThemeValidationError("Theme must include at least one allowed file.");
  }
  if (fileEntries.length > MAX_THEME_FILES) {
    throw new ThemeValidationError(`Theme exceeds maximum of ${MAX_THEME_FILES} files.`);
  }

  const versionHash = await computeThemeVersionHash(normalizedFiles);

  // Collect old storage keys so we can prune superseded static files after saving.
  const oldRows = await db.query<{ storage_key: string | null }>(
    "SELECT storage_key FROM theme_files WHERE theme_id = ? AND storage_key IS NOT NULL",
    [input.id]
  );
  const oldStorageKeys = new Set(
    oldRows.map((r) => r.storage_key).filter((k): k is string => Boolean(k))
  );

  const templateFiles: Record<string, string> = {};
  const staticFiles: Record<string, StoredThemeStaticFile> = {};
  const newStorageKeys = new Set<string>();
  const fileStatements: Array<{ sql: string; params: unknown[] }> = [];
  let totalBytes = 0;

  // Pre-validate decoded file sizes before persisting any static blobs
  const preparedFiles: Array<
    | { kind: "liquid"; relPath: string; rawValue: string; byteLength: number }
    | { kind: "static"; relPath: string; bytes: Uint8Array; contentType: string; storageKey: string }
  > = [];

  for (const [relPath, rawValue] of fileEntries) {
    if (isLiquidTemplatePath(relPath)) {
      const byteLength = new TextEncoder().encode(rawValue).byteLength;
      if (byteLength > MAX_THEME_FILE_BYTES) {
        throw new ThemeValidationError(`Theme template '${relPath}' exceeds maximum file size.`);
      }
      totalBytes += byteLength;
      if (totalBytes > MAX_THEME_TOTAL_BYTES) {
        throw new ThemeValidationError("Theme exceeds maximum total size.");
      }
      preparedFiles.push({ kind: "liquid", relPath, rawValue, byteLength });
    } else {
      const decoded = decodeThemeFileBody(rawValue);
      const bytes = typeof decoded === "string" ? new TextEncoder().encode(decoded) : decoded;
      if (bytes.byteLength > MAX_THEME_FILE_BYTES) {
        throw new ThemeValidationError(`Theme asset '${relPath}' exceeds maximum file size.`);
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_THEME_TOTAL_BYTES) {
        throw new ThemeValidationError("Theme exceeds maximum total size.");
      }
      const contentType = themeFileContentType(relPath);
      const storageKey = themeStaticStorageKey(input.id, versionHash, relPath);
      preparedFiles.push({ kind: "static", relPath, bytes, contentType, storageKey });
    }
  }

  for (const entry of preparedFiles) {
    if (entry.kind === "liquid") {
      templateFiles[entry.relPath] = entry.rawValue;
      fileStatements.push({
        sql: `INSERT INTO theme_files (theme_id, path, storage_key, body, content_type, size_bytes)
              VALUES (?, ?, NULL, ?, ?, ?)`,
        params: [input.id, entry.relPath, entry.rawValue, "text/plain; charset=utf-8", entry.byteLength],
      });
    } else {
      await media.put(entry.storageKey, entry.bytes, { contentType: entry.contentType });
      newStorageKeys.add(entry.storageKey);
      staticFiles[entry.relPath] = {
        storageKey: entry.storageKey,
        contentType: entry.contentType,
        sizeBytes: entry.bytes.byteLength,
      };
      fileStatements.push({
        sql: `INSERT INTO theme_files (theme_id, path, storage_key, body, content_type, size_bytes)
              VALUES (?, ?, ?, NULL, ?, ?)`,
        params: [input.id, entry.relPath, entry.storageKey, entry.contentType, entry.bytes.byteLength],
      });
    }
  }

  const normalizedCollections = normalizeThemeCollectionSchemas(input.manifest.collections);
  const normalizedManifest: ThemeManifest = {
    ...input.manifest,
    ...(normalizedCollections.length > 0 ? { collections: normalizedCollections } : { collections: undefined }),
  };
  if (normalizedManifest.collections === undefined) {
    delete normalizedManifest.collections;
  }

  await db.batch([
    {
      sql: `INSERT OR REPLACE INTO themes (
        id, name, source, manifest_json, files_json, version_hash,
        github_repo, github_branch, github_path, github_commit_sha,
        github_auto_update, github_last_checked_at, github_last_error, updated_at
       )
       VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        input.id,
        input.name,
        source,
        JSON.stringify(normalizedManifest),
        versionHash,
        input.githubRepo ?? null,
        input.githubBranch ?? null,
        input.githubPath ?? null,
        input.githubCommitSha ?? null,
        githubAutoUpdate ? 1 : 0,
        input.githubLastCheckedAt ?? null,
        input.githubLastError ?? null,
        now,
      ],
    },
    { sql: "DELETE FROM theme_files WHERE theme_id = ?", params: [input.id] },
    ...fileStatements,
  ]);

  // Clean up superseded static theme objects in MediaStore (best-effort).
  for (const staleKey of oldStorageKeys) {
    if (!newStorageKeys.has(staleKey)) {
      await media.delete(staleKey).catch(() => {});
    }
  }

  const saved: StoredTheme = {
    id: input.id,
    name: input.name,
    source,
    manifest: normalizedManifest,
    files: templateFiles,
    staticFiles,
    versionHash,
    githubRepo: input.githubRepo ?? null,
    githubBranch: input.githubBranch ?? null,
    githubPath: input.githubPath ?? null,
    githubCommitSha: input.githubCommitSha ?? null,
    githubAutoUpdate,
    githubLastCheckedAt: input.githubLastCheckedAt ?? null,
    githubLastError: input.githubLastError ?? null,
    updatedAt: now,
  };

  getDbCache(db).set(input.id, saved);

  if (normalizedCollections.length > 0) {
    const activeRow = await db.first<{ theme_id: string }>(
      "SELECT theme_id FROM site_settings WHERE id = 1"
    );
    if (activeRow?.theme_id === input.id) {
      await reconcileThemeCollections(db, normalizedCollections);
    }
  }

  return saved;
}

export async function updateThemeGitHubMetadata(
  db: Database,
  id: string,
  patch: {
    githubBranch?: string | null;
    githubPath?: string | null;
    githubCommitSha?: string | null;
    githubAutoUpdate?: boolean;
    githubLastCheckedAt?: string | null;
    githubLastError?: string | null;
  }
): Promise<StoredTheme | null> {
  const existing = await getCustomTheme(db, id);
  if (!existing) return null;
  const nextBranch = patch.githubBranch !== undefined ? patch.githubBranch : existing.githubBranch;
  const nextPath = patch.githubPath !== undefined ? patch.githubPath : existing.githubPath;
  const nextSha = patch.githubCommitSha !== undefined ? patch.githubCommitSha : existing.githubCommitSha;
  const nextAuto = patch.githubAutoUpdate !== undefined ? patch.githubAutoUpdate : existing.githubAutoUpdate;
  const nextChecked = patch.githubLastCheckedAt !== undefined ? patch.githubLastCheckedAt : existing.githubLastCheckedAt;
  const nextError = patch.githubLastError !== undefined ? patch.githubLastError : existing.githubLastError;

  await db.execute(
    `UPDATE themes
     SET github_branch = ?,
         github_path = ?,
         github_commit_sha = ?,
         github_auto_update = ?,
         github_last_checked_at = ?,
         github_last_error = ?
     WHERE id = ?`,
    [nextBranch, nextPath, nextSha, nextAuto ? 1 : 0, nextChecked, nextError, id]
  );

  const updated: StoredTheme = {
    ...existing,
    githubBranch: nextBranch,
    githubPath: nextPath,
    githubCommitSha: nextSha,
    githubAutoUpdate: nextAuto,
    githubLastCheckedAt: nextChecked,
    githubLastError: nextError,
  };
  getDbCache(db).set(id, updated);
  return updated;
}

export async function deleteCustomTheme(
  db: Database,
  media: MediaStore | null,
  id: string
): Promise<boolean> {
  const fileRows = await db.query<{ storage_key: string | null }>(
    "SELECT storage_key FROM theme_files WHERE theme_id = ? AND storage_key IS NOT NULL",
    [id]
  );

  await db.execute("DELETE FROM theme_files WHERE theme_id = ?", [id]);
  const res = await db.execute("DELETE FROM themes WHERE id = ?", [id]);
  invalidateThemeCache(db, id);

  if (media) {
    for (const row of fileRows) {
      if (row.storage_key) {
        await media.delete(row.storage_key).catch(() => {});
      }
    }
  }
  return res.changes > 0;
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

/**
 * Collects all custom themes (manifest, `.liquid` templates and MediaStore-backed
 * static assets) as zip/export entries under `themes/<themeId>/...`.
 */
export async function collectCustomThemeExportEntries(
  db: Database,
  media: MediaStore | null
): Promise<Array<{ path: string; data: Uint8Array | string }>> {
  const themes = await listCustomThemes(db);
  const entries: Array<{ path: string; data: Uint8Array | string }> = [];

  for (const theme of themes) {
    entries.push({
      path: `themes/${theme.id}/theme.json`,
      data: JSON.stringify(theme.manifest, null, 2) + "\n",
    });

    for (const [relPath, content] of Object.entries(theme.files)) {
      if (relPath === "theme.json") continue;
      entries.push({
        path: `themes/${theme.id}/${relPath}`,
        data: decodeThemeFileBody(content),
      });
    }

    if (media) {
      for (const [relPath, meta] of Object.entries(theme.staticFiles)) {
        if (relPath === "theme.json") continue;
        const obj = await media.get(meta.storageKey);
        if (!obj) continue;
        entries.push({
          path: `themes/${theme.id}/${relPath}`,
          data: await readStreamToBytes(obj.body),
        });
      }
    }
  }

  return entries;
}
