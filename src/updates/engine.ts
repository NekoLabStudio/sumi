import { SUMI_VERSION } from "../env.js";
import type { Database, SumiRuntime } from "../ports/index.js";
import { getSiteSettings } from "../db/site.js";
import {
  canonicalReleaseAssetUrl,
  isPinnedReleaseAssetUrl,
  normalizeReleaseVersion,
  SUMI_RELEASE_PUBLIC_KEY_SPKI_B64,
  verifyEd25519Signature,
} from "./signing.js";

export const SUMI_LATEST_MANIFEST_URL = "https://oss.nekolab.studio/sumi/latest.json";
export const SUMI_GITHUB_RELEASES_URL = "https://api.github.com/repos/NekoLabStudio/sumi/releases?per_page=10";
export const CLOUDFLARE_COMPATIBILITY_DATE = "2026-11-01";
export const CLOUDFLARE_KEEP_BINDINGS = [
  "durable_object_namespace",
  "r2_bucket",
  "images",
  "plain_text",
  "secret_text",
  "kv_namespace",
  "d1",
  "service",
] as const;

const KV_UPDATE_CACHE_KEY = "sumi:update_check";
const KV_SELF_UPDATE_CONFIG_KEY = "sumi:self_update_config";
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemVer(raw: string): ParsedSemVer | null {
  const cleaned = raw.trim().replace(/^[vV]/, "").split("+")[0] ?? "";
  const [core, pre] = cleaned.split("-", 2);
  if (!core) return null;
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  const patch = Number(parts[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch) || major < 0 || minor < 0 || patch < 0) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    prerelease: pre ? pre.split(".").filter(Boolean) : [],
  };
}

export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const x = a.prerelease[i]!;
    const y = b.prerelease[i]!;
    if (x === y) continue;
    const xNum = /^\d+$/.test(x) ? Number(x) : null;
    const yNum = /^\d+$/.test(y) ? Number(y) : null;
    if (xNum !== null && yNum !== null) return xNum - yNum;
    if (xNum !== null) return -1;
    if (yNum !== null) return 1;
    return x < y ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

export function isCompatibleRelease(candidate: ParsedSemVer, current: ParsedSemVer): boolean {
  if (candidate.major !== current.major) return false;
  if (candidate.prerelease.length > 0 && current.prerelease.length === 0) return false;
  return true;
}

export function isNewerCompatibleVersion(candidateRaw: string, currentRaw = SUMI_VERSION): boolean {
  const candidate = parseSemVer(candidateRaw);
  const current = parseSemVer(currentRaw);
  if (!candidate || !current) return false;
  return isCompatibleRelease(candidate, current) && compareSemVer(candidate, current) > 0;
}

export interface LatestReleaseInfo {
  version: string;
  tag: string;
  prerelease: boolean;
  workerUrl: string;
  checksumsUrl: string;
  signatureUrl: string;
  sha256: string | null;
  checkedAt: string;
}

export interface StoredSelfUpdateConfig {
  enabled: boolean;
  accountId: string;
  workerName: string;
  apiToken: string;
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  lastUpdatedVersion: string | null;
  lastError: string | null;
}

export interface SelfUpdateSummary {
  supported: boolean;
  enabled: boolean;
  configured: boolean;
  accountId: string | null;
  workerName: string | null;
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  lastUpdatedVersion: string | null;
  lastError: string | null;
}

export interface UpdateStatusSummary {
  currentVersion: string;
  runtime: SumiRuntime["runtime"];
  latest: LatestReleaseInfo | null;
  updateAvailable: boolean;
  selfUpdate: SelfUpdateSummary;
}

