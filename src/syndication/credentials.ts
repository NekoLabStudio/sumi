import type { AppContext } from "../core/context.js";
import { embeddedPdsCarriesBluesky } from "../pds/keys.js";
import { fediverseCarriesMastodon } from "../activitypub/moved.js";
import type { Database, SumiRuntime } from "../ports/index.js";
import { bytesToBase64Url, sha256Base64Url } from "../auth/crypto.js";
import { consumeChallenge, saveChallenge } from "../db/auth.js";
import { resolveAdminAuth } from "../auth/middleware.js";
import { getSiteSettings, updateSiteSettings, type SiteSettings } from "../db/site.js";
import { sanitizeReturnTo } from "../content/safe-html.js";
import { isSafePublicUrl, safePublicFetch } from "../core/safe-fetch.js";
import { bufferChannelMatches, discoverBufferChannels, resolveBufferService } from "./buffer-channels.js";

export const SYNDICATION_PROVIDERS = ["mastodon", "bluesky", "pixelfed", "flickr", "buffer"] as const;
export type SyndicationProvider = (typeof SYNDICATION_PROVIDERS)[number];

export function isSyndicationProvider(value: string): value is SyndicationProvider {
  return (SYNDICATION_PROVIDERS as readonly string[]).includes(value);
}

export interface StoredProviderCredential {
  provider: SyndicationProvider;
  credentials: Record<string, string>;
  accountLabel: string | null;
  connectedAt: string;
  updatedAt: string;
}

export interface BufferFreshness {
  status: "fresh" | "expiring_soon" | "expired" | "reconnect_required";
  daysRemaining?: number;
  expiresAt?: string;
}

export interface BufferChannelItem {
  id: string;
  service: string;
  canonicalService: string;
  displayName: string;
  name: string;
  target: string;
  isDisconnected: boolean;
}

export interface ProviderSummary {
  provider: SyndicationProvider;
  configured: boolean;
  source: "database" | "env" | "none";
  authType?: "oauth" | "api_key";
  accountLabel: string | null;
  instanceUrl?: string;
  handle?: string;
  serviceUrl?: string;
  connectedAt: string | null;
  freshness?: BufferFreshness;
  hiddenByFederation: boolean;
}

export const BUFFER_AUTH_URL = "https://auth.buffer.com/auth";
export const BUFFER_TOKEN_URL = "https://auth.buffer.com/token";
export const BUFFER_OAUTH_SCOPES = "posts:read posts:write account:read offline_access";

const DAY_MS = 24 * 60 * 60 * 1000;
const BUFFER_KEY_TTL_DAYS = 365;
const BUFFER_WARN_WINDOW_DAYS = 30;
const BUFFER_REFRESH_LEAD_MS = 5 * 60 * 1000;
const BUFFER_PROACTIVE_REFRESH_DAYS = 14;

/**
 * Serialises Buffer refresh-token rotation per database instance.
 * Buffer uses single-use refresh tokens and revokes the entire grant on replay,
 * so parallel syndication jobs must share one in-flight refresh promise.
 */
const bufferRefreshLocks = new WeakMap<Database, Promise<string>>();

export function isBufferOAuthCredentials(credentials: Record<string, string>): boolean {
  return credentials.authType === "oauth" || Boolean(credentials.refreshToken || credentials.accessToken);
}

/**
 * Buffer Personal API keys expire 365 days after creation; OAuth connections
 * auto-refresh via single-use rotating refresh tokens and never carry a 1-year ceiling.
 */
export function computeBufferFreshness(
  connectedAt: string | null | undefined,
  nowMs = Date.now(),
  credentials?: Record<string, string>
): BufferFreshness {
  if (credentials && isBufferOAuthCredentials(credentials)) {
    if (credentials.reconnectRequired === "true" ||
        (credentials.refreshAttempt && nowMs - Date.parse(credentials.refreshAttempt) >= 20000) ||
        (!credentials.refreshToken && credentials.expiresAt && Date.parse(credentials.expiresAt) <= nowMs)) {
      return { status: "reconnect_required" };
    }
    return { status: "fresh" };
  }
  if (!connectedAt) return { status: "fresh" };
  const connectedMs = Date.parse(connectedAt);
  if (!Number.isFinite(connectedMs)) return { status: "fresh" };

  const expiresMs = connectedMs + BUFFER_KEY_TTL_DAYS * DAY_MS;
  const expiresAt = new Date(expiresMs).toISOString();
  const ageMs = nowMs - connectedMs;
  if (ageMs < 0) return { status: "fresh", expiresAt };

  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return { status: "expired", daysRemaining: 0, expiresAt };
  }
  const daysRemaining = Math.ceil(remainingMs / DAY_MS);
  if (daysRemaining <= BUFFER_WARN_WINDOW_DAYS) {
    return { status: "expiring_soon", daysRemaining, expiresAt };
  }
  return { status: "fresh", daysRemaining, expiresAt };
}

class BufferReconnectRequired extends Error {
  constructor() {
    super("Buffer needs a new sign-in. Reconnect Buffer to continue.");
  }
}

