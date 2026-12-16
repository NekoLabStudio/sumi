import type { Database, SumiRuntime } from "../ports/index.js";

export type GitHubAuthKind = "github_app" | "oauth" | "pat";

export interface StoredGitHubConnection {
  accessToken: string;
  refreshToken: string | null;
  tokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
  clientId: string | null;
  appSlug: string | null;
  authKind: GitHubAuthKind;
  accountLogin: string | null;
  accountName: string | null;
  accountAvatar: string | null;
  connectedAt: string;
  refreshedAt: string;
  updatedAt: string;
}

export interface GitHubConnectionSummary {
  connected: boolean;
  authKind: GitHubAuthKind | null;
  accountLogin: string | null;
  accountName: string | null;
  accountAvatar: string | null;
  hasRefreshToken: boolean;
  tokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
  appSlug: string | null;
  installUrl: string | null;
  connectedAt: string | null;
  refreshedAt: string | null;
}

export interface GitHubRepoSummary {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  description: string | null;
  canPush: boolean;
  updatedAt: string | null;
}

export interface GitHubInstallationSummary {
  id: number;
  accountLogin: string;
  htmlUrl: string;
  repositorySelection: "all" | "selected";
}

export interface GitHubRepoListResult {
  repos: GitHubRepoSummary[];
  installations: GitHubInstallationSummary[];
  installUrl: string | null;
}

interface GitHubConnectionRow {
  access_token: string;
  refresh_token: string | null;
  token_expires_at: string | null;
  refresh_token_expires_at: string | null;
  client_id: string | null;
  app_slug: string | null;
  auth_kind: string;
  account_login: string | null;
  account_name: string | null;
  account_avatar: string | null;
  connected_at: string;
  refreshed_at: string;
  updated_at: string;
}

export class GitHubApiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 500, code = "github_error") {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.code = code;
  }
}

export const GITHUB_API_BASE = "https://api.github.com";
export const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
export const GITHUB_PROACTIVE_REFRESH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

function normalizeAuthKind(raw: string | undefined, accessToken: string): GitHubAuthKind {
  if (raw === "github_app" || raw === "oauth" || raw === "pat") return raw;
  if (accessToken.startsWith("ghu_")) return "github_app";
  if (accessToken.startsWith("gho_")) return "oauth";
  return "pat";
}

function rowToConnection(row: GitHubConnectionRow): StoredGitHubConnection {
  return {
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    tokenExpiresAt: row.token_expires_at,
    refreshTokenExpiresAt: row.refresh_token_expires_at,
    clientId: row.client_id,
    appSlug: row.app_slug,
    authKind: normalizeAuthKind(row.auth_kind, row.access_token),
    accountLogin: row.account_login,
    accountName: row.account_name,
    accountAvatar: row.account_avatar,
    connectedAt: row.connected_at,
    refreshedAt: row.refreshed_at,
    updatedAt: row.updated_at,
  };
}

export function buildGitHubInstallUrl(appSlug: string | null | undefined): string | null {
  const cleaned = appSlug?.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned) return null;
  return `https://github.com/apps/${encodeURIComponent(cleaned)}/installations/new`;
}

export function summarizeGitHubConnection(conn: StoredGitHubConnection | null): GitHubConnectionSummary {
  if (!conn) {
    return {
      connected: false,
      authKind: null,
      accountLogin: null,
      accountName: null,
      accountAvatar: null,
      hasRefreshToken: false,
      tokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      appSlug: null,
      installUrl: null,
      connectedAt: null,
      refreshedAt: null,
    };
  }
  return {
    connected: true,
    authKind: conn.authKind,
    accountLogin: conn.accountLogin,
    accountName: conn.accountName,
    accountAvatar: conn.accountAvatar,
    hasRefreshToken: Boolean(conn.refreshToken && conn.clientId),
    tokenExpiresAt: conn.tokenExpiresAt,
    refreshTokenExpiresAt: conn.refreshTokenExpiresAt,
    appSlug: conn.appSlug,
    installUrl: buildGitHubInstallUrl(conn.appSlug),
    connectedAt: conn.connectedAt,
    refreshedAt: conn.refreshedAt,
  };
}

export async function getGitHubConnection(db: Database): Promise<StoredGitHubConnection | null> {
  const row = await db.first<GitHubConnectionRow>("SELECT * FROM github_connection WHERE id = 1");
  return row ? rowToConnection(row) : null;
}