async function readKvJson<T>(db: Database, key: string): Promise<T | null> {
  const row = await db.first<{ value: string }>("SELECT value FROM kv_store WHERE key = ?", [key]);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

async function writeKvJson(db: Database, key: string, value: unknown): Promise<void> {
  await db.execute(
    "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, NULL)",
    [key, JSON.stringify(value)]
  );
}

export async function getSelfUpdateConfig(runtime: SumiRuntime): Promise<StoredSelfUpdateConfig> {
  const stored = (await readKvJson<Partial<StoredSelfUpdateConfig>>(runtime.db, KV_SELF_UPDATE_CONFIG_KEY)) ?? {};
  const secrets = runtime.config.secrets;
  return {
    enabled: Boolean(stored.enabled),
    accountId: (stored.accountId || secrets.CF_ACCOUNT_ID || "").trim(),
    workerName: (stored.workerName || secrets.CF_WORKER_NAME || "").trim(),
    apiToken: (stored.apiToken || secrets.CF_UPDATE_TOKEN || "").trim(),
    lastCheckedAt: typeof stored.lastCheckedAt === "string" ? stored.lastCheckedAt : null,
    lastUpdatedAt: typeof stored.lastUpdatedAt === "string" ? stored.lastUpdatedAt : null,
    lastUpdatedVersion: typeof stored.lastUpdatedVersion === "string" ? stored.lastUpdatedVersion : null,
    lastError: typeof stored.lastError === "string" ? stored.lastError : null,
  };
}

export interface SelfUpdateConfigPatch {
  enabled?: boolean;
  accountId?: string;
  workerName?: string;
  apiToken?: string;
  clearToken?: boolean;
}

export async function saveSelfUpdateConfig(
  runtime: SumiRuntime,
  patch: SelfUpdateConfigPatch
): Promise<StoredSelfUpdateConfig> {
  const current = await getSelfUpdateConfig(runtime);
  const next: StoredSelfUpdateConfig = {
    ...current,
    ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
    ...(typeof patch.accountId === "string" ? { accountId: patch.accountId.trim() } : {}),
    ...(typeof patch.workerName === "string" ? { workerName: patch.workerName.trim() } : {}),
    ...(patch.clearToken
      ? { apiToken: "" }
      : typeof patch.apiToken === "string" && patch.apiToken.trim()
        ? { apiToken: patch.apiToken.trim() }
        : {}),
    lastError: null,
  };
  await writeKvJson(runtime.db, KV_SELF_UPDATE_CONFIG_KEY, next);
  return next;
}

export function summarizeSelfUpdateConfig(
  runtime: SumiRuntime,
  cfg: StoredSelfUpdateConfig
): SelfUpdateSummary {
  const configured = Boolean(cfg.accountId && cfg.workerName && cfg.apiToken);
  return {
    supported: runtime.runtime === "cloudflare",
    enabled: cfg.enabled && configured,
    configured,
    accountId: cfg.accountId || null,
    workerName: cfg.workerName || null,
    lastCheckedAt: cfg.lastCheckedAt,
    lastUpdatedAt: cfg.lastUpdatedAt,
    lastUpdatedVersion: cfg.lastUpdatedVersion,
    lastError: cfg.lastError,
  };
}

export function parseExpectedSha256(filename: string, checksumsText: string): string | null {
  for (const rawLine of checksumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const hash = parts[0]!;
    const file = parts[1]!.replace(/^[*./]+/, "");
    if (file === filename || file.endsWith(`/${filename}`)) {
      return hash.toLowerCase();
    }
  }
  return null;
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = bytes.slice();
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function fetchLatestCompatibleReleaseFromNetwork(
  fetchImpl: typeof fetch,
  currentVersion = SUMI_VERSION,
  options: { manifestUrl?: string; githubReleasesUrl?: string; nowIso?: string } = {}
): Promise<LatestReleaseInfo | null> {
  const current = parseSemVer(currentVersion);
  if (!current) return null;

  const nowIso = options.nowIso ?? new Date().toISOString();
  const manifestUrl = options.manifestUrl ?? SUMI_LATEST_MANIFEST_URL;
  const githubUrl = options.githubReleasesUrl ?? SUMI_GITHUB_RELEASES_URL;

  // 1. Static manifest on oss.nekolab.studio (fast, zero GitHub API rate limits)
  // Always pin download URLs strictly to NekoLabStudio/sumi GitHub Releases and verify Ed25519 signature.
  try {
    const res = await fetchImpl(manifestUrl, {
      headers: { accept: "application/json", "user-agent": `Sumi/${currentVersion}` },
    });
    if (res.ok) {
      const data = (await res.json()) as {
        version?: string;
        prerelease?: boolean;
        byMajor?: Record<string, string>;
      };
      const version = data.byMajor?.[current.major] ?? data.version;
      if (version) {
        const cleanVersion = normalizeReleaseVersion(version);
        const parsed = cleanVersion ? parseSemVer(cleanVersion) : null;
        if (cleanVersion && parsed && isCompatibleRelease(parsed, current)) {
          return {
            version: cleanVersion,
            tag: `v${cleanVersion}`,
            prerelease: data.prerelease ?? parsed.prerelease.length > 0,
            workerUrl: canonicalReleaseAssetUrl(cleanVersion, "sumi-worker.js"),
            checksumsUrl: canonicalReleaseAssetUrl(cleanVersion, "SHA256SUMS.txt"),
            signatureUrl: canonicalReleaseAssetUrl(cleanVersion, "SHA256SUMS.txt.sig"),
            sha256: null,
            checkedAt: nowIso,
          };
        }
      }
    }
  } catch {
    // Fall through to GitHub Releases API
  }

  // 2. Fallback: GitHub Releases API
  try {
    const res = await fetchImpl(githubUrl, {
      headers: { accept: "application/vnd.github+json", "user-agent": `Sumi/${currentVersion}` },
    });
    if (!res.ok) return null;
    const releases = (await res.json()) as Array<{
      tag_name?: string;
      draft?: boolean;
      prerelease?: boolean;
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    }>;

    let best: { semver: ParsedSemVer; info: LatestReleaseInfo } | null = null;
    for (const rel of releases) {
      if (rel.draft || !rel.tag_name) continue;
      const cleanVersion = normalizeReleaseVersion(rel.tag_name);
      if (!cleanVersion) continue;
      const parsed = parseSemVer(cleanVersion);
      if (!parsed || !isCompatibleRelease(parsed, current)) continue;
      const workerAsset = (rel.assets ?? []).find((a) => a.name === "sumi-worker.js");
      if (!workerAsset?.browser_download_url) continue;
      const info: LatestReleaseInfo = {
        version: cleanVersion,
        tag: `v${cleanVersion}`,
        prerelease: Boolean(rel.prerelease || parsed.prerelease.length > 0),
        workerUrl: canonicalReleaseAssetUrl(cleanVersion, "sumi-worker.js"),
        checksumsUrl: canonicalReleaseAssetUrl(cleanVersion, "SHA256SUMS.txt"),
        signatureUrl: canonicalReleaseAssetUrl(cleanVersion, "SHA256SUMS.txt.sig"),
        sha256: null,
        checkedAt: nowIso,
      };
      if (!best || compareSemVer(parsed, best.semver) > 0) {
        best = { semver: parsed, info };
      }
    }
    return best?.info ?? null;
  } catch {
    return null;
  }
}

export async function getCachedOrFreshLatestRelease(
  runtime: SumiRuntime,
  options: { force?: boolean; nowIso?: string } = {}
): Promise<LatestReleaseInfo | null> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const cached = await readKvJson<LatestReleaseInfo>(runtime.db, KV_UPDATE_CACHE_KEY);

  if (!options.force && cached?.checkedAt) {
    const cachedMs = Date.parse(cached.checkedAt);
    if (Number.isFinite(cachedMs) && Number.isFinite(nowMs) && nowMs - cachedMs < UPDATE_CHECK_INTERVAL_MS) {
      return cached;
    }
  }

  const fresh = await fetchLatestCompatibleReleaseFromNetwork(runtime.fetch, SUMI_VERSION, { nowIso });
  if (fresh) {
    await writeKvJson(runtime.db, KV_UPDATE_CACHE_KEY, fresh);
  }
  const cfg = await getSelfUpdateConfig(runtime);
  await writeKvJson(runtime.db, KV_SELF_UPDATE_CONFIG_KEY, {
    ...cfg,
    lastCheckedAt: nowIso,
  });
  return fresh ?? cached;
}

export async function getUpdateStatus(
  runtime: SumiRuntime,
  options: { forceCheck?: boolean; readCacheOnly?: boolean; nowIso?: string } = {}
): Promise<UpdateStatusSummary> {
  const [cfg, latest] = await Promise.all([
    getSelfUpdateConfig(runtime),
    options.readCacheOnly
      ? readKvJson<LatestReleaseInfo>(runtime.db, KV_UPDATE_CACHE_KEY)
      : getCachedOrFreshLatestRelease(runtime, { force: options.forceCheck, nowIso: options.nowIso }),
  ]);

  const updateAvailable = Boolean(latest && isNewerCompatibleVersion(latest.version, SUMI_VERSION));
  return {
    currentVersion: SUMI_VERSION,
    runtime: runtime.runtime,
    latest,
    updateAvailable,
    selfUpdate: summarizeSelfUpdateConfig(runtime, cfg),
  };
}

export async function downloadAndVerifyWorkerBundle(
  fetchImpl: typeof fetch,
  release: Pick<LatestReleaseInfo, "workerUrl" | "checksumsUrl"> & { signatureUrl?: string | null },
  options: { publicKeySpkiB64?: string } = {}
): Promise<Uint8Array> {
  const checksumsUrl = release.checksumsUrl;
  const signatureUrl = release.signatureUrl || (checksumsUrl ? `${checksumsUrl}.sig` : "");
  if (
    !isPinnedReleaseAssetUrl(release.workerUrl) ||
    !checksumsUrl ||
    !isPinnedReleaseAssetUrl(checksumsUrl) ||
    !signatureUrl ||
    !isPinnedReleaseAssetUrl(signatureUrl)
  ) {
    throw new Error("Refusing to download Sumi Worker update from an unpinned or invalid release URL.");
  }

  const [workerRes, sumRes, sigRes] = await Promise.all([
    fetchImpl(release.workerUrl, { headers: { "user-agent": `Sumi/${SUMI_VERSION}` } }),
    fetchImpl(checksumsUrl, { headers: { "user-agent": `Sumi/${SUMI_VERSION}` } }),
    fetchImpl(signatureUrl, { headers: { "user-agent": `Sumi/${SUMI_VERSION}` } }),
  ]);

  if (!workerRes.ok) {
    throw new Error(`Could not download Sumi Worker bundle (HTTP ${workerRes.status}).`);
  }
  if (!sumRes.ok) {
    throw new Error(`Could not download SHA256SUMS.txt (HTTP ${sumRes.status}).`);
  }
  if (!sigRes.ok) {
    throw new Error(`Could not download release signature SHA256SUMS.txt.sig (HTTP ${sigRes.status}).`);
  }

  const [bytes, sumText, sigText] = await Promise.all([
    workerRes.arrayBuffer().then((b) => new Uint8Array(b)),
    sumRes.text(),
    sigRes.text(),
  ]);

  if (bytes.byteLength === 0) {
    throw new Error("Downloaded Sumi Worker bundle is empty.");
  }

  const pubKey = options.publicKeySpkiB64 ?? SUMI_RELEASE_PUBLIC_KEY_SPKI_B64;
  const sigValid = await verifyEd25519Signature(sumText, sigText, pubKey);
  if (!sigValid) {
    throw new Error("Ed25519 signature verification failed for SHA256SUMS.txt.");
  }

  const filename = new URL(release.workerUrl).pathname.split("/").pop() || "sumi-worker.js";
  const expectedHash = parseExpectedSha256(filename, sumText);
  if (!expectedHash || !/^[0-9a-f]{64}$/.test(expectedHash)) {
    throw new Error(`No valid SHA-256 checksum found for ${filename} in SHA256SUMS.txt.`);
  }

  const actualHash = await sha256HexBytes(bytes);
  if (actualHash !== expectedHash) {
    throw new Error(
      `SHA-256 verification failed for Sumi Worker bundle (expected ${expectedHash.slice(0, 12)}..., got ${actualHash.slice(0, 12)}...).`
    );
  }

  return bytes;
}

export async function uploadCloudflareWorkerPreservingBindings(
  fetchImpl: typeof fetch,
  params: {
    accountId: string;
    workerName: string;
    apiToken: string;
    scriptBytes: Uint8Array;
  }
): Promise<void> {
  const metadata = {
    main_module: "index.js",
    compatibility_date: CLOUDFLARE_COMPATIBILITY_DATE,
    compatibility_flags: ["nodejs_compat"],
    bindings: [],
    keep_bindings: [...CLOUDFLARE_KEEP_BINDINGS],
  };

  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "metadata.json"
  );
  form.append(
    "index.js",
    new Blob([params.scriptBytes.slice().buffer as ArrayBuffer], { type: "application/javascript+module" }),
    "index.js"
  );

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(params.accountId)}/workers/scripts/${encodeURIComponent(params.workerName)}`;
  const res = await fetchImpl(url, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${params.apiToken}`,
    },
    body: form,
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`Cloudflare Worker update failed (HTTP ${res.status}): ${detail}`);
  }
  const body = (await res.json().catch(() => ({}))) as { success?: boolean; errors?: Array<{ message?: string }> };
  if (body.success === false) {
    const msg = (body.errors ?? []).map((e) => e.message).filter(Boolean).join("; ") || "Unknown Cloudflare error.";
    throw new Error(`Cloudflare Worker update failed: ${msg}`);
  }
}