export async function refreshBufferOAuthToken(
  runtime: SumiRuntime,
  stored: StoredProviderCredential,
  nowIso = new Date().toISOString()
): Promise<string> {
  const existingLock = bufferRefreshLocks.get(runtime.db);
  if (existingLock) {
    return existingLock;
  }

  const run = (async (): Promise<string> => {
    // Re-read the latest row in case another refresh just committed before we acquired the lock.
    const latest = await getStoredProviderCredential(runtime.db, "buffer");
    if (!latest || latest.connectedAt !== stored.connectedAt) throw new Error("Buffer connection changed.");
    if (latest.credentials.reconnectRequired === "true") throw new BufferReconnectRequired();
    if (latest.credentials.refreshToken !== stored.credentials.refreshToken && latest.credentials.accessToken) {
      return latest.credentials.accessToken;
    }
    const refreshToken = (latest.credentials.refreshToken ?? "").trim();
    if (!refreshToken) {
      throw new BufferReconnectRequired();
    }

    const clientId = (latest.credentials.clientId || runtime.config.secrets.BUFFER_CLIENT_ID || "").trim();
    const serverSecret = clientId === runtime.config.secrets.BUFFER_CLIENT_ID ? runtime.config.secrets.BUFFER_CLIENT_SECRET : "";
    const clientSecret = (latest.credentials.clientSecret || serverSecret || "").trim();
    if (!clientId) {
      throw new BufferReconnectRequired();
    }

    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    });
    if (clientSecret) {
      form.set("client_secret", clientSecret);
    }

    // The in-memory lock covers one DB instance. Claim the single-use token
    // durably too, so a second process or a restart cannot replay an exchange.
    if (latest.credentials.refreshAttempt) {
      if (Date.now() - Date.parse(latest.credentials.refreshAttempt) < 20000) {
        throw new Error("Buffer renewal is already in progress.");
      }
      throw new BufferReconnectRequired();
    }
    const attempt = new Date().toISOString();
    const claimed = await runtime.db.execute(
      "UPDATE syndication_credentials SET credentials_json = json_set(credentials_json, '$.refreshAttempt', ?) WHERE provider = 'buffer' AND connected_at = ? AND updated_at = ? AND json_extract(credentials_json, '$.refreshToken') = ? AND json_extract(credentials_json, '$.refreshAttempt') IS NULL",
      [attempt, latest.connectedAt, latest.updatedAt, latest.credentials.refreshToken]
    );
    if (!claimed.changes) throw new Error("Buffer connection changed during refresh.");
    const finishAttempt = async (reconnect: boolean) => {
      // Only an explicit unsuccessful response permits retrying the same token.
      await runtime.db.execute(
        "UPDATE syndication_credentials SET credentials_json = ? WHERE provider = 'buffer' AND connected_at = ? AND json_extract(credentials_json, '$.refreshAttempt') = ?",
        [JSON.stringify(reconnect ? { ...latest.credentials, refreshToken: "", reconnectRequired: "true" } : latest.credentials),
         latest.connectedAt, attempt]
      );
    };

    const res = await runtime.fetch(BUFFER_TOKEN_URL, {
      signal: AbortSignal.timeout(15000),
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    });
    const json = await res.json().catch(() => null) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
    } | null;
    if (res.status === 401 || (res.status < 500 && res.status !== 429 &&
        ["invalid_grant", "invalid_client", "invalid_token", "unauthorized_client"].includes(json?.error ?? ""))) {
      await finishAttempt(true);
      throw new BufferReconnectRequired();
    }
    if (!res.ok || json?.error) {
      await finishAttempt(false);
      throw new Error(`Buffer renewal failed (HTTP ${res.status}).`);
    }
    // A successful exchange consumes the previous token. Never save it for reuse.
    if (!json?.access_token?.trim() || !json.refresh_token?.trim() || json.refresh_token.trim() === refreshToken) {
      await finishAttempt(true);
      throw new BufferReconnectRequired();
    }

    const nowMs = Date.parse(nowIso);
    const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const expiresInSec = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600;
    const nextExpiresAt = new Date(baseMs + expiresInSec * 1000).toISOString();

    const updatedCredentials: Record<string, string> = {
      ...latest.credentials,
      authType: "oauth",
      accessToken: json.access_token,
      refreshToken: json.refresh_token.trim(),
      expiresAt: nextExpiresAt,
      clientId,
      lastRefreshedAt: new Date(baseMs).toISOString(),
    };
    if (clientSecret) {
      updatedCredentials.clientSecret = clientSecret;
    }

    // Never recreate a disconnected account or overwrite a replacement grant.
    const saved = await runtime.db.execute(
      "UPDATE syndication_credentials SET credentials_json = ?, updated_at = ? WHERE provider = 'buffer' AND connected_at = ? AND updated_at = ? AND json_extract(credentials_json, '$.refreshToken') = ?",
      [JSON.stringify(updatedCredentials), new Date().toISOString(), latest.connectedAt, latest.updatedAt, latest.credentials.refreshToken]
    );
    if (!saved.changes) throw new Error("Buffer connection changed during refresh.");

    return json.access_token;
  })();

  bufferRefreshLocks.set(runtime.db, run);
  try {
    return await run;
  } finally {
    if (bufferRefreshLocks.get(runtime.db) === run) {
      bufferRefreshLocks.delete(runtime.db);
    }
  }
}

export async function resolveValidBufferAccessToken(
  runtime: SumiRuntime,
  site: SiteSettings,
  options: { rejected?: { token: string; connectedAt: string | null }; nowIso?: string } = {}
): Promise<{ token: string; isOAuth: boolean; canRefresh: boolean; connectedAt: string | null; credentials: Record<string, string> }> {
  const resolved = await resolveProviderCredentials(runtime, site, "buffer");
  if (resolved.source === "none") {
    throw new Error("Buffer is not connected. Connect Buffer in Social & Federation.");
  }

  if (options.rejected && (resolved.connectedAt !== options.rejected.connectedAt || !isBufferOAuthCredentials(resolved.credentials))) {
    throw new Error("Buffer connection changed.");
  }
  if (isBufferOAuthCredentials(resolved.credentials)) {
    if (resolved.credentials.reconnectRequired === "true") throw new BufferReconnectRequired();
    const accessToken = (resolved.credentials.accessToken ?? "").trim();
    const refreshToken = (resolved.credentials.refreshToken ?? "").trim();
    const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    const expiresMs = resolved.credentials.expiresAt ? Date.parse(resolved.credentials.expiresAt) : NaN;
    const needsRefresh =
      options.rejected?.token === accessToken ||
      !accessToken ||
      (Number.isFinite(expiresMs) && expiresMs - nowMs <= BUFFER_REFRESH_LEAD_MS);

    if (needsRefresh && refreshToken) {
      const stored = await getStoredProviderCredential(runtime.db, "buffer");
      if (!stored || stored.connectedAt !== resolved.connectedAt) throw new Error("Buffer connection changed.");
      if (stored.credentials.refreshToken !== refreshToken) {
        return resolveValidBufferAccessToken(runtime, site, { nowIso: options.nowIso });
      }
      const refreshed = await refreshBufferOAuthToken(runtime, stored, options.nowIso);
      const updated = await getStoredProviderCredential(runtime.db, "buffer");
      if (!updated || updated.connectedAt !== resolved.connectedAt || updated.credentials.accessToken !== refreshed) {
        throw new Error("Buffer connection changed.");
      }
      return { token: refreshed, isOAuth: true, canRefresh: true, connectedAt: updated.connectedAt, credentials: updated.credentials };
    }

    if (!accessToken) {
      throw new BufferReconnectRequired();
    }
    return {
      token: accessToken,
      isOAuth: true,
      canRefresh: Boolean(refreshToken),
      connectedAt: resolved.connectedAt,
      credentials: resolved.credentials,
    };
  }

  const apiKey = (resolved.credentials.apiKey ?? "").trim();
  if (!apiKey) {
    throw new Error("Buffer is not connected. Connect Buffer in Social & Federation.");
  }
  return {
    token: apiKey,
    isOAuth: false,
    canRefresh: false,
    connectedAt: resolved.connectedAt,
    credentials: resolved.credentials,
  };
}

