import type { Database, SumiRuntime } from "../ports/index.js";
import { renderMarkdown } from "../content/markdown.js";
import { invalidateThemeCache } from "../db/themes.js";
import { getSiteSettings } from "../db/site.js";
import { decodeBase64ToBytes, encodeBase64Bytes } from "../github/client.js";
import { inferMimeType } from "../media/dimensions.js";
import { BackupError, type BackupProvider, type BackupStorageAdapter } from "./adapter.js";
import {
  backupKeyId,
  decryptBackupPayload,
  encryptBackupPayload,
  generateBackupKeypair,
  type BackupPublicKeyJwk,
  type GeneratedBackupKeypair,
} from "./crypto.js";
import { S3BackupAdapter, type S3BackupTargetConfig } from "./s3.js";
import {
  fetchGoogleAccountEmail,
  GoogleDriveBackupAdapter,
  type GoogleDriveBackupTargetConfig,
} from "./gdrive.js";
import { readMediaBody } from "../media/body.js";

export type BackupCadence = "every_6_hours" | "every_12_hours" | "daily" | "weekly" | "monthly" | "custom";
export type BackupRetentionMode = "count" | "days" | "forever";
export type BackupRunStatus = "ok" | "error";

export interface BackupEncryptionSummary {
  keyId?: string;
  portableCredentials?: boolean;
  configured: boolean;
  keyFingerprint: string | null;
  createdAt: string | null;
}

export interface BackupTargetSummary {
  provider: BackupProvider;
  configured: boolean;
  enabled: boolean;
  cadence: BackupCadence;
  intervalHours: number;
  scheduleHour: number;
  scheduleDay: number;
  retentionMode: BackupRetentionMode;
  retentionValue: number;
  includeCredentials: boolean;
  includeOwnerCredentials: boolean;
  lastBackupAt: string | null;
  lastSnapshotId: string | null;
  lastStatus: BackupRunStatus | null;
  lastError: string | null;
  updatedAt: string | null;
  s3?: {
    endpoint: string;
    bucket: string;
    region: string;
    prefix: string;
    accessKeyId: string;
    hasSecretAccessKey: boolean;
  };
  gdrive?: {
    connected: boolean;
    folderName: string;
    accountEmail: string | null;
    hasRefreshToken: boolean;
    hasClientSecret: boolean;
    clientId: string | null;
  };
}

export interface BackupSnapshotManifest {
  version: 1;
  snapshotId: string;
  createdAt: string;
  siteUrl: string;
  siteTitle: string;
  keyFingerprint: string;
  keyId?: string;
  includesCredentials: boolean;
  tableCounts: Record<string, number>;
  mediaCount: number;
}

interface BackupEncryptionRow {
  public_key_jwk: string;
  key_fingerprint: string;
  created_at: string;
}