export interface SelfUpdateApplyResult {
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  migrationsWarmed: boolean;
}

export async function applyCloudflareSelfUpdate(
  runtime: SumiRuntime,
  options: { force?: boolean; nowIso?: string } = {}
): Promise<SelfUpdateApplyResult> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const cfg = await getSelfUpdateConfig(runtime);
  if (!cfg.accountId || !cfg.workerName || !cfg.apiToken) {
    throw new Error("Cloudflare Account ID, Worker name and API token are required for automatic updates.");
  }

  try {
    const latest = await getCachedOrFreshLatestRelease(runtime, { force: true, nowIso });
    if (!latest) {
      throw new Error("Could not fetch the latest compatible Sumi release.");
    }
    if (!options.force && !isNewerCompatibleVersion(latest.version, SUMI_VERSION)) {
      return {
        updated: false,
        fromVersion: SUMI_VERSION,
        toVersion: SUMI_VERSION,
        migrationsWarmed: false,
      };
    }

    const scriptBytes = await downloadAndVerifyWorkerBundle(runtime.fetch, latest, {
      publicKeySpkiB64: runtime.config.releasePublicKeySpkiB64,
    });
    await uploadCloudflareWorkerPreservingBindings(runtime.fetch, {
      accountId: cfg.accountId,
      workerName: cfg.workerName,
      apiToken: cfg.apiToken,
      scriptBytes,
    });

    await writeKvJson(runtime.db, KV_SELF_UPDATE_CONFIG_KEY, {
      ...cfg,
      lastCheckedAt: nowIso,
      lastUpdatedAt: nowIso,
      lastUpdatedVersion: latest.version,
      lastError: null,
    });

    // Warm the newly-deployed Worker isolate so any pending SQLite migrations apply immediately.
    let migrationsWarmed = false;
    try {
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
      if (site.url && /^https?:\/\//i.test(site.url)) {
        const healthUrl = `${site.url.replace(/\/+$/, "")}/api/v1/health`;
        const warmRes = await runtime.fetch(healthUrl, {
          headers: { "user-agent": `Sumi/${latest.version}` },
        });
        migrationsWarmed = warmRes.ok;
      }
    } catch {
      // Non-fatal: the very next request or cron tick on the new Worker also runs ensureMigrated().
    }

    return {
      updated: true,
      fromVersion: SUMI_VERSION,
      toVersion: latest.version,
      migrationsWarmed,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await writeKvJson(runtime.db, KV_SELF_UPDATE_CONFIG_KEY, {
      ...cfg,
      lastCheckedAt: nowIso,
      lastError: message,
    });
    throw err;
  }
}

export async function runScheduledUpdateCheckIfDue(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<{ checked: boolean; updated: boolean; latestVersion?: string }> {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return { checked: false, updated: false };

  const cfg = await getSelfUpdateConfig(runtime);
  if (cfg.lastCheckedAt) {
    const lastMs = Date.parse(cfg.lastCheckedAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < UPDATE_CHECK_INTERVAL_MS) {
      return { checked: false, updated: false };
    }
  }

  const latest = await getCachedOrFreshLatestRelease(runtime, { force: true, nowIso });
  if (!latest) return { checked: true, updated: false };

  const shouldAutoApply =
    runtime.runtime === "cloudflare" &&
    cfg.enabled &&
    Boolean(cfg.accountId && cfg.workerName && cfg.apiToken) &&
    isNewerCompatibleVersion(latest.version, SUMI_VERSION);

  if (shouldAutoApply) {
    const res = await applyCloudflareSelfUpdate(runtime, { nowIso });
    return { checked: true, updated: res.updated, latestVersion: latest.version };
  }

  return { checked: true, updated: false, latestVersion: latest.version };
}
