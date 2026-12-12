import type { Database } from "../ports/index.js";
import { randomId, randomToken, sha256Hex, timingSafeEqualHash } from "../auth/crypto.js";
import { normalizeRecoveryCode } from "../auth/totp.js";

export interface TokenRecord {
  id: string;
  name: string;
  clientId: string | null;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface TokenRow {
  id: string;
  token_hash: string;
  name: string;
  client_id: string | null;
  scopes: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

function rowToToken(row: TokenRow): TokenRecord {
  return {
    id: row.id,
    name: row.name,
    clientId: row.client_id,
    scopes: row.scopes.split(/\s+/).filter(Boolean),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

export async function createBearerToken(
  db: Database,
  options: { name: string; clientId?: string | null; scopes: string[]; rawToken?: string }
): Promise<{ token: string; record: TokenRecord }> {
  const token = options.rawToken ?? `sumi_${randomToken(32)}`;
  const hash = await sha256Hex(token);
  const id = randomId();
  const now = new Date().toISOString();
  const scopeStr = options.scopes.join(" ");

  await db.execute(
    `INSERT INTO tokens (id, token_hash, name, client_id, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, hash, options.name, options.clientId ?? null, scopeStr, now]
  );

  return {
    token,
    record: {
      id,
      name: options.name,
      clientId: options.clientId ?? null,
      scopes: options.scopes,
      createdAt: now,
      lastUsedAt: null,
      revokedAt: null,
    },
  };
}

export async function verifyBearerToken(db: Database, rawToken: string): Promise<TokenRecord | null> {
  const hash = await sha256Hex(rawToken);
  const row = await db.first<TokenRow>(
    "SELECT * FROM tokens WHERE token_hash = ? AND revoked_at IS NULL",
    [hash]
  );
  if (!row) return null;

  const now = new Date().toISOString();
  await db.execute("UPDATE tokens SET last_used_at = ? WHERE id = ?", [now, row.id]);
  return rowToToken({ ...row, last_used_at: now });
}

export async function listActiveTokens(db: Database): Promise<TokenRecord[]> {
  const rows = await db.query<TokenRow>(
    "SELECT * FROM tokens WHERE revoked_at IS NULL ORDER BY created_at DESC"
  );
  return rows.map(rowToToken);
}

export async function revokeToken(db: Database, id: string): Promise<boolean> {
  const now = new Date().toISOString();
  const res = await db.execute(
    "UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    [now, id]
  );
  return res.changes > 0;
}

export interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  expiresAt: string;
}

export async function createAuthCode(
  db: Database,
  input: { clientId: string; redirectUri: string; codeChallenge: string; scopes: string[] }
): Promise<string> {
  const code = randomToken(32);
  const hash = await sha256Hex(code);
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

  await db.execute(
    `INSERT INTO auth_codes (code_hash, client_id, redirect_uri, code_challenge, scopes, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [hash, input.clientId, input.redirectUri, input.codeChallenge, input.scopes.join(" "), expiresAt]
  );

  return code;
}

export async function consumeAuthCode(db: Database, rawCode: string): Promise<AuthCodeRecord | null> {
  const hash = await sha256Hex(rawCode);
  const now = new Date().toISOString();
  const row = await db.first<{
    client_id: string;
    redirect_uri: string;
    code_challenge: string;
    scopes: string;
    expires_at: string;
  }>(
    "SELECT * FROM auth_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?",
    [hash, now]
  );
  if (!row) return null;

  // Only the request that flips used_at wins, so a code can never be redeemed twice concurrently
  const claimed = await db.execute("UPDATE auth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", [
    now,
    hash,
  ]);
  if (claimed.changes !== 1) return null;
  return {
    clientId: row.client_id,
    redirectUri: row.redirect_uri,
    codeChallenge: row.code_challenge,
    scopes: row.scopes.split(/\s+/).filter(Boolean),
    expiresAt: row.expires_at,
  };
}

export async function createSession(db: Database, ttlDays = 14): Promise<string> {
  const token = randomToken(32);
  const hash = await sha256Hex(token);
  const id = randomId();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000).toISOString();

  await db.execute(
    "INSERT INTO sessions (id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)",
    [id, hash, expiresAt, now.toISOString()]
  );

  return token;
}

export async function verifySession(db: Database, rawToken: string): Promise<boolean> {
  const hash = await sha256Hex(rawToken);
  const now = new Date().toISOString();
  const row = await db.first<{ id: string }>(
    "SELECT id FROM sessions WHERE token_hash = ? AND expires_at > ?",
    [hash, now]
  );
  return row !== null;
}

export async function deleteSession(db: Database, rawToken: string): Promise<void> {
  const hash = await sha256Hex(rawToken);
  await db.execute("DELETE FROM sessions WHERE token_hash = ?", [hash]);
}

export interface PasskeyRecord {
  id: string;
  publicKey: string;
  counter: number;
  transports: string[];
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export async function listPasskeys(db: Database): Promise<PasskeyRecord[]> {
  const rows = await db.query<{
    id: string;
    public_key: string;
    counter: number;
    transports_json: string;
    name: string;
    created_at: string;
    last_used_at: string | null;
  }>("SELECT * FROM passkeys ORDER BY created_at DESC");
  return rows.map((r) => ({
    id: r.id,
    publicKey: r.public_key,
    counter: r.counter,
    transports: JSON.parse(r.transports_json || "[]") as string[],
    name: r.name,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }));
}

export async function savePasskey(
  db: Database,
  passkey: { id: string; publicKey: string; counter: number; transports: string[]; name: string }
): Promise<void> {
  const now = new Date().toISOString();
  await db.execute(
    `INSERT OR REPLACE INTO passkeys (id, public_key, counter, transports_json, name, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [passkey.id, passkey.publicKey, passkey.counter, JSON.stringify(passkey.transports), passkey.name, now]
  );
}

export async function updatePasskeyCounter(db: Database, id: string, counter: number): Promise<void> {
  await db.execute(
    "UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?",
    [counter, new Date().toISOString(), id]
  );
}

export async function deletePasskey(db: Database, id: string): Promise<boolean> {
  const res = await db.execute("DELETE FROM passkeys WHERE id = ?", [id]);
  return res.changes > 0;
}

export async function saveChallenge(db: Database, kind: string, challenge: string, ttlMinutes = 5): Promise<string> {
  const id = randomId();
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
  await db.execute(
    "INSERT INTO auth_challenges (id, challenge, kind, expires_at) VALUES (?, ?, ?, ?)",
    [id, challenge, kind, expiresAt]
  );
  return id;
}

export async function peekChallenge(db: Database, id: string, kind: string): Promise<string | null> {
  const now = new Date().toISOString();
  const row = await db.first<{ challenge: string }>(
    "SELECT challenge FROM auth_challenges WHERE id = ? AND kind = ? AND expires_at > ?",
    [id, kind, now]
  );
  return row?.challenge ?? null;
}

export async function deleteChallenge(db: Database, id: string): Promise<void> {
  await db.execute("DELETE FROM auth_challenges WHERE id = ?", [id]);
}

export async function consumeChallenge(db: Database, id: string, kind: string): Promise<string | null> {
  const challenge = await peekChallenge(db, id, kind);
  if (!challenge) return null;
  await deleteChallenge(db, id);
  return challenge;
}


export interface OwnerAuthRecord {
  username: string | null;
  passwordHash: string | null;
  totpSecret: string | null;
  totpEnabled: boolean;
  totpLastStep: number | null;
  updatedAt: string | null;
}

export async function getOwnerAuth(db: Database): Promise<OwnerAuthRecord> {
  const row = await db.first<{
    username: string | null;
    password_hash: string | null;
    totp_secret: string | null;
    totp_enabled: number;
    totp_last_step: number | null;
    updated_at: string;
  }>("SELECT * FROM owner_auth WHERE id = 1");

  if (!row) {
    return {
      username: null,
      passwordHash: null,
      totpSecret: null,
      totpEnabled: false,
      totpLastStep: null,
      updatedAt: null,
    };
  }

  return {
    username: row.username,
    passwordHash: row.password_hash,
    totpSecret: row.totp_secret,
    totpEnabled: row.totp_enabled === 1 && Boolean(row.totp_secret),
    totpLastStep: row.totp_last_step,
    updatedAt: row.updated_at,
  };
}

export async function setOwnerPassword(
  db: Database,
  input: { username: string; passwordHash: string }
): Promise<void> {
  const now = new Date().toISOString();
  const existing = await getOwnerAuth(db);
  await db.execute(
    `INSERT INTO owner_auth (id, username, password_hash, totp_secret, totp_enabled, totp_last_step, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       username = excluded.username,
       password_hash = excluded.password_hash,
       updated_at = excluded.updated_at`,
    [
      input.username.trim(),
      input.passwordHash,
      existing.totpSecret,
      existing.totpEnabled ? 1 : 0,
      existing.totpLastStep,
      now,
    ]
  );
}

export async function removeOwnerPassword(db: Database): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    {
      sql: `UPDATE owner_auth
            SET password_hash = NULL, totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL, updated_at = ?
            WHERE id = 1`,
      params: [now],
    },
    { sql: "DELETE FROM recovery_codes" },
  ]);
}

export async function enableOwnerTotp(db: Database, secret: string): Promise<void> {
  const now = new Date().toISOString();
  await db.execute(
    `UPDATE owner_auth
     SET totp_secret = ?, totp_enabled = 1, totp_last_step = NULL, updated_at = ?
     WHERE id = 1`,
    [secret, now]
  );
}

export async function disableOwnerTotp(db: Database): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    {
      sql: `UPDATE owner_auth
            SET totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL, updated_at = ?
            WHERE id = 1`,
      params: [now],
    },
    { sql: "DELETE FROM recovery_codes" },
  ]);
}

export async function updateTotpLastStep(db: Database, step: number): Promise<void> {
  await db.execute("UPDATE owner_auth SET totp_last_step = ? WHERE id = 1", [step]);
}

export async function replaceRecoveryCodes(db: Database, plainCodes: string[]): Promise<void> {
  const now = new Date().toISOString();
  const statements: { sql: string; params?: unknown[] }[] = [{ sql: "DELETE FROM recovery_codes" }];
  for (const code of plainCodes) {
    const normalized = normalizeRecoveryCode(code);
    const hash = await sha256Hex(normalized);
    statements.push({
      sql: "INSERT INTO recovery_codes (id, code_hash, created_at) VALUES (?, ?, ?)",
      params: [randomId(), hash, now],
    });
  }
  await db.batch(statements);
}

export async function countRemainingRecoveryCodes(db: Database): Promise<number> {
  const row = await db.first<{ count: number }>(
    "SELECT COUNT(*) AS count FROM recovery_codes WHERE used_at IS NULL"
  );
  return row?.count ?? 0;
}

export async function consumeRecoveryCode(db: Database, rawCode: string): Promise<boolean> {
  const normalized = normalizeRecoveryCode(rawCode);
  if (normalized.length < 6) return false;
  const hash = await sha256Hex(normalized);
  const now = new Date().toISOString();
  const res = await db.execute(
    "UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL",
    [now, hash]
  );
  return res.changes > 0;
}

export async function hasAnyOwnerLoginMethod(db: Database): Promise<boolean> {
  const [passkeys, owner] = await Promise.all([listPasskeys(db), getOwnerAuth(db)]);
  return passkeys.length > 0 || Boolean(owner.passwordHash);
}

/**
 * The bootstrap key is a one-time setup credential: it works only until the
 * site has its first permanent credential (an API token, password or passkey).
 */
export async function isBootstrapPeriod(db: Database): Promise<boolean> {
  const [token, hasLoginMethod] = await Promise.all([
    db.first<{ id: string }>("SELECT id FROM tokens WHERE revoked_at IS NULL LIMIT 1"),
    hasAnyOwnerLoginMethod(db),
  ]);
  return !token && !hasLoginMethod;
}

export async function createRecoveryToken(
  db: Database,
  options: { source: "cli" | "admin" | "env"; ttlMinutes?: number; rawToken?: string }
): Promise<{ token: string; expiresAt: string }> {
  const token = options.rawToken ?? `sumi_rec_${randomToken(32)}`;
  const hash = await sha256Hex(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (options.ttlMinutes ?? 15) * 60 * 1000).toISOString();
  await db.execute(
    `INSERT OR REPLACE INTO recovery_tokens (token_hash, source, expires_at, used_at, created_at)
     VALUES (?, ?, ?, NULL, ?)`,
    [hash, options.source, expiresAt, now.toISOString()]
  );
  return { token, expiresAt };
}

export async function consumeRecoveryToken(
  db: Database,
  rawToken: string,
  envRecoveryToken?: string
): Promise<boolean> {
  const trimmed = rawToken.trim();
  if (!trimmed) return false;

  const hash = await sha256Hex(trimmed);
  const now = new Date().toISOString();

  // 1. Check DB-issued single-use recovery tokens (e.g. CLI `sumi auth recover`).
  const dbRow = await db.first<{ token_hash: string; expires_at: string; used_at: string | null }>(
    "SELECT token_hash, expires_at, used_at FROM recovery_tokens WHERE token_hash = ?",
    [hash]
  );
  if (dbRow) {
    if (dbRow.used_at !== null || dbRow.expires_at <= now) {
      return false;
    }
    const res = await db.execute(
      "UPDATE recovery_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
      [now, hash]
    );
    return res.changes > 0;
  }

  // 2. Check Cloudflare/env RECOVERY_TOKEN and immediately burn its hash into SQLite
  // so it is strictly single-use even before the Worker secret is deleted.
  if (envRecoveryToken && (await timingSafeEqualHash(trimmed, envRecoveryToken))) {
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await db.execute(
      `INSERT INTO recovery_tokens (token_hash, source, expires_at, used_at, created_at)
       VALUES (?, 'env', ?, ?, ?)`,
      [hash, expiresAt, now, now]
    );
    return true;
  }

  return false;
}

const RATE_LIMIT_MAX_ATTEMPTS = 10;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_LOCKOUT_MS = 15 * 60 * 1000;

export async function deleteAllSessions(db: Database): Promise<void> {
  await db.execute("DELETE FROM sessions");
}

/**
 * Counts one attempt against `key` and reports whether it may proceed. Call it
 * before doing any verification work and clear the key on success: counting up
 * front in a single statement means concurrent requests can't all slip past
 * the limit while a slow password or code check is still running.
 */
export async function claimAuthAttempt(
  db: Database,
  key: string,
  maxAttempts = RATE_LIMIT_MAX_ATTEMPTS,
  nowMs = Date.now()
): Promise<{ allowed: boolean; retryAfterSeconds?: number }> {
  const nowIso = new Date(nowMs).toISOString();
  const windowCutoffIso = new Date(nowMs - RATE_LIMIT_WINDOW_MS).toISOString();
  const lockUntilIso = new Date(nowMs + RATE_LIMIT_LOCKOUT_MS).toISOString();
  const row = await db.first<{ attempts: number; locked_until: string | null }>(
    `INSERT INTO auth_rate_limits (key, attempts, window_started_at, locked_until)
     VALUES (?, 1, ?, CASE WHEN 1 > ? THEN ? ELSE NULL END)
     ON CONFLICT(key) DO UPDATE SET
       attempts = CASE WHEN window_started_at > ? THEN attempts + 1 ELSE 1 END,
       window_started_at = CASE WHEN window_started_at > ? THEN window_started_at ELSE ? END,
       locked_until = CASE
         WHEN locked_until > ? THEN locked_until
         WHEN (CASE WHEN window_started_at > ? THEN attempts + 1 ELSE 1 END) > ? THEN ?
         ELSE NULL
       END
     RETURNING attempts, locked_until`,
    [
      key, nowIso, maxAttempts, lockUntilIso,
      windowCutoffIso,
      windowCutoffIso, nowIso,
      nowIso,
      windowCutoffIso, maxAttempts, lockUntilIso,
    ]
  );

  const lockMs = row?.locked_until ? Date.parse(row.locked_until) : NaN;
  if (Number.isFinite(lockMs) && lockMs > nowMs) {
    return { allowed: false, retryAfterSeconds: Math.ceil((lockMs - nowMs) / 1000) };
  }
  return { allowed: true };
}

export async function clearAuthRateLimit(db: Database, key: string): Promise<void> {
  await db.execute("DELETE FROM auth_rate_limits WHERE key = ?", [key]);
}

export async function pruneExpiredAuthState(db: Database, nowIso = new Date().toISOString()): Promise<void> {
  const nowMs = Date.parse(nowIso) || Date.now();
  await Promise.all([
    db.execute("DELETE FROM sessions WHERE expires_at <= ?", [nowIso]),
    db.execute("DELETE FROM auth_challenges WHERE expires_at <= ?", [nowIso]),
    db.execute("DELETE FROM auth_codes WHERE expires_at <= ?", [nowIso]),
    db.execute("DELETE FROM pds_oauth_par WHERE expires_at <= ?", [nowIso]),
    db.execute("DELETE FROM kv_store WHERE expires_at IS NOT NULL AND expires_at <= ?", [nowMs]),
    // Rate-limit rows only matter while their window or lockout is running
    db.execute(
      "DELETE FROM auth_rate_limits WHERE window_started_at <= ? AND (locked_until IS NULL OR locked_until <= ?)",
      [new Date(nowMs - RATE_LIMIT_WINDOW_MS).toISOString(), nowIso]
    ),
  ]);
}
