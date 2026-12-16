import type { SumiRuntime } from "../ports/index.js";
import { BackupError, type BackupObjectEntry, type BackupStorageAdapter } from "./adapter.js";

export interface GoogleDriveBackupTargetConfig {
  folderName?: string;
  rootFolderId?: string | null;
  accessToken: string;
  refreshToken?: string | null;
  tokenExpiresAt?: string | null;
  clientId?: string | null;
  clientSecret?: string | null;
  accountEmail?: string | null;
  refreshedAt?: string | null;
}

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_DRIVE_API = "https://www.googleapis.com/drive/v3";
export const GOOGLE_DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
export const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file openid email";
export const GOOGLE_REFRESH_BUFFER_MS = 5 * 60 * 1000;
export const GOOGLE_PROACTIVE_REFRESH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

const FOLDER_MIME = "application/vnd.google-apps.folder";

function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export async function refreshGoogleDriveToken(
  fetcher: typeof fetch,
  config: GoogleDriveBackupTargetConfig,
  nowIso = new Date().toISOString()
): Promise<GoogleDriveBackupTargetConfig> {
  if (!config.refreshToken || !config.clientId) {
    throw new BackupError("Google Drive access expired. Reconnect Google Drive to continue.", 401, "gdrive_reauth_required");
  }

  const params = new URLSearchParams({
    client_id: config.clientId,
    grant_type: "refresh_token",
    refresh_token: config.refreshToken,
  });
  if (config.clientSecret) {
    params.set("client_secret", config.clientSecret);
  }

  const res = await fetcher(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      Accept: "application/json",
    },
    body: params.toString(),
  });

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as { error_description?: string; error?: string };
      detail = err.error_description || err.error || detail;
    } catch {
      // ignore
    }
    throw new BackupError(`Could not refresh Google Drive token (${detail}). Reconnect Google Drive.`, 401, "gdrive_refresh_failed");
  }

  const data = (await res.json()) as {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
  };
  if (!data.access_token) {
    throw new BackupError("Google did not return a fresh access token.", 401, "gdrive_refresh_failed");
  }

  const nowMs = Date.parse(nowIso);
  const expiresAt =
    typeof data.expires_in === "number" && data.expires_in > 0
      ? new Date(nowMs + data.expires_in * 1000).toISOString()
      : config.tokenExpiresAt ?? null;

  return {
    ...config,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || config.refreshToken,
    tokenExpiresAt: expiresAt,
    refreshedAt: nowIso,
  };
}