export async function getGitHubConnectionSummary(db: Database): Promise<GitHubConnectionSummary> {
  return summarizeGitHubConnection(await getGitHubConnection(db));
}

export async function deleteGitHubConnection(db: Database): Promise<void> {
  await db.execute("DELETE FROM github_connection WHERE id = 1");
}

export function normalizeGitHubRepo(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cleaned = trimmed
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (
    !owner ||
    !name ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".." ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner) ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(name)
  ) {
    return null;
  }
  return `${owner}/${name}`;
}

export function normalizeGitHubSubpath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!cleaned) return null;
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new GitHubApiError("Theme path cannot contain relative segments.", 400, "invalid_path");
  }
  return segments.join("/");
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeBase64Utf8(base64: string): string {
  return new TextDecoder().decode(decodeBase64ToBytes(base64));
}

function githubHeaders(token?: string | null, extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/vnd.github+json");
  }
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  headers.set("User-Agent", "Sumi/3");
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}

async function readGitHubErrorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { message?: string; error_description?: string; error?: string };
    return data.message || data.error_description || data.error || `GitHub returned HTTP ${res.status}.`;
  } catch {
    return `GitHub returned HTTP ${res.status}.`;
  }
}

export interface SaveGitHubConnectionInput {
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number | null;
  tokenExpiresAt?: string | null;
  refreshTokenExpiresIn?: number | null;
  refreshTokenExpiresAt?: string | null;
  clientId?: string | null;
  appSlug?: string | null;
  authKind?: GitHubAuthKind;
}