interface BackupTargetRow {
  provider: string;
  enabled: number;
  cadence: string;
  interval_hours: number;
  schedule_hour: number;
  schedule_day: number;
  retention_mode: string;
  retention_value: number;
  include_credentials: number;
  include_owner_credentials: number;
  config_json: string;
  last_backup_at: string | null;
  last_snapshot_id: string | null;
  last_status: string | null;
  last_error: string | null;
  updated_at: string;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ERROR_BACKOFF_MS = HOUR_MS;

const VALID_CADENCES = new Set<BackupCadence>([
  "every_6_hours",
  "every_12_hours",
  "daily",
  "weekly",
  "monthly",
  "custom",
]);
const VALID_RETENTION_MODES = new Set<BackupRetentionMode>(["count", "days", "forever"]);

const CORE_BACKUP_TABLES = [
  "site_settings",
  "posts",
  "media",
  "themes",
  "theme_files",
  "collections",
  "collection_items",
  "collection_reservations",
  "webmentions",
  "following",
  "reader_lenses",
  "activitypub_keys",
  "activitypub_followers",
  "activitypub_objects",
  "pds_account",
  "pds_blocks",
  "pds_records",
  "pds_blobs",
  "pds_firehose_events",
  "kv_store",
] as const;

const OWNER_BACKUP_TABLES = [
  "owner_auth",
  "passkeys",
  "recovery_codes",
] as const;

const SERVICE_BACKUP_TABLES = [
  "syndication_credentials",
  "github_connection",
] as const;

const RESTORABLE_TABLES = new Set<string>([...CORE_BACKUP_TABLES, ...SERVICE_BACKUP_TABLES, ...OWNER_BACKUP_TABLES]);
const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SAFE_SNAPSHOT_ID_RE = /^[A-Za-z0-9._-]+$/;

/** Snapshot IDs become storage path segments, so dot-only names like `..` are refused. */
function isSafeSnapshotId(id: string): boolean {
  return SAFE_SNAPSHOT_ID_RE.test(id) && !/^\.+$/.test(id);
}

export function isBackupProvider(value: string): value is BackupProvider {
  return value === "s3" || value === "gdrive";
}

function normalizeCadence(value: unknown, fallback: BackupCadence = "daily"): BackupCadence {
  if (typeof value === "string" && VALID_CADENCES.has(value as BackupCadence)) {
    return value as BackupCadence;
  }
  return fallback;
}

function normalizeRetentionMode(value: unknown, fallback: BackupRetentionMode = "count"): BackupRetentionMode {
  if (typeof value === "string" && VALID_RETENTION_MODES.has(value as BackupRetentionMode)) {
    return value as BackupRetentionMode;
  }
  return fallback;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export async function getBackupEncryptionRecord(
  db: Database
): Promise<{ publicKeyJwk: BackupPublicKeyJwk; keyFingerprint: string; createdAt: string } | null> {
  const row = await db.first<BackupEncryptionRow>("SELECT * FROM backup_encryption WHERE id = 1");
  if (!row) return null;
  return {
    publicKeyJwk: JSON.parse(row.public_key_jwk) as BackupPublicKeyJwk,
    keyFingerprint: row.key_fingerprint,
    createdAt: row.created_at,
  };
}

export async function getBackupEncryptionSummary(db: Database): Promise<BackupEncryptionSummary> {
  const record = await getBackupEncryptionRecord(db);
  if (!record) {
    return { configured: false, keyFingerprint: null, createdAt: null };
  }
  const keyId = await backupKeyId(record.publicKeyJwk);
  return {
    configured: true,
    keyId,
    portableCredentials: await portableCredentialsAllowed(db, keyId),
    keyFingerprint: record.keyFingerprint,
    createdAt: record.createdAt,
  };
}

export async function portableCredentialsAllowed(db: Database, keyId: string): Promise<boolean> {
  const row = await db.first<{ value: string }>("SELECT value FROM kv_store WHERE key = 'backup:portable-credentials'");
  return row?.value === keyId;
}

export async function generateAndStoreBackupEncryptionKey(
  db: Database,
  nowIso = new Date().toISOString()
): Promise<GeneratedBackupKeypair & { createdAt: string }> {
  const generated = await generateBackupKeypair();
  await db.execute(
    `INSERT OR REPLACE INTO backup_encryption (id, public_key_jwk, key_fingerprint, created_at)
     VALUES (1, ?, ?, ?)`,
    [JSON.stringify(generated.publicKeyJwk), generated.keyFingerprint, nowIso]
  );
  return { ...generated, createdAt: nowIso };
}

function defaultTargetSummary(provider: BackupProvider): BackupTargetSummary {
  return {
    provider,
    configured: false,
    enabled: false,
    cadence: "daily",
    intervalHours: 24,
    scheduleHour: 3,
    scheduleDay: 0,
    retentionMode: "count",
    retentionValue: 30,
    includeCredentials: false,
    includeOwnerCredentials: false,
    lastBackupAt: null,
    lastSnapshotId: null,
    lastStatus: null,
    lastError: null,
    updatedAt: null,
    ...(provider === "s3"
      ? {
          s3: {
            endpoint: "",
            bucket: "",
            region: "auto",
            prefix: "",
            accessKeyId: "",
            hasSecretAccessKey: false,
          },
        }
      : {
          gdrive: {
            connected: false,
            folderName: "Sumi Backups",
            accountEmail: null,
            hasRefreshToken: false,
            hasClientSecret: false,
            clientId: null,
          },
        }),
  };
}

function parseRowToSummary(provider: BackupProvider, row: BackupTargetRow | null): BackupTargetSummary {
  if (!row) return defaultTargetSummary(provider);
  let rawCfg: Record<string, unknown> = {};
  try {
    rawCfg = JSON.parse(row.config_json) as Record<string, unknown>;
  } catch {
    rawCfg = {};
  }

  const base: BackupTargetSummary = {
    provider,
    configured: false,
    enabled: Boolean(row.enabled),
    cadence: normalizeCadence(row.cadence),
    intervalHours: clampInt(row.interval_hours, 1, 720, 24),
    scheduleHour: clampInt(row.schedule_hour, 0, 23, 3),
    scheduleDay: clampInt(row.schedule_day, 0, 28, 0),
    retentionMode: normalizeRetentionMode(row.retention_mode),
    retentionValue: clampInt(row.retention_value, 1, 3650, 30),
    includeCredentials: Boolean(row.include_credentials),
    includeOwnerCredentials: Boolean(row.include_owner_credentials),
    lastBackupAt: row.last_backup_at,
    lastSnapshotId: row.last_snapshot_id,
    lastStatus: row.last_status === "ok" || row.last_status === "error" ? row.last_status : null,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };

  if (provider === "s3") {
    const s3 = rawCfg as Partial<S3BackupTargetConfig>;
    const configured = Boolean(s3.endpoint && s3.bucket && s3.accessKeyId && s3.secretAccessKey);
    return {
      ...base,
      configured,
      s3: {
        endpoint: s3.endpoint ?? "",
        bucket: s3.bucket ?? "",
        region: s3.region || "auto",
        prefix: s3.prefix ?? "",
        accessKeyId: s3.accessKeyId ?? "",
        hasSecretAccessKey: Boolean(s3.secretAccessKey),
      },
    };
  }

  const gdrive = rawCfg as Partial<GoogleDriveBackupTargetConfig>;
  const connected = Boolean(gdrive.accessToken || gdrive.refreshToken);
  return {
    ...base,
    configured: connected,
    gdrive: {
      connected,
      folderName: gdrive.folderName || "Sumi Backups",
      accountEmail: gdrive.accountEmail ?? null,
      hasRefreshToken: Boolean(gdrive.refreshToken),
      hasClientSecret: Boolean(gdrive.clientSecret),
      clientId: gdrive.clientId ?? null,
    },
  };
}

export async function getBackupTargetSummary(db: Database, provider: BackupProvider): Promise<BackupTargetSummary> {
  const row = await db.first<BackupTargetRow>("SELECT * FROM backup_targets WHERE provider = ?", [provider]);
  return parseRowToSummary(provider, row);
}

export async function getAllBackupsStatus(db: Database): Promise<{
  encryption: BackupEncryptionSummary;
  targets: { s3: BackupTargetSummary; gdrive: BackupTargetSummary };
}> {
  const [encryption, s3, gdrive] = await Promise.all([
    getBackupEncryptionSummary(db),
    getBackupTargetSummary(db, "s3"),
    getBackupTargetSummary(db, "gdrive"),
  ]);
  return { encryption, targets: { s3, gdrive } };
}

export interface SaveBackupTargetInput {
  enabled?: boolean;
  cadence?: BackupCadence;
  intervalHours?: number;
  scheduleHour?: number;
  scheduleDay?: number;
  retentionMode?: BackupRetentionMode;
  retentionValue?: number;
  includeCredentials?: boolean;
  includeOwnerCredentials?: boolean;
  skipTest?: boolean;
  // S3 fields
  endpoint?: string;
  bucket?: string;
  region?: string;
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  // Google Drive fields
  folderName?: string;
  accessToken?: string;
  refreshToken?: string | null;
  expiresIn?: number | null;
  tokenExpiresAt?: string | null;
  clientId?: string | null;
  clientSecret?: string | null;
  accountEmail?: string | null;
}

export async function saveBackupTarget(
  runtime: SumiRuntime,
  provider: BackupProvider,
  input: SaveBackupTargetInput,
  nowIso = new Date().toISOString()
): Promise<BackupTargetSummary> {
  const existingRow = await runtime.db.first<BackupTargetRow>(
    "SELECT * FROM backup_targets WHERE provider = ?",
    [provider]
  );
  let prevCfg: Record<string, unknown> = {};
  if (existingRow) {
    try {
      prevCfg = JSON.parse(existingRow.config_json) as Record<string, unknown>;
    } catch {
      prevCfg = {};
    }
  }

  const nextCadence = normalizeCadence(input.cadence, existingRow ? normalizeCadence(existingRow.cadence) : "daily");
  const nextIntervalHours = clampInt(input.intervalHours, 1, 720, existingRow?.interval_hours ?? 24);
  const nextScheduleHour = clampInt(input.scheduleHour, 0, 23, existingRow?.schedule_hour ?? 3);
  const maxDay = nextCadence === "monthly" ? 28 : 6;
  const minDay = nextCadence === "monthly" ? 1 : 0;
  const fallbackDay = existingRow ? existingRow.schedule_day : nextCadence === "monthly" ? 1 : 0;
  const nextScheduleDay = clampInt(input.scheduleDay, minDay, maxDay, Math.max(minDay, Math.min(maxDay, fallbackDay)));
  const nextRetentionMode = normalizeRetentionMode(
    input.retentionMode,
    existingRow ? normalizeRetentionMode(existingRow.retention_mode) : "count"
  );
  const nextRetentionValue = clampInt(input.retentionValue, 1, 3650, existingRow?.retention_value ?? 30);
  const nextIncludeCreds =
    input.includeCredentials !== undefined ? Boolean(input.includeCredentials) : Boolean(existingRow?.include_credentials);
  const nextIncludeOwner = input.includeOwnerCredentials === undefined
    ? Boolean(existingRow?.include_owner_credentials)
    : input.includeOwnerCredentials === true;
  const nextEnabled = input.enabled !== undefined ? Boolean(input.enabled) : Boolean(existingRow?.enabled);

  let nextCfg: Record<string, unknown>;

  if (provider === "s3") {
    const prev = prevCfg as Partial<S3BackupTargetConfig>;
    const endpoint = (input.endpoint !== undefined ? input.endpoint : prev.endpoint ?? "").trim().replace(/\/+$/, "");
    const endpointChanged = Boolean(prev.endpoint && input.endpoint !== undefined && endpoint !== prev.endpoint.trim().replace(/\/+$/, ""));
    const bucket = (input.bucket !== undefined ? input.bucket : prev.bucket ?? "").trim();
    const region = (input.region !== undefined ? input.region : prev.region ?? "auto").trim() || "auto";
    const prefix = (input.prefix !== undefined ? input.prefix : prev.prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
    const accessKeyId = (input.accessKeyId !== undefined ? input.accessKeyId : prev.accessKeyId ?? "").trim();
    const secretAccessKey =
      input.secretAccessKey !== undefined && input.secretAccessKey.trim() !== ""
        ? input.secretAccessKey.trim()
        : endpointChanged
          ? ""
          : prev.secretAccessKey ?? "";

    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new BackupError(
        endpointChanged
          ? "Re-enter your S3 secret access key when changing the S3 endpoint."
          : "S3 endpoint, bucket, access key ID and secret access key are required.",
        400,
        "invalid_s3_config"
      );
    }

    const s3Cfg: S3BackupTargetConfig = {
      endpoint,
      bucket,
      region,
      prefix,
      accessKeyId,
      secretAccessKey,
    };

    if (!input.skipTest) {
      const adapter = new S3BackupAdapter(s3Cfg, runtime.fetch);
      await adapter.testConnection();
    }
    nextCfg = s3Cfg as unknown as Record<string, unknown>;
  } else {
    const prev = prevCfg as Partial<GoogleDriveBackupTargetConfig>;
    const folderName = (input.folderName !== undefined ? input.folderName : prev.folderName ?? "Sumi Backups").trim() || "Sumi Backups";
    const accessToken =
      input.accessToken !== undefined && input.accessToken.trim() !== ""
        ? input.accessToken.trim()
        : prev.accessToken ?? "";
    const refreshToken =
      input.refreshToken !== undefined ? input.refreshToken?.trim() || null : prev.refreshToken ?? null;
    const clientId = input.clientId !== undefined ? input.clientId?.trim() || null : prev.clientId ?? null;
    const clientSecret =
      input.clientSecret !== undefined && input.clientSecret !== null && input.clientSecret.trim() !== ""
        ? input.clientSecret.trim()
        : input.clientSecret === null
          ? null
          : prev.clientSecret ?? null;

    if (!accessToken && !refreshToken) {
      throw new BackupError("Connect a Google account before saving Google Drive backup settings.", 400, "gdrive_not_connected");
    }

    const nowMs = Date.parse(nowIso);
    const tokenExpiresAt =
      input.tokenExpiresAt !== undefined
        ? input.tokenExpiresAt
        : typeof input.expiresIn === "number" && input.expiresIn > 0
          ? new Date(nowMs + input.expiresIn * 1000).toISOString()
          : prev.tokenExpiresAt ?? null;

    const rootFolderChanged = prev.folderName && prev.folderName !== folderName;
    let gdriveCfg: GoogleDriveBackupTargetConfig = {
      folderName,
      rootFolderId: rootFolderChanged ? null : prev.rootFolderId ?? null,
      accessToken,
      refreshToken,
      tokenExpiresAt,
      clientId,
      clientSecret,
      accountEmail: input.accountEmail !== undefined ? input.accountEmail : prev.accountEmail ?? null,
      refreshedAt: input.accessToken || input.refreshToken ? nowIso : prev.refreshedAt ?? nowIso,
    };

    if (!gdriveCfg.accountEmail && gdriveCfg.accessToken) {
      gdriveCfg.accountEmail = await fetchGoogleAccountEmail(runtime.fetch, gdriveCfg.accessToken);
    }

    if (!input.skipTest) {
      const adapter = new GoogleDriveBackupAdapter(gdriveCfg, {
        fetcher: runtime.fetch,
        nowIso,
        onConfigUpdated: async (updated) => {
          gdriveCfg = updated;
        },
      });
      await adapter.testConnection();
      gdriveCfg = adapter.currentConfig;
    }

    nextCfg = gdriveCfg as unknown as Record<string, unknown>;
  }

  await runtime.db.execute(
    `INSERT OR REPLACE INTO backup_targets (
      provider, enabled, cadence, interval_hours, schedule_hour, schedule_day,
      retention_mode, retention_value, include_credentials, include_owner_credentials, config_json,
      last_backup_at, last_snapshot_id, last_status, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      provider,
      nextEnabled ? 1 : 0,
      nextCadence,
      nextIntervalHours,
      nextScheduleHour,
      nextScheduleDay,
      nextRetentionMode,
      nextRetentionValue,
      nextIncludeCreds ? 1 : 0,
      nextIncludeOwner ? 1 : 0,
      JSON.stringify(nextCfg),
      existingRow?.last_backup_at ?? null,
      existingRow?.last_snapshot_id ?? null,
      null,
      null,
      nowIso,
    ]
  );

  return getBackupTargetSummary(runtime.db, provider);
}

export async function deleteBackupTarget(db: Database, provider: BackupProvider): Promise<void> {
  await db.execute("DELETE FROM backup_targets WHERE provider = ?", [provider]);
}

async function createAdapterForProvider(
  runtime: SumiRuntime,
  provider: BackupProvider,
  nowIso: string
): Promise<{ adapter: BackupStorageAdapter; row: BackupTargetRow }> {
  const row = await runtime.db.first<BackupTargetRow>("SELECT * FROM backup_targets WHERE provider = ?", [provider]);
  if (!row) {
    throw new BackupError(`Backup target '${provider}' is not configured.`, 400, "target_not_configured");
  }
  const cfg = JSON.parse(row.config_json) as Record<string, unknown>;

  if (provider === "s3") {
    const s3 = cfg as unknown as S3BackupTargetConfig;
    if (!s3.endpoint || !s3.bucket || !s3.accessKeyId || !s3.secretAccessKey) {
      throw new BackupError("S3 backup target is missing required credentials.", 400, "target_not_configured");
    }
    return { adapter: new S3BackupAdapter(s3, runtime.fetch), row };
  }

  const gdrive = cfg as unknown as GoogleDriveBackupTargetConfig;
  if (!gdrive.accessToken && !gdrive.refreshToken) {
    throw new BackupError("Google Drive is not connected.", 400, "target_not_configured");
  }
  const adapter = new GoogleDriveBackupAdapter(gdrive, {
    fetcher: runtime.fetch,
    nowIso,
    onConfigUpdated: async (updated) => {
      await runtime.db.execute(
        "UPDATE backup_targets SET config_json = ?, updated_at = ? WHERE provider = 'gdrive'",
        [JSON.stringify(updated), nowIso]
      );
    },
  });
  return { adapter, row };
}

function serializeDbValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __sumiBytes: encodeBase64Bytes(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { __sumiBytes: encodeBase64Bytes(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      __sumiBytes: encodeBase64Bytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
    };
  }
  return value;
}

function deserializeDbValue(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value) && "__sumiBytes" in value) {
    const encoded = (value as { __sumiBytes?: unknown }).__sumiBytes;
    if (typeof encoded === "string") {
      return decodeBase64ToBytes(encoded);
    }
  }
  return value;
}

export interface SerializedDatabaseSnapshot {
  version: 1;
  snapshotId: string;
  createdAt: string;
  siteUrl: string;
  siteTitle: string;
  includesCredentials: boolean;
  tables: Record<string, Array<Record<string, unknown>>>;
  /** Absent on legacy snapshots that stored files directly at <key>.enc. */
  mediaKeyId?: string;
  mediaMeta: Array<{ key: string; size: number }>;
}


export async function buildSnapshotPayload(
  runtime: SumiRuntime,
  options: { snapshotId: string; nowIso: string; includeCredentials: boolean; includeOwnerCredentials: boolean; origin?: string }
): Promise<{
  payload: SerializedDatabaseSnapshot;
  tableCounts: Record<string, number>;
}> {
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? options.origin);
  const tablesToDump: string[] = [
    ...CORE_BACKUP_TABLES,
    ...(options.includeCredentials ? SERVICE_BACKUP_TABLES : []),
    ...(options.includeOwnerCredentials ? OWNER_BACKUP_TABLES : []),
  ];

  const tables: Record<string, Array<Record<string, unknown>>> = {};
  const tableCounts: Record<string, number> = {};

  for (const table of tablesToDump) {
    const sql =
      table === "kv_store"
        ? options.includeCredentials
          ? "SELECT * FROM kv_store WHERE key LIKE 'sumi:%'"
          : "SELECT * FROM kv_store WHERE key LIKE 'sumi:%' AND key != 'sumi:self_update_config'"
        : `SELECT * FROM ${table}`;
    const rows = await runtime.db.query<Record<string, unknown>>(sql);
    tables[table] = rows.map((row) => {
      const serialized: Record<string, unknown> = {};
      for (const [col, val] of Object.entries(row)) {
        serialized[col] = serializeDbValue(val);
      }
      return serialized;
    });
    tableCounts[table] = rows.length;
  }

  const mediaMeta = await listBackupMedia(runtime);

  return {
    payload: {
      version: 1,
      snapshotId: options.snapshotId,
      createdAt: options.nowIso,
      siteUrl: site.url,
      siteTitle: site.title,
      includesCredentials: options.includeCredentials || options.includeOwnerCredentials,
      tables,
      mediaMeta,
    },
    tableCounts,
  };
}

async function listBackupMedia(runtime: SumiRuntime): Promise<SerializedDatabaseSnapshot["mediaMeta"]> {
  if (!runtime.media) return [];
  if (!runtime.media.list) throw new BackupError("Cannot list site media.", 500, "media_list_unavailable");
  const entries = await runtime.media.list("media/");
  const blobs = await runtime.media.list("pds-blobs/");
  const themes = await runtime.media.list("themes/");
  return entries.concat(blobs, themes).map(({ key, size }) => ({ key: key.replace(/^\/+/, ""), size }));
}

function mediaPrefix(keyId?: string): string {
  if (keyId === undefined) return "";
  if (!/^[A-F0-9]{64}$/.test(keyId)) throw new BackupError("Invalid media key ID.", 400, "invalid_snapshot");
  return `objects/${keyId}/`;
}

function snapshotContentTypes(snapshot: SerializedDatabaseSnapshot): Map<string, string> {
  const types = new Map<string, string>();
  for (const row of snapshot.tables.media ?? []) {
    types.set(String(row.r2_key).replace(/^\/+/, ""), String(row.content_type));
  }
  for (const row of snapshot.tables.pds_blobs ?? []) {
    types.set(String(row.media_key), String(row.mime_type));
  }
  for (const row of snapshot.tables.theme_files ?? []) {
    if (row.storage_key) types.set(String(row.storage_key), String(row.content_type));
  }
  return types;
}

export function checkMediaInventory(payload: SerializedDatabaseSnapshot): void {
  const listed = new Set(payload.mediaMeta.map((item) => item.key));
  for (const key of snapshotContentTypes(payload).keys()) {
    if (!listed.has(key)) throw missingMedia(key);
  }
}

function missingMedia(key: string): BackupError {
  return new BackupError(`Required backup file '${key}' is missing.`, 409, "media_missing");
}

function makeSnapshotId(nowIso: string): string {
  return nowIso.replace(/[:.]/g, "-");
}

async function recordTargetRunOutcome(
  db: Database,
  provider: BackupProvider,
  outcome: { status: BackupRunStatus; snapshotId?: string | null; backupAt?: string | null; error?: string | null; nowIso: string }
): Promise<BackupTargetSummary> {
  const row = await db.first<BackupTargetRow>("SELECT * FROM backup_targets WHERE provider = ?", [provider]);
  if (!row) return defaultTargetSummary(provider);
  await db.execute(
    `UPDATE backup_targets
     SET last_backup_at = ?,
         last_snapshot_id = ?,
         last_status = ?,
         last_error = ?,
         updated_at = ?
     WHERE provider = ?`,
    [
      outcome.backupAt !== undefined ? outcome.backupAt : row.last_backup_at,
      outcome.snapshotId !== undefined ? outcome.snapshotId : row.last_snapshot_id,
      outcome.status,
      outcome.error ?? null,
      outcome.nowIso,
      provider,
    ]
  );
  return getBackupTargetSummary(db, provider);
}

export async function listSnapshotsForProvider(
  runtime: SumiRuntime,
  provider: BackupProvider,
  nowIso = new Date().toISOString()
): Promise<BackupSnapshotManifest[]> {
  const { adapter } = await createAdapterForProvider(runtime, provider, nowIso);
  const objects = await adapter.listObjects("snapshots/");
  const manifestKeys = objects
    .map((o) => o.key)
    .filter((k) => /^snapshots\/[^/]+\/manifest\.json$/.test(k));

  const manifests: BackupSnapshotManifest[] = [];
  for (const key of manifestKeys) {
    const dirMatch = /^snapshots\/([^/]+)\/manifest\.json$/.exec(key);
    const dirId = dirMatch?.[1] ?? "";
    if (!dirId || !isSafeSnapshotId(dirId)) continue;
    const bytes = await adapter.getObject(key);
    if (!bytes) continue;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as BackupSnapshotManifest;
      if (parsed && parsed.version === 1 && parsed.snapshotId === dirId) {
        manifests.push(parsed);
      }
    } catch {
      // Ignore malformed manifest entries
    }
  }

  manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return manifests;
}

export async function deleteSnapshotForProvider(
  runtime: SumiRuntime,
  provider: BackupProvider,
  snapshotId: string,
  nowIso = new Date().toISOString()
): Promise<void> {
  if (!isSafeSnapshotId(snapshotId)) {
    throw new BackupError("Invalid snapshot ID.", 400, "invalid_snapshot_id");
  }
  const { adapter } = await createAdapterForProvider(runtime, provider, nowIso);
  await adapter.deleteObject(`snapshots/${snapshotId}/database.enc`);
  await adapter.deleteObject(`snapshots/${snapshotId}/manifest.json`);
}

async function pruneOldSnapshots(
  adapter: BackupStorageAdapter,
  mode: BackupRetentionMode,
  value: number,
  nowIso: string
): Promise<number> {
  if (mode === "forever") return 0;

  const objects = await adapter.listObjects("snapshots/");
  const manifestKeys = objects
    .map((o) => o.key)
    .filter((k) => /^snapshots\/[^/]+\/manifest\.json$/.test(k));

  const snapshots: Array<{ snapshotId: string; createdAt: string }> = [];
  for (const key of manifestKeys) {
    const dirMatch = /^snapshots\/([^/]+)\/manifest\.json$/.exec(key);
    const dirId = dirMatch?.[1] ?? "";
    if (!dirId || !isSafeSnapshotId(dirId)) continue;
    const bytes = await adapter.getObject(key);
    if (!bytes) continue;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<BackupSnapshotManifest>;
      if (parsed.snapshotId === dirId && parsed.createdAt) {
        snapshots.push({ snapshotId: dirId, createdAt: parsed.createdAt });
      }
    } catch {
      // skip
    }
  }

  snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (snapshots.length <= 1) return 0;

  const toDelete: string[] = [];
  if (mode === "count") {
    const keep = Math.max(1, value);
    for (let i = keep; i < snapshots.length; i += 1) {
      toDelete.push(snapshots[i]!.snapshotId);
    }
  } else if (mode === "days") {
    const cutoffMs = Date.parse(nowIso) - Math.max(1, value) * DAY_MS;
    for (let i = 1; i < snapshots.length; i += 1) {
      const ts = Date.parse(snapshots[i]!.createdAt);
      if (Number.isFinite(ts) && ts < cutoffMs) {
        toDelete.push(snapshots[i]!.snapshotId);
      }
    }
  }

  for (const id of toDelete) {
    await adapter.deleteObject(`snapshots/${id}/database.enc`);
    await adapter.deleteObject(`snapshots/${id}/manifest.json`);
  }
  return toDelete.length;
}

export interface RunBackupResult {
  provider: BackupProvider;
  snapshotId: string;
  uploadedMedia: number;
  prunedSnapshots: number;
  manifest: BackupSnapshotManifest;
  target: BackupTargetSummary;
}

export async function runBackupForProvider(
  runtime: SumiRuntime,
  provider: BackupProvider,
  options: { nowIso?: string; origin?: string } = {}
): Promise<RunBackupResult> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const encryption = await getBackupEncryptionRecord(runtime.db);
  if (!encryption) {
    throw new BackupError(
      "Generate a backup recovery key before running encrypted backups.",
      400,
      "encryption_key_missing"
    );
  }

  const { adapter, row } = await createAdapterForProvider(runtime, provider, nowIso);
  const snapshotId = makeSnapshotId(nowIso);

  try {
    const { payload, tableCounts } = await buildSnapshotPayload(runtime, {
      snapshotId,
      nowIso,
      includeCredentials: Boolean(row.include_credentials),
      includeOwnerCredentials: Boolean(row.include_owner_credentials),
      origin: options.origin,
    });

    // Deduplicate only within this encryption key. The short display fingerprint can collide.
    payload.mediaKeyId = await backupKeyId(encryption.publicKeyJwk);
    const prefix = mediaPrefix(payload.mediaKeyId);
    checkMediaInventory(payload);
    let uploadedMedia = 0;
    if (runtime.media && payload.mediaMeta.length > 0) {
      const existingKeys = new Set((await adapter.listObjects(prefix)).map((e) => e.key));
      for (const item of payload.mediaMeta) {
        const remoteKey = `${prefix}${item.key}.enc`;
        if (existingKeys.has(remoteKey)) continue;
        const loaded = await runtime.media.get(item.key);
        if (!loaded) throw missingMedia(item.key);
        const encryptedMedia = await encryptBackupPayload(
          await readMediaBody(loaded.body),
          encryption.publicKeyJwk,
          encryption.keyFingerprint
        );
        await adapter.putObject(remoteKey, encryptedMedia, "application/octet-stream");
        uploadedMedia += 1;
      }
    }

    // 2. Encrypt full database snapshot with asymmetric P-256 public key
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const encrypted = await encryptBackupPayload(plaintext, encryption.publicKeyJwk, encryption.keyFingerprint);
    await adapter.putObject(`snapshots/${snapshotId}/database.enc`, encrypted, "application/octet-stream");

    // 3. Upload unencrypted snapshot manifest for browsing and restore
    const manifest: BackupSnapshotManifest = {
      version: 1,
      snapshotId,
      createdAt: nowIso,
      siteUrl: payload.siteUrl,
      siteTitle: payload.siteTitle,
      keyFingerprint: encryption.keyFingerprint,
      keyId: payload.mediaKeyId,
      includesCredentials: payload.includesCredentials,
      tableCounts,
      mediaCount: payload.mediaMeta.length,
    };
    await adapter.putObject(
      `snapshots/${snapshotId}/manifest.json`,
      new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
      "application/json"
    );

    // 4. Prune old snapshots according to configured retention policy
    const prunedSnapshots = await pruneOldSnapshots(
      adapter,
      normalizeRetentionMode(row.retention_mode),
      clampInt(row.retention_value, 1, 3650, 30),
      nowIso
    );

    const target = await recordTargetRunOutcome(runtime.db, provider, {
      status: "ok",
      snapshotId,
      backupAt: nowIso,
      error: null,
      nowIso,
    });

    return {
      provider,
      snapshotId,
      uploadedMedia,
      prunedSnapshots,
      manifest,
      target,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await recordTargetRunOutcome(runtime.db, provider, {
      status: "error",
      error: message,
      nowIso,
    });
    throw error;
  }
}

export interface RestoreBackupResult {
  snapshotId: string;
  restoredTables: number;
  restoredRows: number;
  restoredMedia: number;
}

export async function applyDecryptedSnapshot(
  runtime: SumiRuntime,
  snapshot: SerializedDatabaseSnapshot,
  readFile?: (key: string) => Promise<Uint8Array>
): Promise<RestoreBackupResult> {
  if (snapshot.version !== 1 || !snapshot.tables || typeof snapshot.tables !== "object") {
    throw new BackupError("Unsupported backup snapshot format.", 400, "invalid_snapshot");
  }

  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  let restoredTables = 0;
  let restoredRows = 0;

  for (const [table, rows] of Object.entries(snapshot.tables)) {
    if (!RESTORABLE_TABLES.has(table) || !SAFE_IDENTIFIER_RE.test(table)) continue;
    if (!Array.isArray(rows)) continue;

    if (table === "kv_store") {
      statements.push({ sql: "DELETE FROM kv_store WHERE key LIKE 'sumi:%'" });
    } else {
      statements.push({ sql: `DELETE FROM ${table}` });
    }

    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      if (table === "kv_store") {
        const kvKey = (row as { key?: unknown }).key;
        if (typeof kvKey !== "string" || !kvKey.startsWith("sumi:")) continue;
        if (kvKey === "sumi:self_update_config" && typeof (row as { value?: unknown }).value === "string") {
          try {
            const parsedCfg = JSON.parse((row as { value: string }).value) as Record<string, unknown>;
            parsedCfg.enabled = false;
            row.value = JSON.stringify(parsedCfg);
          } catch {
            continue;
          }
        }
      }
      // Restoring older cached HTML bypasses migrations already applied on this site.
      if ((table === "posts" || table === "collection_items") && typeof row.markdown === "string" && row.markdown.includes("\n")) {
        const rendered = renderMarkdown(row.markdown);
        row.html = rendered.html;
        if (table === "posts") {
          row.excerpt_html = rendered.excerptHtml;
          row.has_more = rendered.hasMore ? 1 : 0;
        }
      }
      // A pre-migration snapshot may still contain an undated schedule.
      if (table === "posts" && row.status === "scheduled" && !row.published_at) row.status = "draft";
      const cols = Object.keys(row).filter((c) => SAFE_IDENTIFIER_RE.test(c));
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => "?").join(", ");
      const params = cols.map((c) => deserializeDbValue(row[c]));
      statements.push({
        sql: `INSERT OR REPLACE INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`,
        params,
      });
      restoredRows += 1;
    }
    restoredTables += 1;
  }

  // Stage only absent immutable files. Never overwrite live objects or commit the
  // database until every required file is available. Keep only one file in memory.
  const added: string[] = [];
  const store = runtime.media;
  try {
    if (readFile) {
      const types = snapshotContentTypes(snapshot);
      const local = new Map((await listBackupMedia(runtime)).map(({ key, size }) => [key, size]));
      const required = new Map(snapshot.mediaMeta.map(({ key, size }) => [key, size]));
      for (const key of types.keys()) {
        // Older backups did not copy PDS blobs or static theme files. They can still be restored in place.
        if (!required.has(key) && !local.has(key)) throw missingMedia(key);
      }
      for (const [key, size] of required) {
        if (typeof key !== "string" || !/^(media|pds-blobs|themes)\//.test(key) ||
            key.includes("\\") || key.split("/").some((part) => !part || part === "." || part === "..")) {
          throw new BackupError("Invalid backup media path.", 400, "invalid_snapshot");
        }
        if (local.has(key)) {
          if (local.get(key) !== size) throw new BackupError(`Local file '${key}' has a different size.`, 409, "media_conflict");
          continue;
        }
        if (!store) throw new BackupError("Configure media storage before restoring.", 409, "media_unavailable");
        const bytes = await readFile(key);
        if (bytes.byteLength !== size) throw new BackupError(`Invalid size for '${key}'.`, 400, "media_size_mismatch");
        added.push(key);
        await store.put(key, bytes, { contentType: types.get(key) ?? inferMimeType(key) });
      }
    }
    if (statements.length > 0) await runtime.db.batch(statements);
  } catch (error) {
    for (const key of added) await store?.delete(key).catch(() => {});
    throw error;
  }
  invalidateThemeCache(runtime.db);

  return {
    snapshotId: snapshot.snapshotId,
    restoredTables,
    restoredRows,
    restoredMedia: added.length,
  };
}

export async function restoreBackupFromProvider(
  runtime: SumiRuntime,
  provider: BackupProvider,
  snapshotId: string,
  recoveryKey: string,
  nowIso = new Date().toISOString()
): Promise<RestoreBackupResult> {
  if (!isSafeSnapshotId(snapshotId)) {
    throw new BackupError("Invalid snapshot ID.", 400, "invalid_snapshot_id");
  }
  const { adapter } = await createAdapterForProvider(runtime, provider, nowIso);
  const encryptedBytes = await adapter.getObject(`snapshots/${snapshotId}/database.enc`);
  if (!encryptedBytes) {
    throw new BackupError(`Snapshot '${snapshotId}' was not found in ${provider}.`, 404, "snapshot_not_found");
  }

  const plaintext = await decryptBackupPayload(encryptedBytes, recoveryKey);
  const snapshot = JSON.parse(new TextDecoder().decode(plaintext)) as SerializedDatabaseSnapshot;
  if (snapshot.snapshotId !== snapshotId) {
    throw new BackupError("Snapshot ID inside encrypted archive does not match requested snapshot.", 400, "snapshot_id_mismatch");
  }
  const prefix = mediaPrefix(snapshot.mediaKeyId);
  return applyDecryptedSnapshot(runtime, snapshot, async (key) => {
    const encrypted = await adapter.getObject(`${prefix}${key}.enc`);
    if (!encrypted) throw missingMedia(key);
    try {
      return await decryptBackupPayload(encrypted, recoveryKey);
    } catch {
      throw new BackupError(`Backup media '${key}' could not be decrypted. Restore aborted.`, 400, "media_decrypt_failed");
    }
  });
}

export async function exportEncryptedSnapshotBytes(
  runtime: SumiRuntime,
  options: { includeCredentials?: boolean; includeOwnerCredentials?: boolean; nowIso?: string; origin?: string } = {}
): Promise<{ snapshotId: string; bytes: Uint8Array }> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const encryption = await getBackupEncryptionRecord(runtime.db);
  if (!encryption) {
    throw new BackupError("Generate a backup recovery key first.", 400, "encryption_key_missing");
  }
  const snapshotId = makeSnapshotId(nowIso);
  const { payload } = await buildSnapshotPayload(runtime, {
    snapshotId,
    nowIso,
    includeCredentials: Boolean(options.includeCredentials),
    includeOwnerCredentials: Boolean(options.includeOwnerCredentials),
    origin: options.origin,
  });
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const bytes = await encryptBackupPayload(plaintext, encryption.publicKeyJwk, encryption.keyFingerprint);
  return { snapshotId, bytes };
}

export async function restoreBackupFromEncryptedBytes(
  runtime: SumiRuntime,
  encryptedBytes: Uint8Array,
  recoveryKey: string
): Promise<RestoreBackupResult> {
  const plaintext = await decryptBackupPayload(encryptedBytes, recoveryKey);
  const snapshot = JSON.parse(new TextDecoder().decode(plaintext)) as SerializedDatabaseSnapshot;
  return applyDecryptedSnapshot(runtime, snapshot);
}

export function isBackupScheduleDue(target: BackupTargetSummary, nowIso: string): boolean {
  if (!target.enabled || !target.configured) return false;

  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return false;

  if (target.lastStatus === "error" && target.updatedAt) {
    const errMs = Date.parse(target.updatedAt);
    if (Number.isFinite(errMs) && nowMs - errMs < ERROR_BACKOFF_MS) {
      return false;
    }
  }

  if (!target.lastBackupAt) return true;
  const lastMs = Date.parse(target.lastBackupAt);
  if (!Number.isFinite(lastMs)) return true;

  if (target.cadence === "every_6_hours") {
    return nowMs - lastMs >= 6 * HOUR_MS;
  }
  if (target.cadence === "every_12_hours") {
    return nowMs - lastMs >= 12 * HOUR_MS;
  }
  if (target.cadence === "custom") {
    return nowMs - lastMs >= Math.max(1, target.intervalHours) * HOUR_MS;
  }

  const now = new Date(nowMs);
  const hour = clampInt(target.scheduleHour, 0, 23, 3);

  if (target.cadence === "daily") {
    const slot = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, 0, 0, 0);
    const mostRecentSlot = nowMs >= slot ? slot : slot - DAY_MS;
    return lastMs < mostRecentSlot;
  }

  if (target.cadence === "weekly") {
    const desiredDay = clampInt(target.scheduleDay, 0, 6, 0);
    const todayDow = now.getUTCDay();
    const diffDays = (todayDow - desiredDay + 7) % 7;
    let slot = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diffDays, hour, 0, 0, 0);
    if (slot > nowMs) {
      slot -= 7 * DAY_MS;
    }
    return lastMs < slot;
  }

  // monthly (days 1..28)
  const desiredDom = clampInt(target.scheduleDay, 1, 28, 1);
  let slot = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), desiredDom, hour, 0, 0, 0);
  if (slot > nowMs) {
    slot = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, desiredDom, hour, 0, 0, 0);
  }
  return lastMs < slot;
}

export async function runScheduledBackupsIfDue(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<Array<{ provider: BackupProvider; status: BackupRunStatus }>> {
  const encryption = await getBackupEncryptionRecord(runtime.db);
  if (!encryption) return [];

  const results: Array<{ provider: BackupProvider; status: BackupRunStatus }> = [];
  for (const provider of ["s3", "gdrive"] as const) {
    const summary = await getBackupTargetSummary(runtime.db, provider);
    if (!isBackupScheduleDue(summary, nowIso)) continue;
    try {
      await runBackupForProvider(runtime, provider, { nowIso });
      results.push({ provider, status: "ok" });
    } catch {
      results.push({ provider, status: "error" });
    }
  }
  return results;
}