export async function fetchGoogleAccountEmail(fetcher: typeof fetch, accessToken: string): Promise<string | null> {
  try {
    const res = await fetcher(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { email?: string };
    return data.email ?? null;
  } catch {
    return null;
  }
}

export class GoogleDriveBackupAdapter implements BackupStorageAdapter {
  readonly provider = "gdrive" as const;
  private config: GoogleDriveBackupTargetConfig;
  private readonly fetcher: typeof fetch;
  private readonly onConfigUpdated?: (updated: GoogleDriveBackupTargetConfig) => Promise<void>;
  private readonly folderCache = new Map<string, string>();
  private readonly nowIso: string;

  constructor(
    config: GoogleDriveBackupTargetConfig,
    options: {
      fetcher?: typeof fetch;
      onConfigUpdated?: (updated: GoogleDriveBackupTargetConfig) => Promise<void>;
      nowIso?: string;
    } = {}
  ) {
    this.config = { ...config };
    this.fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    this.onConfigUpdated = options.onConfigUpdated;
    this.nowIso = options.nowIso ?? new Date().toISOString();
  }

  get currentConfig(): GoogleDriveBackupTargetConfig {
    return this.config;
  }

  private async ensureAccessToken(forceRefresh = false): Promise<string> {
    const canRefresh = Boolean(this.config.refreshToken && this.config.clientId);
    if (!canRefresh) return this.config.accessToken;

    const nowMs = Date.parse(this.nowIso);
    const expiresMs = this.config.tokenExpiresAt ? Date.parse(this.config.tokenExpiresAt) : NaN;
    const refreshedMs = this.config.refreshedAt ? Date.parse(this.config.refreshedAt) : NaN;
    const nearExpiry = Number.isFinite(expiresMs) && nowMs + GOOGLE_REFRESH_BUFFER_MS >= expiresMs;
    const dueProactive = Number.isFinite(refreshedMs) && nowMs - refreshedMs >= GOOGLE_PROACTIVE_REFRESH_INTERVAL_MS;

    if (forceRefresh || !this.config.accessToken || nearExpiry || dueProactive) {
      this.config = await refreshGoogleDriveToken(this.fetcher, this.config, this.nowIso);
      if (this.onConfigUpdated) {
        await this.onConfigUpdated(this.config);
      }
    }
    return this.config.accessToken;
  }

  private async driveFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.ensureAccessToken(false);
    const makeHeaders = (bearer: string): Headers => {
      const h = new Headers(init.headers);
      h.set("Authorization", `Bearer ${bearer}`);
      return h;
    };

    let res = await this.fetcher(url, { ...init, headers: makeHeaders(token) });
    if (res.status === 401 && this.config.refreshToken && this.config.clientId) {
      const fresh = await this.ensureAccessToken(true);
      res = await this.fetcher(url, { ...init, headers: makeHeaders(fresh) });
    }
    return res;
  }

  private async ensureRootFolder(): Promise<string> {
    if (this.config.rootFolderId) {
      // Verify the cached folder still exists and is not trashed
      const check = await this.driveFetch(
        `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(this.config.rootFolderId)}?fields=id,trashed`
      );
      if (check.ok) {
        const meta = (await check.json()) as { id?: string; trashed?: boolean };
        if (meta.id && !meta.trashed) {
          this.folderCache.set("", meta.id);
          return meta.id;
        }
      }
    }

    const folderName = this.config.folderName?.trim() || "Sumi Backups";
    const q = `name = '${escapeDriveQuery(folderName)}' and mimeType = '${FOLDER_MIME}' and 'root' in parents and trashed = false`;
    const searchRes = await this.driveFetch(
      `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`
    );
    if (!searchRes.ok) {
      throw new BackupError(`Could not access Google Drive (HTTP ${searchRes.status}).`, searchRes.status, "gdrive_api_error");
    }
    const found = (await searchRes.json()) as { files?: Array<{ id: string }> };
    let folderId = found.files?.[0]?.id;

    if (!folderId) {
      const createRes = await this.driveFetch(`${GOOGLE_DRIVE_API}/files?fields=id`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: folderName,
          mimeType: FOLDER_MIME,
        }),
      });
      if (!createRes.ok) {
        throw new BackupError(`Could not create Google Drive backup folder (HTTP ${createRes.status}).`, createRes.status, "gdrive_api_error");
      }
      const created = (await createRes.json()) as { id: string };
      folderId = created.id;
    }

    this.folderCache.set("", folderId);
    if (this.config.rootFolderId !== folderId) {
      this.config = { ...this.config, rootFolderId: folderId };
      if (this.onConfigUpdated) {
        await this.onConfigUpdated(this.config);
      }
    }
    return folderId;
  }

  private async ensureFolderPath(segments: string[], createIfMissing: boolean): Promise<string | null> {
    let parentId = await this.ensureRootFolder();
    let currentPath = "";

    for (const seg of segments) {
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      const cached = this.folderCache.get(currentPath);
      if (cached) {
        parentId = cached;
        continue;
      }

      const q = `name = '${escapeDriveQuery(seg)}' and mimeType = '${FOLDER_MIME}' and '${escapeDriveQuery(parentId)}' in parents and trashed = false`;
      const res = await this.driveFetch(
        `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`
      );
      if (!res.ok) {
        throw new BackupError(`Google Drive folder lookup failed (HTTP ${res.status}).`, res.status, "gdrive_api_error");
      }
      const data = (await res.json()) as { files?: Array<{ id: string }> };
      let nextId = data.files?.[0]?.id ?? null;

      if (!nextId) {
        if (!createIfMissing) return null;
        const createRes = await this.driveFetch(`${GOOGLE_DRIVE_API}/files?fields=id`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: seg,
            mimeType: FOLDER_MIME,
            parents: [parentId],
          }),
        });
        if (!createRes.ok) {
          throw new BackupError(`Google Drive folder creation failed (HTTP ${createRes.status}).`, createRes.status, "gdrive_api_error");
        }
        const created = (await createRes.json()) as { id: string };
        nextId = created.id;
      }

      this.folderCache.set(currentPath, nextId);
      parentId = nextId;
    }

    return parentId;
  }

  private async findFileId(key: string): Promise<{ fileId: string | null; parentId: string | null; name: string }> {
    const parts = key.replace(/^\/+/, "").split("/").filter(Boolean);
    const name = parts.pop()!;
    const parentId = await this.ensureFolderPath(parts, false);
    if (!parentId) return { fileId: null, parentId: null, name };

    const q = `name = '${escapeDriveQuery(name)}' and mimeType != '${FOLDER_MIME}' and '${escapeDriveQuery(parentId)}' in parents and trashed = false`;
    const res = await this.driveFetch(
      `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`
    );
    if (!res.ok) {
      throw new BackupError(`Google Drive file lookup failed (HTTP ${res.status}).`, res.status, "gdrive_api_error");
    }
    const data = (await res.json()) as { files?: Array<{ id: string }> };
    return { fileId: data.files?.[0]?.id ?? null, parentId, name };
  }

  private buildMultipartBody(
    metadata: Record<string, unknown>,
    contentType: string,
    data: Uint8Array
  ): { body: Uint8Array; boundary: string } {
    const boundary = `sumi_drive_${crypto.randomUUID().replace(/-/g, "")}`;
    const encoder = new TextEncoder();
    const head = encoder.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`
    );
    const tail = encoder.encode(`\r\n--${boundary}--`);
    const body = new Uint8Array(head.byteLength + data.byteLength + tail.byteLength);
    body.set(head, 0);
    body.set(data, head.byteLength);
    body.set(tail, head.byteLength + data.byteLength);
    return { body, boundary };
  }

  async putObject(key: string, data: Uint8Array, contentType: string): Promise<void> {
    const parts = key.replace(/^\/+/, "").split("/").filter(Boolean);
    const name = parts.pop()!;
    const parentId = (await this.ensureFolderPath(parts, true))!;

    const q = `name = '${escapeDriveQuery(name)}' and mimeType != '${FOLDER_MIME}' and '${escapeDriveQuery(parentId)}' in parents and trashed = false`;
    const lookupRes = await this.driveFetch(
      `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`
    );
    const existingId = lookupRes.ok
      ? ((await lookupRes.json()) as { files?: Array<{ id: string }> }).files?.[0]?.id ?? null
      : null;

    const metadata = existingId ? { name } : { name, parents: [parentId] };
    const { body, boundary } = this.buildMultipartBody(metadata, contentType, data);
    const uploadUrl = existingId
      ? `${GOOGLE_DRIVE_UPLOAD_API}/files/${encodeURIComponent(existingId)}?uploadType=multipart`
      : `${GOOGLE_DRIVE_UPLOAD_API}/files?uploadType=multipart`;

    const res = await this.driveFetch(uploadUrl, {
      method: existingId ? "PATCH" : "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    });
    if (!res.ok) {
      throw new BackupError(`Google Drive upload of '${key}' failed (HTTP ${res.status}).`, res.status, "gdrive_upload_failed");
    }
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const { fileId } = await this.findFileId(key);
    if (!fileId) return null;
    const res = await this.driveFetch(`${GOOGLE_DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new BackupError(`Google Drive download of '${key}' failed (HTTP ${res.status}).`, res.status, "gdrive_download_failed");
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async listObjects(prefix: string): Promise<BackupObjectEntry[]> {
    const cleaned = prefix.replace(/^\/+|\/+$/g, "");
    const segments = cleaned ? cleaned.split("/").filter(Boolean) : [];
    const startFolderId = await this.ensureFolderPath(segments, false);
    if (!startFolderId) return [];

    const results: BackupObjectEntry[] = [];
    const walk = async (folderId: string, relPrefix: string): Promise<void> => {
      let pageToken: string | null = null;
      for (;;) {
        const q = `'${escapeDriveQuery(folderId)}' in parents and trashed = false`;
        const url = new URL(`${GOOGLE_DRIVE_API}/files`);
        url.searchParams.set("q", q);
        url.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,size)");
        url.searchParams.set("pageSize", "200");
        if (pageToken) url.searchParams.set("pageToken", pageToken);

        const res = await this.driveFetch(url.toString());
        if (!res.ok) {
          throw new BackupError(`Google Drive list failed (HTTP ${res.status}).`, res.status, "gdrive_list_failed");
        }
        const data = (await res.json()) as {
          nextPageToken?: string;
          files?: Array<{ id: string; name: string; mimeType: string; size?: string }>;
        };
        for (const f of data.files ?? []) {
          const childPath = relPrefix ? `${relPrefix}/${f.name}` : f.name;
          if (f.mimeType === FOLDER_MIME) {
            this.folderCache.set(childPath, f.id);
            await walk(f.id, childPath);
          } else {
            results.push({
              key: childPath,
              size: f.size ? Number(f.size) : undefined,
            });
          }
        }
        if (!data.nextPageToken || data.nextPageToken === pageToken) break;
        pageToken = data.nextPageToken;
      }
    };

    await walk(startFolderId, cleaned);
    return results;
  }

  async deleteObject(key: string): Promise<void> {
    const { fileId } = await this.findFileId(key);
    if (!fileId) return;
    const res = await this.driveFetch(`${GOOGLE_DRIVE_API}/files/${encodeURIComponent(fileId)}`, {
      method: "DELETE",
    });
    if (!res.ok && res.status !== 404) {
      throw new BackupError(`Google Drive delete of '${key}' failed (HTTP ${res.status}).`, res.status, "gdrive_delete_failed");
    }
  }

  async testConnection(): Promise<void> {
    await this.ensureRootFolder();
  }
}

export async function proactivelyRefreshGoogleDriveTokenIfDue(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<boolean> {
  const row = await runtime.db.first<{ config_json: string }>(
    "SELECT config_json FROM backup_targets WHERE provider = 'gdrive'"
  );
  if (!row) return false;
  let config: GoogleDriveBackupTargetConfig;
  try {
    config = JSON.parse(row.config_json) as GoogleDriveBackupTargetConfig;
  } catch {
    return false;
  }
  if (!config.refreshToken || !config.clientId) return false;

  const nowMs = Date.parse(nowIso);
  const refreshedMs = config.refreshedAt ? Date.parse(config.refreshedAt) : NaN;
  if (Number.isFinite(refreshedMs) && nowMs - refreshedMs < GOOGLE_PROACTIVE_REFRESH_INTERVAL_MS) {
    return false;
  }

  const fresh = await refreshGoogleDriveToken(runtime.fetch, config, nowIso);
  await runtime.db.execute(
    "UPDATE backup_targets SET config_json = ?, updated_at = ? WHERE provider = 'gdrive'",
    [JSON.stringify(fresh), nowIso]
  );
  return true;
}