export async function saveGitHubConnection(
  runtime: SumiRuntime,
  input: SaveGitHubConnectionInput,
  nowIso = new Date().toISOString()
): Promise<GitHubConnectionSummary> {
  const accessToken = input.accessToken.trim();
  if (!accessToken) {
    throw new GitHubApiError("A GitHub token is required.", 400, "invalid_request");
  }

  const userRes = await runtime.fetch(`${GITHUB_API_BASE}/user`, {
    method: "GET",
    headers: githubHeaders(accessToken),
  });
  if (!userRes.ok) {
    const detail = await readGitHubErrorMessage(userRes);
    throw new GitHubApiError(`Could not verify GitHub token: ${detail}`, userRes.status === 401 ? 401 : 400, "github_auth_failed");
  }

  const user = (await userRes.json()) as { login?: string; name?: string | null; avatar_url?: string | null };
  const nowMs = Date.parse(nowIso);
  const tokenExpiresAt =
    input.tokenExpiresAt ??
    (typeof input.expiresIn === "number" && input.expiresIn > 0
      ? new Date(nowMs + input.expiresIn * 1000).toISOString()
      : null);
  const refreshTokenExpiresAt =
    input.refreshTokenExpiresAt ??
    (typeof input.refreshTokenExpiresIn === "number" && input.refreshTokenExpiresIn > 0
      ? new Date(nowMs + input.refreshTokenExpiresIn * 1000).toISOString()
      : null);
  const authKind = normalizeAuthKind(input.authKind, accessToken);
  const refreshToken = input.refreshToken?.trim() || null;
  const clientId = input.clientId?.trim() || null;
  const appSlug = input.appSlug?.trim() || null;

  await runtime.db.execute(
    `INSERT OR REPLACE INTO github_connection (
      id, access_token, refresh_token, token_expires_at, refresh_token_expires_at,
      client_id, app_slug, auth_kind, account_login, account_name, account_avatar,
      connected_at, refreshed_at, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      accessToken,
      refreshToken,
      tokenExpiresAt,
      refreshTokenExpiresAt,
      clientId,
      appSlug,
      authKind,
      user.login ?? null,
      user.name ?? null,
      user.avatar_url ?? null,
      nowIso,
      nowIso,
      nowIso,
    ]
  );

  return getGitHubConnectionSummary(runtime.db);
}

interface RefreshTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

const githubRefreshLocks = new WeakMap<Database, Promise<StoredGitHubConnection>>();

export async function refreshGitHubAccessToken(
  runtime: SumiRuntime,
  conn: StoredGitHubConnection,
  nowIso = new Date().toISOString()
): Promise<StoredGitHubConnection> {
  const existingLock = githubRefreshLocks.get(runtime.db);
  if (existingLock) {
    return existingLock;
  }

  const run = (async (): Promise<StoredGitHubConnection> => {
    const latest = (await getGitHubConnection(runtime.db)) ?? conn;
    if (!latest.refreshToken || !latest.clientId) {
      throw new GitHubApiError("GitHub access expired. Reconnect GitHub to continue.", 401, "github_reauth_required");
    }

    const params = new URLSearchParams({
      client_id: latest.clientId,
      grant_type: "refresh_token",
      refresh_token: latest.refreshToken,
    });

    const res = await runtime.fetch(GITHUB_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        "User-Agent": "Sumi/3",
      },
      body: params.toString(),
    });

    if (!res.ok) {
      const detail = await readGitHubErrorMessage(res);
      throw new GitHubApiError(`Could not refresh GitHub token: ${detail}`, 401, "github_refresh_failed");
    }

    const data = (await res.json()) as RefreshTokenResponse;
    if (data.error || !data.access_token) {
      const detail = data.error_description || data.error || "GitHub rejected the refresh token.";
      throw new GitHubApiError(`GitHub access expired (${detail}). Reconnect GitHub to continue.`, 401, "github_reauth_required");
    }

    const nowMs = Date.parse(nowIso);
    const nextAccessToken = data.access_token;
    const nextRefreshToken = data.refresh_token || latest.refreshToken;
    const nextTokenExpiresAt =
      typeof data.expires_in === "number" && data.expires_in > 0
        ? new Date(nowMs + data.expires_in * 1000).toISOString()
        : latest.tokenExpiresAt;
    const nextRefreshExpiresAt =
      typeof data.refresh_token_expires_in === "number" && data.refresh_token_expires_in > 0
        ? new Date(nowMs + data.refresh_token_expires_in * 1000).toISOString()
        : latest.refreshTokenExpiresAt;

    await runtime.db.execute(
      `UPDATE github_connection
       SET access_token = ?,
           refresh_token = ?,
           token_expires_at = ?,
           refresh_token_expires_at = ?,
           refreshed_at = ?,
           updated_at = ?
       WHERE id = 1`,
      [nextAccessToken, nextRefreshToken, nextTokenExpiresAt, nextRefreshExpiresAt, nowIso, nowIso]
    );

    return {
      ...latest,
      accessToken: nextAccessToken,
      refreshToken: nextRefreshToken,
      tokenExpiresAt: nextTokenExpiresAt,
      refreshTokenExpiresAt: nextRefreshExpiresAt,
      refreshedAt: nowIso,
      updatedAt: nowIso,
    };
  })();

  githubRefreshLocks.set(runtime.db, run);
  try {
    return await run;
  } finally {
    if (githubRefreshLocks.get(runtime.db) === run) {
      githubRefreshLocks.delete(runtime.db);
    }
  }
}

export async function ensureValidGitHubConnection(
  runtime: SumiRuntime,
  options: { forceRefresh?: boolean; nowIso?: string } = {}
): Promise<StoredGitHubConnection | null> {
  const conn = await getGitHubConnection(runtime.db);
  if (!conn) return null;

  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const canRefresh = Boolean(conn.refreshToken && conn.clientId);

  if (!canRefresh) {
    return conn;
  }

  const expiresMs = conn.tokenExpiresAt ? Date.parse(conn.tokenExpiresAt) : NaN;
  const refreshedMs = Date.parse(conn.refreshedAt);
  const nearExpiry = Number.isFinite(expiresMs) && nowMs + GITHUB_TOKEN_REFRESH_BUFFER_MS >= expiresMs;
  const dueProactive = Number.isFinite(refreshedMs) && nowMs - refreshedMs >= GITHUB_PROACTIVE_REFRESH_INTERVAL_MS;

  if (options.forceRefresh || nearExpiry || dueProactive) {
    return refreshGitHubAccessToken(runtime, conn, nowIso);
  }

  return conn;
}

/**
 * Keeps GitHub App Device Flow refresh tokens alive during Sumi's scheduled tick
 * by proactively rotating them once they are 30 days old (well inside GitHub's
 * 6-month inactivity window).
 */
export async function proactivelyRefreshGitHubTokenIfDue(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<boolean> {
  const conn = await getGitHubConnection(runtime.db);
  if (!conn || !conn.refreshToken || !conn.clientId) return false;

  const nowMs = Date.parse(nowIso);
  const refreshedMs = Date.parse(conn.refreshedAt);
  if (!Number.isFinite(refreshedMs)) return false;
  if (nowMs - refreshedMs < GITHUB_PROACTIVE_REFRESH_INTERVAL_MS) return false;

  await refreshGitHubAccessToken(runtime, conn, nowIso);
  return true;
}

export async function githubApiFetch(
  runtime: SumiRuntime,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: HeadersInit;
    requireAuth?: boolean;
    nowIso?: string;
  } = {}
): Promise<Response> {
  const url = path.startsWith("http://") || path.startsWith("https://") ? path : `${GITHUB_API_BASE}${path}`;
  let conn = await ensureValidGitHubConnection(runtime, { nowIso: options.nowIso });

  if (options.requireAuth && !conn) {
    throw new GitHubApiError("GitHub is not connected.", 400, "github_not_connected");
  }

  const makeInit = (token: string | null): RequestInit => {
    const headers = githubHeaders(token, options.headers);
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    }
    return {
      method: options.method ?? "GET",
      headers,
      body,
    };
  };

  let res = await runtime.fetch(url, makeInit(conn?.accessToken ?? null));

  if (res.status === 401 && conn?.refreshToken && conn.clientId) {
    conn = await refreshGitHubAccessToken(runtime, conn, options.nowIso);
    res = await runtime.fetch(url, makeInit(conn.accessToken));
  }

  return res;
}

export async function githubApiJson<T>(
  runtime: SumiRuntime,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: HeadersInit;
    requireAuth?: boolean;
    nowIso?: string;
  } = {}
): Promise<T> {
  const res = await githubApiFetch(runtime, path, options);
  if (!res.ok) {
    const detail = await readGitHubErrorMessage(res);
    throw new GitHubApiError(detail, res.status, res.status === 401 || res.status === 403 ? "github_auth_failed" : "github_api_error");
  }
  return (await res.json()) as T;
}

interface RawGitHubRepo {
  full_name: string;
  name: string;
  owner?: { login?: string };
  private?: boolean;
  default_branch?: string;
  html_url?: string;
  description?: string | null;
  permissions?: { push?: boolean; admin?: boolean; maintain?: boolean };
  updated_at?: string | null;
}

function mapRawRepo(raw: RawGitHubRepo): GitHubRepoSummary {
  const [ownerFromFull, nameFromFull] = raw.full_name.split("/");
  return {
    fullName: raw.full_name,
    owner: raw.owner?.login ?? ownerFromFull ?? "",
    name: raw.name || nameFromFull || raw.full_name,
    private: Boolean(raw.private),
    defaultBranch: raw.default_branch || "main",
    htmlUrl: raw.html_url || `https://github.com/${raw.full_name}`,
    description: raw.description ?? null,
    canPush: Boolean(raw.permissions?.push || raw.permissions?.admin || raw.permissions?.maintain || raw.permissions === undefined),
    updatedAt: raw.updated_at ?? null,
  };
}