export async function proactivelyRefreshBufferTokenIfDue(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<boolean> {
  const stored = await getStoredProviderCredential(runtime.db, "buffer");
  if (!stored || !isBufferOAuthCredentials(stored.credentials) || !stored.credentials.refreshToken) {
    return false;
  }
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return false;

  const lastRefreshedStr = stored.credentials.lastRefreshedAt || stored.updatedAt || stored.connectedAt;
  const lastMs = Date.parse(lastRefreshedStr);
  if (Number.isFinite(lastMs) && nowMs - lastMs < BUFFER_PROACTIVE_REFRESH_DAYS * DAY_MS) {
    return false;
  }

  await refreshBufferOAuthToken(runtime, stored, nowIso);
  return true;
}

export async function getStoredProviderCredential(
  db: Database,
  provider: SyndicationProvider
): Promise<StoredProviderCredential | null> {
  const row = await db.first<{
    provider: string;
    credentials_json: string;
    account_label: string | null;
    connected_at: string;
    updated_at: string;
  }>("SELECT * FROM syndication_credentials WHERE provider = ?", [provider]);
  if (!row) return null;
  let credentials: Record<string, string> = {};
  try {
    credentials = JSON.parse(row.credentials_json) as Record<string, string>;
  } catch {
    credentials = {};
  }
  return {
    provider,
    credentials,
    accountLabel: row.account_label,
    connectedAt: row.connected_at,
    updatedAt: row.updated_at,
  };
}

export async function listStoredProviderCredentials(db: Database): Promise<StoredProviderCredential[]> {
  const rows = await db.query<{
    provider: string;
    credentials_json: string;
    account_label: string | null;
    connected_at: string;
    updated_at: string;
  }>("SELECT * FROM syndication_credentials ORDER BY provider ASC");

  const out: StoredProviderCredential[] = [];
  for (const row of rows) {
    if (!isSyndicationProvider(row.provider)) continue;
    let credentials: Record<string, string> = {};
    try {
      credentials = JSON.parse(row.credentials_json) as Record<string, string>;
    } catch {
      credentials = {};
    }
    out.push({
      provider: row.provider,
      credentials,
      accountLabel: row.account_label,
      connectedAt: row.connected_at,
      updatedAt: row.updated_at,
    });
  }
  return out;
}

export async function upsertProviderCredential(
  db: Database,
  input: {
    provider: SyndicationProvider;
    credentials: Record<string, string>;
    accountLabel?: string | null;
    connectedAt?: string;
  }
): Promise<StoredProviderCredential> {
  const now = new Date().toISOString();
  const connectedAt = input.connectedAt ?? now;
  await db.execute(
    `INSERT INTO syndication_credentials (provider, credentials_json, account_label, connected_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET
       credentials_json = excluded.credentials_json,
       account_label = excluded.account_label,
       connected_at = excluded.connected_at,
       updated_at = excluded.updated_at`,
    [
      input.provider,
      JSON.stringify(input.credentials),
      input.accountLabel ?? null,
      connectedAt,
      now,
    ]
  );
  return {
    provider: input.provider,
    credentials: input.credentials,
    accountLabel: input.accountLabel ?? null,
    connectedAt,
    updatedAt: now,
  };
}

export async function deleteProviderCredential(db: Database, provider: SyndicationProvider): Promise<void> {
  await db.execute("DELETE FROM syndication_credentials WHERE provider = ?", [provider]);
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export interface ResolvedProviderCredentials {
  source: "database" | "env" | "none";
  credentials: Record<string, string>;
  accountLabel: string | null;
  connectedAt: string | null;
}

export async function resolveProviderCredentials(
  runtime: SumiRuntime,
  site: SiteSettings,
  provider: SyndicationProvider
): Promise<ResolvedProviderCredentials> {
  const stored = await getStoredProviderCredential(runtime.db, provider);
  if (stored) {
    return {
      source: "database",
      credentials: stored.credentials,
      accountLabel: stored.accountLabel,
      connectedAt: stored.connectedAt,
    };
  }

  const s = runtime.config.secrets;
  const settings = site.syndicationConfig.settings ?? {};

  if (provider === "mastodon") {
    const instanceUrl = settings.mastodon_instance || s.MASTODON_INSTANCE_URL || s.MASTODON_INSTANCE || "";
    const accessToken = s.MASTODON_ACCESS_TOKEN || "";
    if (instanceUrl && accessToken) {
      return {
        source: "env",
        credentials: { instanceUrl: normalizeUrl(instanceUrl), accessToken },
        accountLabel: null,
        connectedAt: null,
      };
    }
  } else if (provider === "pixelfed") {
    const instanceUrl = settings.pixelfed_instance || s.PIXELFED_INSTANCE_URL || s.PIXELFED_INSTANCE || "";
    const accessToken = s.PIXELFED_ACCESS_TOKEN || "";
    if (instanceUrl && accessToken) {
      return {
        source: "env",
        credentials: { instanceUrl: normalizeUrl(instanceUrl), accessToken },
        accountLabel: null,
        connectedAt: null,
      };
    }
  } else if (provider === "bluesky") {
    const serviceUrl = normalizeUrl(settings.bluesky_service || s.BLUESKY_SERVICE || "https://bsky.social");
    const identifier = settings.bluesky_handle || s.BLUESKY_IDENTIFIER || s.BLUESKY_HANDLE || "";
    const appPassword = s.BLUESKY_APP_PASSWORD || "";
    if (identifier && appPassword) {
      return {
        source: "env",
        credentials: { serviceUrl, identifier, appPassword },
        accountLabel: identifier,
        connectedAt: null,
      };
    }
  } else if (provider === "flickr") {
    const consumerKey = s.FLICKR_API_KEY || s.FLICKR_CONSUMER_KEY || "";
    const consumerSecret = s.FLICKR_API_SECRET || s.FLICKR_CONSUMER_SECRET || "";
    const accessToken = s.FLICKR_ACCESS_TOKEN || "";
    const tokenSecret = s.FLICKR_ACCESS_SECRET || s.FLICKR_ACCESS_TOKEN_SECRET || "";
    const userNsid = s.FLICKR_USER_NSID || "";
    if (consumerKey && consumerSecret && accessToken && tokenSecret) {
      return {
        source: "env",
        credentials: {
          consumerKey,
          consumerSecret,
          accessToken,
          tokenSecret,
          ...(userNsid ? { userNsid } : {}),
        },
        accountLabel: null,
        connectedAt: null,
      };
    }
  } else if (provider === "buffer") {
    const apiKey = s.BUFFER_API_KEY || "";
    if (apiKey) {
      return {
        source: "env",
        credentials: { apiKey },
        accountLabel: null,
        connectedAt: null,
      };
    }
  }

  return { source: "none", credentials: {}, accountLabel: null, connectedAt: null };
}

export async function listProviderSummaries(
  runtime: SumiRuntime,
  site: SiteSettings
): Promise<{
  summaries: ProviderSummary[];
  configuredMap: Record<SyndicationProvider, boolean>;
  bufferFreshness: BufferFreshness | null;
}> {
  const blueskyIsNative = await embeddedPdsCarriesBluesky(runtime.db, site.features.atprotoPds);
  const mastodonIsNative = await fediverseCarriesMastodon(runtime.db, site.features.activitypub);
  const resolvedList = await Promise.all(
    SYNDICATION_PROVIDERS.map(async (provider) => ({
      provider,
      resolved: await resolveProviderCredentials(runtime, site, provider),
    }))
  );

  const configuredMap: Record<SyndicationProvider, boolean> = {
    mastodon: false,
    pixelfed: false,
    bluesky: false,
    flickr: false,
    buffer: false,
  };
  let bufferFreshness: BufferFreshness | null = null;

  const summaries: ProviderSummary[] = resolvedList.map(({ provider, resolved }) => {
    const configured = resolved.source !== "none";
    configuredMap[provider] = configured;
    const hiddenByFederation =
      (provider === "mastodon" && mastodonIsNative) ||
      (provider === "bluesky" && blueskyIsNative);
    const freshness =
      provider === "buffer" && configured
        ? computeBufferFreshness(resolved.connectedAt, Date.now(), resolved.credentials)
        : undefined;
    if (provider === "buffer" && freshness) {
      bufferFreshness = freshness;
    }

    const authType: "oauth" | "api_key" | undefined =
      provider === "buffer" && configured
        ? isBufferOAuthCredentials(resolved.credentials)
          ? "oauth"
          : "api_key"
        : undefined;

    return {
      provider,
      configured,
      source: resolved.source,
      authType,
      accountLabel: resolved.accountLabel,
      instanceUrl: resolved.credentials.instanceUrl,
      handle: resolved.credentials.identifier,
      serviceUrl: resolved.credentials.serviceUrl,
      connectedAt: resolved.connectedAt,
      freshness,
      hiddenByFederation,
    };
  });

  return { summaries, configuredMap, bufferFreshness };
}

type BufferAuth = Awaited<ReturnType<typeof resolveValidBufferAccessToken>>;

export async function withBufferAuth<T>(
  runtime: SumiRuntime, site: SiteSettings, valid: BufferAuth, request: (token: string) => Promise<T>
): Promise<{ valid: BufferAuth; value: T }> {
  try {
    return { valid, value: await request(valid.token) };
  } catch (error) {
    if (!(error instanceof BufferReconnectRequired) || !valid.canRefresh) throw error;
    const renewed = await resolveValidBufferAccessToken(runtime, site, { rejected: valid });
    return { valid: renewed, value: await request(renewed.token) };
  }
}

export async function bufferGraphql(runtime: SumiRuntime, token: string, query: string,
  variables?: Record<string, unknown>, timeout = 15000): Promise<Record<string, unknown>> {
  const res = await runtime.fetch("https://api.buffer.com", {
    signal: AbortSignal.timeout(timeout),
    method: "POST",
    headers: { authorization: `Bearer ${token.trim()}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401) throw new BufferReconnectRequired();
  if (!res.ok) throw new Error(`Buffer API error (${res.status}).`);
  const json = await res.json() as { data?: Record<string, unknown>; errors?: { message: string; extensions?: { code?: string } }[] };
  if (json.errors?.length) {
    // Never replay a mutation that may have partially succeeded.
    if ((!json.data || Object.values(json.data).every(value => value == null)) &&
        json.errors.every(e => e.extensions?.code === "UNAUTHENTICATED" || /^access token is not valid[.]?$/i.test(e.message))) {
      throw new BufferReconnectRequired();
    }
    if (json.errors.some(e => /not authorized to access this resource/i.test(e.message))) {
      throw new Error("Buffer channel lookup failed: Not authorized to access this resource");
    }
    throw new Error("Buffer API request failed.");
  }
  if (!json.data) throw new Error("Buffer returned no data.");
  return json.data;
}

export async function fetchBufferChannelsWithKey(
  runtime: SumiRuntime,
  apiKey: string
): Promise<BufferChannelItem[]> {
  const rawChannels = await discoverBufferChannels((query, variables) => bufferGraphql(runtime, apiKey, query, variables));
  const eligible = rawChannels.filter((ch) => !resolveBufferService(ch.service).excluded);

  return eligible.map((ch) => {
    const info = resolveBufferService(ch.service);
    const displayName = (ch.displayName || ch.name || info.canonical).trim();
    // Adding a second account must never change the first account's target.
    const slug = (ch.name || ch.displayName || "").trim().replace(/^@+/, "").toLowerCase();
    const account = slug && !slug.includes(",") && !slug.startsWith("id:") &&
      eligible.filter(other => bufferChannelMatches(other, info.canonical, slug)).length === 1
      ? slug : "id:" + ch.id;
    const target = "buffer:" + info.canonical + "@" + account;
    return {
      id: ch.id,
      service: ch.service,
      canonicalService: info.canonical,
      displayName,
      name: ch.name ?? displayName,
      target,
      isDisconnected: Boolean(ch.isDisconnected),
    };
  });
}

function percentEncode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function signFlickrOAuth1(
  method: string,
  url: string,
  params: Record<string, string>,
  consumerSecret: string,
  tokenSecret: string
): Promise<string> {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k]!)}`)
    .join("&");
  const baseString = `${method.toUpperCase()}&${percentEncode(url)}&${percentEncode(sorted)}`;
  const signingKey = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(baseString));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

export async function verifyProviderCredentials(
  runtime: SumiRuntime,
  provider: SyndicationProvider,
  credentials: Record<string, string>
): Promise<{ accountLabel: string | null; channels?: BufferChannelItem[] }> {
  if (provider === "mastodon" || provider === "pixelfed") {
    const base = normalizeUrl(credentials.instanceUrl ?? "");
    const token = (credentials.accessToken ?? "").trim();
    if (!base || !token) {
      throw new Error(`Enter both the ${provider === "mastodon" ? "Mastodon" : "Pixelfed"} instance URL and access token.`);
    }
    const res = await safePublicFetch(runtime, `${base}/api/v1/accounts/verify_credentials`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Could not verify credentials on ${base} (HTTP ${res.status}).`);
    }
    const acct = (await res.json()) as { username?: string; acct?: string };
    const host = new URL(base).host;
    const handle = acct.username ? `@${acct.username}@${host}` : host;
    return { accountLabel: handle };
  }

  if (provider === "bluesky") {
    const service = normalizeUrl(credentials.serviceUrl || "https://bsky.social");
    const identifier = (credentials.identifier ?? "").trim().replace(/^@+/, "");
    const appPassword = (credentials.appPassword ?? "").trim();
    if (!identifier || !appPassword) {
      throw new Error("Enter both your Bluesky handle and app password.");
    }
    const res = await safePublicFetch(runtime, `${service}/xrpc/com.atproto.server.createSession`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier, password: appPassword }),
    });
    if (!res.ok) {
      throw new Error(`Bluesky rejected those credentials (HTTP ${res.status}).`);
    }
    const session = (await res.json()) as { handle?: string };
    return { accountLabel: session.handle ? `@${session.handle}` : `@${identifier}` };
  }

  if (provider === "flickr") {
    const consumerKey = (credentials.consumerKey ?? "").trim();
    const consumerSecret = (credentials.consumerSecret ?? "").trim();
    const accessToken = (credentials.accessToken ?? "").trim();
    const tokenSecret = (credentials.tokenSecret ?? "").trim();
    if (!consumerKey || !consumerSecret || !accessToken || !tokenSecret) {
      throw new Error("Enter all four Flickr OAuth credentials.");
    }
    const restUrl = "https://www.flickr.com/services/rest/";
    const params: Record<string, string> = {
      format: "json",
      method: "flickr.test.login",
      nojsoncallback: "1",
      oauth_consumer_key: consumerKey,
      oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
      oauth_signature_method: "HMAC-SHA1",
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_token: accessToken,
      oauth_version: "1.0",
    };
    const sig = await signFlickrOAuth1("GET", restUrl, params, consumerSecret, tokenSecret);
    const query = new URLSearchParams({ ...params, oauth_signature: sig });
    const res = await runtime.fetch(`${restUrl}?${query.toString()}`);
    const body = (await res.json().catch(() => ({}))) as {
      stat?: string;
      message?: string;
      user?: { username?: { _content?: string } };
    };
    if (!res.ok || body.stat !== "ok") {
      throw new Error(body.message || `Flickr verification failed (HTTP ${res.status}).`);
    }
    return { accountLabel: body.user?.username?._content ?? "Flickr" };
  }

  // Buffer (supports both OAuth access token and Personal API key)
  const token = ((isBufferOAuthCredentials(credentials) ? credentials.accessToken : credentials.apiKey) ?? "").trim();
  if (!token) {
    throw new Error("Enter your Buffer API key or connect with Buffer OAuth.");
  }
  const channels = await fetchBufferChannelsWithKey(runtime, token);
  const label =
    channels.length > 0
      ? `${channels.length} channel${channels.length === 1 ? "" : "s"}`
      : "Connected";
  return { accountLabel: label, channels };
}

// --- REST API handlers ---

export async function handleListSyndicationProvidersApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const { summaries, bufferFreshness } = await listProviderSummaries(runtime, site);
  return c.json({
    syndicationEnabled: site.features.syndication,
    targets: site.syndicationConfig.targets,
    providers: summaries,
    bufferFreshness,
  });
}

export async function handlePutSyndicationProviderApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const rawProvider = (c.req.param("provider") ?? "").toLowerCase();
  if (!isSyndicationProvider(rawProvider)) {
    return c.json({ error: "unknown_provider", message: "Unsupported syndication provider." }, 400);
  }

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const shouldVerify = body.verify !== false;
  const autoEnableTarget = body.enableTarget !== false;

  const credentials: Record<string, string> = {};
  if (rawProvider === "mastodon" || rawProvider === "pixelfed") {
    credentials.instanceUrl = normalizeUrl(String(body.instanceUrl ?? ""));
    credentials.accessToken = String(body.accessToken ?? "").trim();
    if (!credentials.instanceUrl || !credentials.accessToken) {
      return c.json({ error: "invalid_request", message: "Instance URL and access token are required." }, 400);
    }
  } else if (rawProvider === "bluesky") {
    credentials.serviceUrl = normalizeUrl(String(body.serviceUrl ?? "https://bsky.social"));
    credentials.identifier = String(body.identifier ?? body.handle ?? "").trim().replace(/^@+/, "");
    credentials.appPassword = String(body.appPassword ?? "").trim();
    if (!credentials.identifier || !credentials.appPassword) {
      return c.json({ error: "invalid_request", message: "Bluesky handle and app password are required." }, 400);
    }
  } else if (rawProvider === "flickr") {
    credentials.consumerKey = String(body.consumerKey ?? "").trim();
    credentials.consumerSecret = String(body.consumerSecret ?? "").trim();
    credentials.accessToken = String(body.accessToken ?? "").trim();
    credentials.tokenSecret = String(body.tokenSecret ?? "").trim();
    if (!credentials.consumerKey || !credentials.consumerSecret || !credentials.accessToken || !credentials.tokenSecret) {
      return c.json({ error: "invalid_request", message: "All four Flickr OAuth credentials are required." }, 400);
    }
  } else if (rawProvider === "buffer") {
    const accessToken = String(body.accessToken ?? "").trim();
    const apiKey = String(body.apiKey ?? "").trim();
    if (accessToken) {
      credentials.authType = "oauth";
      credentials.accessToken = accessToken;
      const refreshToken = String(body.refreshToken ?? "").trim();
      if (refreshToken) credentials.refreshToken = refreshToken;
      const clientId = String(body.clientId ?? runtime.config.secrets.BUFFER_CLIENT_ID ?? "").trim();
      if (clientId) credentials.clientId = clientId;
      const clientSecret = String(body.clientSecret ?? "").trim();
      if (clientSecret) credentials.clientSecret = clientSecret;
      const rawExpiresAt = String(body.expiresAt ?? "").trim();
      const rawExpiresIn = Number(body.expiresIn);
      if (rawExpiresAt && Number.isFinite(Date.parse(rawExpiresAt))) {
        credentials.expiresAt = rawExpiresAt;
      } else if (Number.isFinite(rawExpiresIn) && rawExpiresIn > 0) {
        credentials.expiresAt = new Date(Date.now() + rawExpiresIn * 1000).toISOString();
      } else {
        credentials.expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
      }
      credentials.lastRefreshedAt = new Date().toISOString();
    } else if (apiKey) {
      credentials.authType = "api_key";
      credentials.apiKey = apiKey;
    } else {
      return c.json({ error: "invalid_request", message: "Buffer OAuth access token or API key is required." }, 400);
    }
  }

  let accountLabel: string | null = null;
  let channels: BufferChannelItem[] | undefined;

  if (shouldVerify) {
    try {
      const verified = await verifyProviderCredentials(runtime, rawProvider, credentials);
      accountLabel = verified.accountLabel;
      channels = verified.channels;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not verify credentials.";
      return c.json({ error: "verification_failed", message: msg }, 400);
    }
  } else {
    accountLabel =
      rawProvider === "bluesky"
        ? `@${credentials.identifier}`
        : rawProvider === "mastodon" || rawProvider === "pixelfed"
          ? new URL(credentials.instanceUrl!).host
          : null;
  }

  if (rawProvider === "buffer" && credentials.authType === "oauth" && (!credentials.refreshToken || !credentials.clientId)) {
    return c.json({ error: "verification_failed", message: "Enable offline access for this Buffer app and sign in again." }, 400);
  }

  const saved = await upsertProviderCredential(runtime.db, {
    provider: rawProvider,
    credentials,
    accountLabel,
  });

  // For direct providers (not Buffer, where the user picks channels), optionally add target & enable syndication.
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (autoEnableTarget && rawProvider !== "buffer") {
    const blockedByFed =
      (rawProvider === "mastodon" && (await fediverseCarriesMastodon(runtime.db, site.features.activitypub))) ||
      (rawProvider === "bluesky" && (await embeddedPdsCarriesBluesky(runtime.db, site.features.atprotoPds)));
    if (!blockedByFed) {
      const targets = Array.from(new Set([...site.syndicationConfig.targets, rawProvider]));
      await updateSiteSettings(
        runtime.db,
        {
          features: { ...site.features, syndication: true },
          syndicationConfig: { ...site.syndicationConfig, targets },
        },
        runtime.config.siteUrl ?? origin
      );
    }
  }

  return c.json({
    ok: true,
    provider: rawProvider,
    authType: rawProvider === "buffer" ? (isBufferOAuthCredentials(credentials) ? "oauth" : "api_key") : undefined,
    accountLabel: saved.accountLabel,
    connectedAt: saved.connectedAt,
    freshness: rawProvider === "buffer" ? computeBufferFreshness(saved.connectedAt, Date.now(), credentials) : undefined,
    channels,
  });
}

export async function handleDeleteSyndicationProviderApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const rawProvider = (c.req.param("provider") ?? "").toLowerCase();
  if (!isSyndicationProvider(rawProvider)) {
    return c.json({ error: "unknown_provider", message: "Unsupported syndication provider." }, 400);
  }

  await deleteProviderCredential(runtime.db, rawProvider);

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const remainingTargets = site.syndicationConfig.targets.filter((t) => {
    const prefix = t.trim().toLowerCase().split(":")[0];
    return prefix !== rawProvider;
  });
  await updateSiteSettings(
    runtime.db,
    {
      syndicationConfig: { ...site.syndicationConfig, targets: remainingTargets },
    },
    runtime.config.siteUrl ?? origin
  );

  return c.json({ ok: true, targets: remainingTargets });
}

export async function handleTestSyndicationProviderApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const rawProvider = (c.req.param("provider") ?? "").toLowerCase();
  if (!isSyndicationProvider(rawProvider)) {
    return c.json({ error: "unknown_provider", message: "Unsupported syndication provider." }, 400);
  }

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const resolved = await resolveProviderCredentials(runtime, site, rawProvider);
  if (resolved.source === "none") {
    return c.json({ error: "not_configured", message: `${rawProvider} is not connected yet.` }, 400);
  }

  try {
    const result = rawProvider === "buffer" && isBufferOAuthCredentials(resolved.credentials)
      ? (await withBufferAuth(runtime, site, await resolveValidBufferAccessToken(runtime, site),
          token => verifyProviderCredentials(runtime, rawProvider, { ...resolved.credentials, accessToken: token }))).value
      : await verifyProviderCredentials(runtime, rawProvider, resolved.credentials);
    return c.json({ ok: true, accountLabel: result.accountLabel, channels: result.channels });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Connection test failed.";
    return c.json({ error: "verification_failed", message: msg }, 400);
  }
}

export async function handleListBufferChannelsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);

  try {
    const { valid, value: channels } = await withBufferAuth(runtime, site,
      await resolveValidBufferAccessToken(runtime, site), token => fetchBufferChannelsWithKey(runtime, token));
    return c.json({
      channels,
      authType: valid.isOAuth ? "oauth" : "api_key",
      freshness: computeBufferFreshness(valid.connectedAt, Date.now(), valid.credentials),
    });
  } catch (err) {
    if (err instanceof BufferReconnectRequired) {
      return c.json({ error: "buffer_reconnect_required", message: err.message }, 409);
    }
    const msg = "Could not load Buffer channels. Please try again.";
    return c.json({ error: "buffer_error", message: msg }, 400);
  }
}


// --- One-click OAuth flows (Mastodon, Pixelfed dynamic apps, Buffer PKCE + Flickr OAuth 1.0a) ---

interface PendingSyndicationOAuth {
  provider: "mastodon" | "pixelfed" | "flickr" | "buffer";
  instanceUrl?: string;
  clientId?: string;
  clientSecret?: string;
  codeVerifier?: string;
  redirectUri: string;
  consumerKey?: string;
  consumerSecret?: string;
  requestToken?: string;
  requestTokenSecret?: string;
  returnTo: string;
}

// The app receives only the provider name after the authenticated exchange.
const inksteadSyndicationCallback = "inkstead://syndication";

export async function handleStartSyndicationOAuthApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const rawProvider = (c.req.param("provider") ?? "").toLowerCase();
  if (rawProvider !== "mastodon" && rawProvider !== "pixelfed" && rawProvider !== "flickr" && rawProvider !== "buffer") {
    return c.json({ error: "unsupported_oauth", message: "OAuth setup is supported for Mastodon, Pixelfed, Buffer and Flickr." }, 400);
  }

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const siteBase = (site.url || origin).replace(/\/+$/, "");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, string | undefined>;
  const returnTo = body.returnTo === inksteadSyndicationCallback && rawProvider !== "buffer"
    ? inksteadSyndicationCallback
    : sanitizeReturnTo(body.returnTo, "/admin/social");

  if (rawProvider === "mastodon" || rawProvider === "pixelfed") {
    const instanceUrl = normalizeUrl(body.instanceUrl ?? "");
    if (!instanceUrl || !isSafePublicUrl(instanceUrl)) {
      return c.json({ error: "invalid_request", message: "Enter a public instance domain (e.g. mastodon.social)." }, 400);
    }

    const redirectUri = `${siteBase}/admin/social/oauth/${rawProvider}/callback`;
    // Replies need read:search to find the post being answered on the user's server.
    // Pixelfed only knows the coarse read/write scopes.
    const scopes = rawProvider === "pixelfed" ? "read write" : "read:accounts read:search write:statuses write:media";

    const regRes = await safePublicFetch(runtime, `${instanceUrl}/api/v1/apps`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: site.title ? `${site.title} (Sumi)` : "Sumi",
        redirect_uris: redirectUri,
        scopes,
        website: siteBase,
      }),
    });
    if (!regRes.ok) {
      return c.json(
        { error: "app_registration_failed", message: `Could not register OAuth app on ${instanceUrl} (HTTP ${regRes.status}).` },
        400
      );
    }
    const app = (await regRes.json()) as { client_id?: string; client_secret?: string };
    if (!app.client_id || !app.client_secret) {
      return c.json({ error: "app_registration_failed", message: "Instance did not return OAuth client credentials." }, 400);
    }

    const state = await saveChallenge(
      runtime.db,
      "syndication_oauth",
      JSON.stringify({
        provider: rawProvider,
        instanceUrl,
        clientId: app.client_id,
        clientSecret: app.client_secret,
        redirectUri,
        returnTo,
      } satisfies PendingSyndicationOAuth),
      10
    );

    const authParams = new URLSearchParams({
      response_type: "code",
      client_id: app.client_id,
      redirect_uri: redirectUri,
      scope: scopes,
      state,
    });
    return c.json({
      ok: true,
      authorizeUrl: `${instanceUrl}/oauth/authorize?${authParams.toString()}`,
    });
  }

  if (rawProvider === "buffer") {
    const clientId = (body.clientId ?? runtime.config.secrets.BUFFER_CLIENT_ID ?? "").trim();
    const clientSecret = (body.clientSecret ?? runtime.config.secrets.BUFFER_CLIENT_SECRET ?? "").trim();
    if (!clientId) {
      return c.json(
        {
          error: "buffer_oauth_not_configured",
          message: "Set BUFFER_CLIENT_ID on the server to use Buffer OAuth from the web admin, or connect via Inkstead or a Personal API key.",
        },
        400
      );
    }

    const redirectUri = `${siteBase}/admin/social/oauth/buffer/callback`;
    const verifierBytes = new Uint8Array(32);
    crypto.getRandomValues(verifierBytes);
    const codeVerifier = bytesToBase64Url(verifierBytes);
    const codeChallenge = await sha256Base64Url(codeVerifier);

    const state = await saveChallenge(
      runtime.db,
      "syndication_oauth",
      JSON.stringify({
        provider: "buffer",
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        codeVerifier,
        redirectUri,
        returnTo,
      } satisfies PendingSyndicationOAuth),
      10
    );

    const authParams = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: BUFFER_OAUTH_SCOPES,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return c.json({
      ok: true,
      authorizeUrl: `${BUFFER_AUTH_URL}?${authParams.toString()}`,
    });
  }

  // Flickr 3-legged OAuth 1.0a (user supplies Consumer Key + Secret once; Sumi obtains Access Token automatically).
  const consumerKey = (body.consumerKey ?? "").trim();
  const consumerSecret = (body.consumerSecret ?? "").trim();
  if (!consumerKey || !consumerSecret) {
    return c.json({ error: "invalid_request", message: "Enter your Flickr Consumer Key and Consumer Secret." }, 400);
  }

  const stateId = crypto.randomUUID();
  const callbackUrl = `${siteBase}/admin/social/oauth/flickr/callback?state=${encodeURIComponent(stateId)}`;
  const reqTokenUrl = "https://www.flickr.com/services/oauth/request_token";
  const oauthParams: Record<string, string> = {
    oauth_callback: callbackUrl,
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: "1.0",
  };
  const signature = await signFlickrOAuth1("POST", reqTokenUrl, oauthParams, consumerSecret, "");
  const authHeader =
    "OAuth " +
    Object.entries({ ...oauthParams, oauth_signature: signature })
      .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
      .join(", ");

  const res = await runtime.fetch(reqTokenUrl, {
    method: "POST",
    headers: { authorization: authHeader },
  });
  const text = await res.text();
  const parsed = new URLSearchParams(text);
  const requestToken = parsed.get("oauth_token");
  const requestTokenSecret = parsed.get("oauth_token_secret");
  if (!res.ok || !requestToken || !requestTokenSecret) {
    return c.json(
      { error: "flickr_oauth_failed", message: `Flickr rejected the request token (${res.status}): ${text.slice(0, 140)}` },
      400
    );
  }

  const storedChallengeId = await saveChallenge(
    runtime.db,
    `flickr_oauth:${stateId}`,
    JSON.stringify({
      provider: "flickr",
      redirectUri: callbackUrl,
      consumerKey,
      consumerSecret,
      requestToken,
      requestTokenSecret,
      returnTo,
    } satisfies PendingSyndicationOAuth),
    10
  );
  // Store challengeId lookup via a second deterministic state key if needed: reuse challengeId directly!
  void storedChallengeId;
  // Save a second entry keyed by requestToken so callback can look up cleanly using state + oauth_token.
  await runtime.db.execute(
    "UPDATE auth_challenges SET id = ? WHERE id = ?",
    [stateId, storedChallengeId]
  );

  return c.json({
    ok: true,
    authorizeUrl: `https://www.flickr.com/services/oauth/authorize?oauth_token=${encodeURIComponent(requestToken)}&perms=write`,
  });
}

/** Adds `connected=<provider>` to the page the owner started from, which may already have a query. */
function withConnectedParam(returnTo: string, provider: string): string {
  if (returnTo === inksteadSyndicationCallback) return `${inksteadSyndicationCallback}?connected=${provider}`;
  const url = new URL(returnTo, "https://sumi.invalid");
  url.searchParams.set("connected", provider);
  return `${url.pathname}${url.search}${url.hash}`;
}

export async function handleSyndicationOAuthCallback(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAdminAuth(c);
  if (!auth) {
    const url = new URL(c.req.url);
    return c.redirect(`/admin/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
  }

  const rawProvider = (c.req.param("provider") ?? "").toLowerCase();
  const state = c.req.query("state") ?? "";
  const errorParam = c.req.query("error");
  if (errorParam) {
    return c.redirect(`/admin/social?oauthError=${encodeURIComponent(errorParam)}`);
  }

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);

  if (rawProvider === "mastodon" || rawProvider === "pixelfed") {
    const code = c.req.query("code") ?? "";
    const rawPending = await consumeChallenge(runtime.db, state, "syndication_oauth");
    if (!code || !rawPending) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent("Authorization expired or invalid. Please try again.")}`);
    }
    const pending = JSON.parse(rawPending) as PendingSyndicationOAuth;
    if (pending.provider !== rawProvider || !pending.instanceUrl || !pending.clientId || !pending.clientSecret) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent("OAuth state mismatch.")}`);
    }

    const tokenRes = await safePublicFetch(runtime, `${pending.instanceUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id: pending.clientId,
        client_secret: pending.clientSecret,
        redirect_uri: pending.redirectUri,
      }),
    });
    if (!tokenRes.ok) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent(`Token exchange failed (HTTP ${tokenRes.status}).`)}`);
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent("Instance did not return an access token.")}`);
    }

    const credentials = {
      instanceUrl: pending.instanceUrl,
      accessToken: tokenJson.access_token,
    };
    let accountLabel: string | null = new URL(pending.instanceUrl).host;
    try {
      const verified = await verifyProviderCredentials(runtime, rawProvider, credentials);
      accountLabel = verified.accountLabel;
    } catch {
      // Keep host fallback if verify_credentials is unavailable on a custom server.
    }

    await upsertProviderCredential(runtime.db, {
      provider: rawProvider,
      credentials,
      accountLabel,
    });

    const blockedByFed = rawProvider === "mastodon" && (await fediverseCarriesMastodon(runtime.db, site.features.activitypub));
    if (!blockedByFed) {
      const targets = Array.from(new Set([...site.syndicationConfig.targets, rawProvider]));
      await updateSiteSettings(
        runtime.db,
        {
          features: { ...site.features, syndication: true },
          syndicationConfig: { ...site.syndicationConfig, targets },
        },
        runtime.config.siteUrl ?? origin
      );
    }

    return c.redirect(withConnectedParam(pending.returnTo, rawProvider));
  }

  if (rawProvider === "buffer") {
    const code = c.req.query("code") ?? "";
    const rawPending = await consumeChallenge(runtime.db, state, "syndication_oauth");
    if (!code || !rawPending) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent("Buffer authorization expired or invalid. Please try again.")}`);
    }
    const pending = JSON.parse(rawPending) as PendingSyndicationOAuth;
    if (pending.provider !== "buffer" || !pending.clientId || !pending.codeVerifier) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent("Buffer OAuth state mismatch.")}`);
    }

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: pending.clientId,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.codeVerifier,
    });
    if (pending.clientSecret) {
      form.set("client_secret", pending.clientSecret);
    }

    const tokenRes = await runtime.fetch(BUFFER_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    });
    if (!tokenRes.ok) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent(`Buffer token exchange failed (HTTP ${tokenRes.status}).`)}`);
    }
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (tokenJson.error || !tokenJson.access_token) {
      return c.redirect(
        `/admin/social?oauthError=${encodeURIComponent(tokenJson.error_description || tokenJson.error || "Buffer did not return an access token.")}`
      );
    }

    if (!tokenJson.refresh_token?.trim()) {
      return c.redirect("/admin/social?oauthError=" + encodeURIComponent("Enable offline access for this Buffer app and sign in again."));
    }
    const nowMs = Date.now();
    const expiresInSec = typeof tokenJson.expires_in === "number" && tokenJson.expires_in > 0 ? tokenJson.expires_in : 3600;
    const credentials: Record<string, string> = {
      authType: "oauth",
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token.trim(),
      expiresAt: new Date(nowMs + expiresInSec * 1000).toISOString(),
      clientId: pending.clientId,
      ...(pending.clientSecret ? { clientSecret: pending.clientSecret } : {}),
      lastRefreshedAt: new Date(nowMs).toISOString(),
    };

    let accountLabel: string | null = "Connected";
    try {
      const verified = await verifyProviderCredentials(runtime, "buffer", credentials);
      accountLabel = verified.accountLabel;
    } catch {
      return c.redirect("/admin/social?oauthError=" + encodeURIComponent("Could not verify Buffer channels. Please try again."));
    }

    await upsertProviderCredential(runtime.db, {
      provider: "buffer",
      credentials,
      accountLabel,
    });

    return c.redirect(withConnectedParam(pending.returnTo, "buffer"));
  }

  if (rawProvider === "flickr") {
    const oauthToken = c.req.query("oauth_token") ?? "";
    const oauthVerifier = c.req.query("oauth_verifier") ?? "";
    const rawPending = await consumeChallenge(runtime.db, state, `flickr_oauth:${state}`);
    if (!oauthToken || !oauthVerifier || !rawPending) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent("Flickr authorization expired. Please try again.")}`);
    }
    const pending = JSON.parse(rawPending) as PendingSyndicationOAuth;
    if (
      !pending.consumerKey ||
      !pending.consumerSecret ||
      !pending.requestTokenSecret ||
      !pending.requestToken ||
      pending.requestToken !== oauthToken
    ) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent("Invalid Flickr OAuth state.")}`);
    }

    const accessUrl = "https://www.flickr.com/services/oauth/access_token";
    const oauthParams: Record<string, string> = {
      oauth_consumer_key: pending.consumerKey,
      oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
      oauth_signature_method: "HMAC-SHA1",
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_token: oauthToken,
      oauth_verifier: oauthVerifier,
      oauth_version: "1.0",
    };
    const sig = await signFlickrOAuth1("POST", accessUrl, oauthParams, pending.consumerSecret, pending.requestTokenSecret);
    const authHeader =
      "OAuth " +
      Object.entries({ ...oauthParams, oauth_signature: sig })
        .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
        .join(", ");

    const res = await runtime.fetch(accessUrl, {
      method: "POST",
      headers: { authorization: authHeader },
    });
    const text = await res.text();
    const parsed = new URLSearchParams(text);
    const accessToken = parsed.get("oauth_token");
    const tokenSecret = parsed.get("oauth_token_secret");
    const userNsid = parsed.get("user_nsid") || "";
    const username = parsed.get("username") || parsed.get("fullname") || "Flickr";
    if (!res.ok || !accessToken || !tokenSecret) {
      return c.redirect(`/admin/social?oauthError=${encodeURIComponent("Could not complete Flickr token exchange.")}`);
    }

    await upsertProviderCredential(runtime.db, {
      provider: "flickr",
      credentials: {
        consumerKey: pending.consumerKey,
        consumerSecret: pending.consumerSecret,
        accessToken,
        tokenSecret,
        ...(userNsid ? { userNsid } : {}),
      },
      accountLabel: username,
    });

    const targets = Array.from(new Set([...site.syndicationConfig.targets, "flickr"]));
    await updateSiteSettings(
      runtime.db,
      {
        features: { ...site.features, syndication: true },
        syndicationConfig: { ...site.syndicationConfig, targets },
      },
      runtime.config.siteUrl ?? origin
    );

    return c.redirect(withConnectedParam(pending.returnTo, "flickr"));
  }

  return c.redirect("/admin/social");
}