export async function listAccessibleGitHubRepos(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<GitHubRepoListResult> {
  const conn = await ensureValidGitHubConnection(runtime, { nowIso });
  if (!conn) {
    throw new GitHubApiError("GitHub is not connected.", 400, "github_not_connected");
  }

  const installUrl = buildGitHubInstallUrl(conn.appSlug);

  if (conn.authKind === "github_app") {
    const instData = await githubApiJson<{
      installations?: Array<{
        id: number;
        html_url?: string;
        repository_selection?: string;
        account?: { login?: string };
      }>;
    }>(runtime, "/user/installations?per_page=100", { requireAuth: true, nowIso });

    const installations: GitHubInstallationSummary[] = (instData.installations ?? []).map((inst) => ({
      id: inst.id,
      accountLogin: inst.account?.login ?? "",
      htmlUrl: inst.html_url || installUrl || "https://github.com/settings/installations",
      repositorySelection: inst.repository_selection === "all" ? "all" : "selected",
    }));

    const repoMap = new Map<string, GitHubRepoSummary>();
    for (const inst of installations) {
      const reposRes = await githubApiJson<{ repositories?: RawGitHubRepo[] }>(
        runtime,
        `/user/installations/${inst.id}/repositories?per_page=100`,
        { requireAuth: true, nowIso }
      );
      for (const raw of reposRes.repositories ?? []) {
        repoMap.set(raw.full_name.toLowerCase(), mapRawRepo(raw));
      }
    }

    const repos = Array.from(repoMap.values()).sort((a, b) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")
    );
    return { repos, installations, installUrl };
  }

  const rawRepos = await githubApiJson<RawGitHubRepo[]>(
    runtime,
    "/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member",
    { requireAuth: true, nowIso }
  );

  return {
    repos: rawRepos.map(mapRawRepo),
    installations: [],
    installUrl,
  };
}
