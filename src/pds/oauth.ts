import { HTTPException } from "hono/http-exception";
import type { AppContext } from "../core/context.js";
import type { Database, SumiRuntime } from "../ports/index.js";
import { getSiteSettings } from "../db/site.js";
import { randomToken, sha256Base64Url, sha256Hex } from "../auth/crypto.js";
import { resolveAuth } from "../auth/middleware.js";
import { escapeHtml } from "../content/safe-html.js";
import { isSafePublicUrl, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import { ensurePdsAccount, verifyDpopProof, verifyEs256Jwt, type PdsAccount } from "./keys.js";

const DANGEROUS_REDIRECT_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
]);

const PDS_ALLOWED_SCOPES = new Set(["atproto", "transition:generic", "transition:chat.bsky"]);

function filterPdsScopes(raw: string | undefined): string {
  const tokens = (raw ?? "atproto")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => PDS_ALLOWED_SCOPES.has(t));
  if (!tokens.includes("atproto")) {
    tokens.unshift("atproto");
  }
  return Array.from(new Set(tokens)).join(" ");
}

function isLoopbackRedirectUri(parsed: URL): boolean {
  if (parsed.protocol !== "http:") return false;
  return parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
}

function isAllowedRedirectScheme(parsed: URL): boolean {
  if (DANGEROUS_REDIRECT_SCHEMES.has(parsed.protocol.toLowerCase())) return false;
  if (parsed.protocol === "https:") return true;
  if (isLoopbackRedirectUri(parsed)) return true;
  // Native app custom schemes (e.g. app.bsky://callback) must be valid RFC 3986 schemes
  return /^[a-z][a-z0-9+.-]*:$/i.test(parsed.protocol) && parsed.protocol !== "http:";
}

export async function validatePdsClientAndRedirect(
  runtime: Pick<SumiRuntime, "fetch" | "resolveHostIps">,
  clientId: string,
  redirectUri: string
): Promise<{ ok: true; clientName: string } | { ok: false; error: string }> {
  if (!clientId || !redirectUri) {
    return { ok: false, error: "Missing client_id or redirect_uri." };
  }
  let parsedRedirect: URL;
  try {
    parsedRedirect = new URL(redirectUri);
  } catch {
    return { ok: false, error: "Invalid redirect_uri." };
  }
  if (!isAllowedRedirectScheme(parsedRedirect)) {
    return { ok: false, error: "Disallowed redirect_uri scheme." };
  }

  let parsedClient: URL;
  try {
    parsedClient = new URL(clientId);
  } catch {
    return { ok: false, error: "Invalid client_id." };
  }

  // ATProto OAuth 2.1 loopback client exception: http://localhost with loopback redirect_uri
  if (
    parsedClient.protocol === "http:" &&
    parsedClient.hostname === "localhost" &&
    !parsedClient.port &&
    (parsedClient.pathname === "/" || parsedClient.pathname === "")
  ) {
    if (!isLoopbackRedirectUri(parsedRedirect)) {
      return { ok: false, error: "Localhost client_id requires a loopback redirect_uri." };
    }
    const declaredRedirects = parsedClient.searchParams.getAll("redirect_uri");
    if (declaredRedirects.length > 0 && !declaredRedirects.includes(redirectUri)) {
      return { ok: false, error: "redirect_uri does not match localhost client_id parameters." };
    }
    return { ok: true, clientName: "Local ATProto app" };
  }

  // Standard ATProto client metadata document (must be public HTTPS URL with non-root path)
  const safeClient = isSafePublicUrl(clientId, { requireHttps: true });
  if (!safeClient || safeClient.pathname === "/" || safeClient.pathname === "") {
    return { ok: false, error: "client_id must be a public HTTPS metadata document URL." };
  }

  try {
    const res = await safePublicFetch(
      runtime,
      safeClient,
      { headers: { accept: "application/json" } },
      { requireHttps: true, timeoutMs: 8000, maxRedirects: 2 }
    );
    if (!res.ok) {
      return { ok: false, error: "Could not fetch client metadata document." };
    }
    const text = await readResponseTextWithLimit(res, 128 * 1024);
    const meta = JSON.parse(text) as {
      client_id?: string;
      client_name?: string;
      redirect_uris?: unknown;
    };
    if (meta.client_id !== clientId) {
      return { ok: false, error: "client_id metadata mismatch." };
    }
    if (!Array.isArray(meta.redirect_uris) || !meta.redirect_uris.includes(redirectUri)) {
      return { ok: false, error: "redirect_uri is not registered in client metadata." };
    }
    const clientName =
      typeof meta.client_name === "string" && meta.client_name.trim()
        ? meta.client_name.trim().slice(0, 120)
        : safeClient.hostname;
    return { ok: true, clientName };
  } catch {
    return { ok: false, error: "Failed to verify client metadata document." };
  }
}

async function consumeDpopJti(db: Database, jkt: string, jti: string): Promise<boolean> {
  const nowMs = Date.now();
  const key = `pds:dpop_jti:${await sha256Hex(`${jkt}:${jti}`)}`;
  // Evict if an old expired entry exists with the same key
  await db.execute("DELETE FROM kv_store WHERE key = ? AND expires_at IS NOT NULL AND expires_at <= ?", [
    key,
    nowMs,
  ]);
  const res = await db.execute(
    "INSERT OR IGNORE INTO kv_store (key, value, expires_at) VALUES (?, '1', ?)",
    [key, nowMs + 10 * 60 * 1000]
  );
  return res.changes === 1;
}

export async function handlePdsProtectedResourceMetadata(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.atprotoPds) return c.notFound();
  const base = (site.url || origin).replace(/\/+$/, "");

  return c.json({
    resource: base,
    authorization_servers: [`${base}/pds`],
    scopes_supported: ["atproto", "transition:generic"],
    bearer_methods_supported: ["header"],
    resource_documentation: "https://atproto.com",
  });
}

export async function handlePdsOAuthMetadata(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.atprotoPds) return c.notFound();
  const base = (site.url || origin).replace(/\/+$/, "");

  return c.json({
    issuer: `${base}/pds`,
    authorization_endpoint: `${base}/pds/oauth/authorize`,
    token_endpoint: `${base}/pds/oauth/token`,
    pushed_authorization_request_endpoint: `${base}/pds/oauth/par`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    dpop_signing_alg_values_supported: ["ES256"],
    scopes_supported: ["atproto", "transition:generic"],
    authorization_response_iss_parameter_supported: true,
    require_pushed_authorization_requests: true,
    client_id_metadata_document_supported: true,
  });
}

async function parseFormOrJson(c: AppContext): Promise<Record<string, string>> {
  const ct = c.req.header("content-type") ?? "";
  if (ct.includes("application/json")) {
    const raw = (await c.req.json()) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
  }
  const body = await c.req.parseBody();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export async function handlePdsOAuthPar(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.atprotoPds) return c.notFound();

  const params = await parseFormOrJson(c);
  if (!params.client_id || !params.redirect_uri || !params.code_challenge) {
    return c.json({ error: "invalid_request", error_description: "Missing required PAR parameters." }, 400);
  }
  if (params.code_challenge_method && params.code_challenge_method !== "S256") {
    return c.json({ error: "invalid_request", error_description: "Only S256 PKCE is supported." }, 400);
  }

  const clientCheck = await validatePdsClientAndRedirect(runtime, params.client_id, params.redirect_uri);
  if (!clientCheck.ok) {
    return c.json({ error: "invalid_client", error_description: clientCheck.error }, 400);
  }

  // ATProto OAuth requires DPoP from the first request, binding every token to the client's key
  const dpop = await verifyFreshDpopProof(c);
  if ("error" in dpop) return dpop.error;
  const dpopJkt = dpop.jkt;

  const sanitizedParams = {
    ...params,
    scope: filterPdsScopes(params.scope),
  };

  const requestUri = `urn:ietf:params:oauth:request_uri:sumi-${randomToken(18)}`;
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await runtime.db.execute(
    `INSERT INTO pds_oauth_par (request_uri, client_id, params_json, dpop_jkt, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    [requestUri, params.client_id, JSON.stringify(sanitizedParams), dpopJkt, expiresAt]
  );

  return c.json({ request_uri: requestUri, expires_in: 300 }, 201);
}

interface PendingPdsAuthChallenge {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  state: string;
  requestUri: string | null;
  dpopJkt: string | null;
}

export async function handlePdsOAuthAuthorize(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.atprotoPds) return c.notFound();

  const auth = await resolveAuth(c);
  if (!auth) {
    if (c.req.method === "GET") {
      const url = new URL(c.req.url);
      return c.redirect(`/admin/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
    }
    return c.json({ error: "unauthorized" }, 401);
  }
  // Consent MUST be granted interactively by an authenticated owner browser session, never a Bearer token
  if (auth.kind !== "session") {
    return c.json(
      { error: "forbidden", error_description: "Interactive owner session required to authorize ATProto apps." },
      403
    );
  }

  if (c.req.method === "GET") {
    const params = Object.fromEntries(new URL(c.req.url).searchParams.entries());
    let clientId = params.client_id ?? "";
    let redirectUri = params.redirect_uri ?? "";
    let codeChallenge = params.code_challenge ?? "";
    let scope = filterPdsScopes(params.scope);
    let state = params.state ?? "";
    let dpopJkt: string | null = null;
    let requestUri: string | null = null;

    if (!params.request_uri) {
      return c.json(
        { error: "invalid_request", error_description: "Pushed authorization request (request_uri) is required." },
        400
      );
    }
    {
      const row = await runtime.db.first<{
        client_id: string;
        params_json: string;
        dpop_jkt: string | null;
        expires_at: string;
      }>("SELECT * FROM pds_oauth_par WHERE request_uri = ?", [params.request_uri]);
      if (!row || new Date(row.expires_at).getTime() < Date.now()) {
        return c.json({ error: "invalid_request", error_description: "Unknown or expired request_uri." }, 400);
      }
      if (params.client_id && params.client_id !== row.client_id) {
        return c.json({ error: "invalid_request", error_description: "client_id does not match request_uri." }, 400);
      }
      const parParams = JSON.parse(row.params_json) as Record<string, string>;
      clientId = parParams.client_id ?? row.client_id;
      redirectUri = parParams.redirect_uri ?? "";
      codeChallenge = parParams.code_challenge ?? "";
      scope = filterPdsScopes(parParams.scope);
      state = parParams.state ?? "";
      dpopJkt = row.dpop_jkt;
      requestUri = params.request_uri;
    }

    if (!clientId || !redirectUri || !codeChallenge) {
      return c.json({ error: "invalid_request" }, 400);
    }

    const clientCheck = await validatePdsClientAndRedirect(runtime, clientId, redirectUri);
    if (!clientCheck.ok) {
      return c.json({ error: "invalid_client", error_description: clientCheck.error }, 400);
    }

    const csrfToken = randomToken(24);
    const csrfKey = `pds:oauth_csrf:${await sha256Hex(csrfToken)}`;
    const challenge: PendingPdsAuthChallenge = {
      clientId,
      redirectUri,
      codeChallenge,
      scope,
      state,
      requestUri,
      dpopJkt,
    };
    await runtime.db.execute(
      "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)",
      [csrfKey, JSON.stringify(challenge), Date.now() + 10 * 60 * 1000]
    );

    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize ATProto app</title></head>
<body>
  <form method="post" action="/pds/oauth/authorize">
    <h1>Allow ${escapeHtml(clientCheck.clientName)}?</h1>
    <p>App: <code>${escapeHtml(clientId)}</code></p>
    <p>Redirect: <code>${escapeHtml(redirectUri)}</code></p>
    <p>Scopes: <code>${escapeHtml(scope)}</code></p>
    <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
    <button type="submit" name="decision" value="approve">Approve</button>
    <button type="submit" name="decision" value="deny">Deny</button>
  </form>
</body></html>`;
    return c.html(html);
  }

  // POST: verify and atomically consume the bound CSRF challenge
  const params = await parseFormOrJson(c);
  const csrfToken = params.csrf_token ?? "";
  if (!csrfToken) {
    return c.json({ error: "invalid_request", error_description: "Missing CSRF token." }, 403);
  }
  const csrfKey = `pds:oauth_csrf:${await sha256Hex(csrfToken)}`;
  const csrfRow = await runtime.db.first<{ value: string; expires_at: number | null }>(
    "SELECT value, expires_at FROM kv_store WHERE key = ?",
    [csrfKey]
  );
  if (!csrfRow || (csrfRow.expires_at !== null && csrfRow.expires_at <= Date.now())) {
    return c.json({ error: "invalid_request", error_description: "Invalid or expired authorization session." }, 403);
  }
  const delRes = await runtime.db.execute("DELETE FROM kv_store WHERE key = ?", [csrfKey]);
  if (delRes.changes !== 1) {
    return c.json({ error: "invalid_request", error_description: "Authorization session already used." }, 403);
  }

  const challenge = JSON.parse(csrfRow.value) as PendingPdsAuthChallenge;
  if (challenge.requestUri) {
    await runtime.db.execute("DELETE FROM pds_oauth_par WHERE request_uri = ?", [challenge.requestUri]);
  }

  const base = (site.url || origin).replace(/\/+$/, "");
  const target = new URL(challenge.redirectUri);
  target.searchParams.set("iss", `${base}/pds`);
  if (challenge.state) target.searchParams.set("state", challenge.state);

  if (params.decision !== "approve") {
    target.searchParams.set("error", "access_denied");
    return c.redirect(target.toString(), 302);
  }

  const account = await ensurePdsAccount(runtime.db, site, origin);
  const code = randomToken(24);
  const codeHash = await sha256Hex(code);
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

  await runtime.db.execute(
    `INSERT INTO pds_oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, dpop_jkt, did, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      codeHash,
      challenge.clientId,
      challenge.redirectUri,
      challenge.codeChallenge,
      challenge.scope,
      challenge.dpopJkt,
      account.did,
      expiresAt,
    ]
  );

  target.searchParams.set("code", code);
  return c.redirect(target.toString(), 302);
}

async function verifyFreshDpopProof(c: AppContext): Promise<{ jkt: string } | { error: Response }> {
  const dpopHeader = c.req.header("dpop");
  if (!dpopHeader) {
    return { error: c.json({ error: "invalid_dpop_proof", error_description: "DPoP proof is required." }, 400) };
  }
  const verified = await verifyDpopProof(dpopHeader, "POST", c.req.url);
  if (!verified) {
    return { error: c.json({ error: "invalid_dpop_proof" }, 400) };
  }
  const fresh = await consumeDpopJti(c.get("runtime").db, verified.jkt, verified.jti);
  if (!fresh) {
    return { error: c.json({ error: "invalid_dpop_proof", error_description: "Replayed DPoP proof." }, 400) };
  }
  return { jkt: verified.jkt };
}

export async function handlePdsOAuthToken(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.atprotoPds) return c.notFound();

  const params = await parseFormOrJson(c);
  const grantType = params.grant_type;
  const dpop = await verifyFreshDpopProof(c);
  if ("error" in dpop) return dpop.error;
  const dpopJkt = dpop.jkt;

  if (grantType === "authorization_code") {
    const code = params.code ?? "";
    const codeVerifier = params.code_verifier ?? "";
    const redirectUri = params.redirect_uri ?? "";
    if (!code || !codeVerifier || !redirectUri) {
      return c.json({ error: "invalid_request" }, 400);
    }

    const codeHash = await sha256Hex(code);
    const row = await runtime.db.first<{
      code_hash: string;
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      scope: string;
      dpop_jkt: string | null;
      did: string;
      expires_at: string;
      used_at: string | null;
    }>("SELECT * FROM pds_oauth_codes WHERE code_hash = ?", [codeHash]);

    if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now()) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    if (row.redirect_uri !== redirectUri) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    if (params.client_id && params.client_id !== row.client_id) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    if (row.dpop_jkt !== dpopJkt) {
      return c.json({ error: "invalid_dpop_proof" }, 400);
    }

    const expectedChallenge = await sha256Base64Url(codeVerifier);
    if (expectedChallenge !== row.code_challenge) {
      return c.json({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
    }

    const usedRes = await runtime.db.execute(
      "UPDATE pds_oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL",
      [new Date().toISOString(), codeHash]
    );
    if (usedRes.changes !== 1) {
      return c.json({ error: "invalid_grant" }, 400);
    }

    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    const nowIso = new Date().toISOString();
    const accessExp = new Date(Date.now() + 3600 * 1000).toISOString();
    const refreshExp = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const boundJkt = dpopJkt;

    await runtime.db.batch([
      {
        sql: `INSERT INTO pds_oauth_tokens (token_hash, token_kind, client_id, did, scope, dpop_jkt, expires_at, created_at)
              VALUES (?, 'access', ?, ?, ?, ?, ?, ?)`,
        params: [await sha256Hex(accessToken), row.client_id, row.did, row.scope, boundJkt, accessExp, nowIso],
      },
      {
        sql: `INSERT INTO pds_oauth_tokens (token_hash, token_kind, client_id, did, scope, dpop_jkt, expires_at, created_at)
              VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?)`,
        params: [await sha256Hex(refreshToken), row.client_id, row.did, row.scope, boundJkt, refreshExp, nowIso],
      },
    ]);

    return c.json(
      {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: "DPoP",
        expires_in: 3600,
        scope: row.scope,
        sub: row.did,
      },
      200,
      { "cache-control": "no-store" }
    );
  }

  if (grantType === "refresh_token") {
    const rawRefresh = params.refresh_token ?? "";
    if (!rawRefresh) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const refreshHash = await sha256Hex(rawRefresh);
    const row = await runtime.db.first<{
      token_hash: string;
      client_id: string;
      did: string;
      scope: string;
      dpop_jkt: string | null;
      expires_at: string;
      revoked_at: string | null;
    }>("SELECT * FROM pds_oauth_tokens WHERE token_hash = ? AND token_kind = 'refresh'", [refreshHash]);

    if (!row || row.revoked_at || new Date(row.expires_at).getTime() < Date.now()) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    if (params.client_id && params.client_id !== row.client_id) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    if (row.dpop_jkt !== dpopJkt) {
      return c.json({ error: "invalid_dpop_proof" }, 400);
    }

    const nowIso = new Date().toISOString();
    const revokeRes = await runtime.db.execute(
      "UPDATE pds_oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND token_kind = 'refresh' AND revoked_at IS NULL",
      [nowIso, refreshHash]
    );
    if (revokeRes.changes !== 1) {
      return c.json({ error: "invalid_grant" }, 400);
    }

    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    const accessExp = new Date(Date.now() + 3600 * 1000).toISOString();
    const refreshExp = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const boundJkt = dpopJkt;

    await runtime.db.batch([
      {
        sql: `INSERT INTO pds_oauth_tokens (token_hash, token_kind, client_id, did, scope, dpop_jkt, expires_at, created_at)
              VALUES (?, 'access', ?, ?, ?, ?, ?, ?)`,
        params: [await sha256Hex(accessToken), row.client_id, row.did, row.scope, boundJkt, accessExp, nowIso],
      },
      {
        sql: `INSERT INTO pds_oauth_tokens (token_hash, token_kind, client_id, did, scope, dpop_jkt, expires_at, created_at)
              VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?)`,
        params: [await sha256Hex(refreshToken), row.client_id, row.did, row.scope, boundJkt, refreshExp, nowIso],
      },
    ]);

    return c.json(
      {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: "DPoP",
        expires_in: 3600,
        scope: row.scope,
        sub: row.did,
      },
      200,
      { "cache-control": "no-store" }
    );
  }

  return c.json({ error: "unsupported_grant_type" }, 400);
}

export type PdsAuthKind = "pds_session" | "oauth" | "sumi_admin" | "sumi_session";

// Service-auth tokens an OAuth app may never mint: account, identity and moderation
// methods and private messages (the same set app passwords are refused).
const PRIVILEGED_LXM_RE = /^(?:com\.atproto\.(?:server|identity|admin)\.|chat\.bsky\.)/;

function denyOAuth(c: AppContext, message: string): never {
  throw new HTTPException(403, { res: c.json({ error: "InsufficientScope", message }, 403) });
}

/**
 * Enforces what an ATProto OAuth grant covers. `atproto` alone only identifies
 * the account; `transition:generic` adds what an app password can do, which
 * excludes private messages and account or identity management.
 */
function assertOAuthScopeAllows(c: AppContext, scope: string): void {
  const nsid = c.req.path.startsWith("/xrpc/") ? c.req.path.slice("/xrpc/".length) : "";
  if (nsid === "com.atproto.server.getSession") return;
  const scopes = new Set(scope.split(/\s+/));
  if (!scopes.has("transition:generic")) {
    denyOAuth(c, "This app was not granted access to your account data.");
  }
  const proxyTarget = (c.req.header("atproto-proxy") ?? "").trim();
  if (nsid.startsWith("chat.bsky.") || proxyTarget.startsWith("did:web:api.bsky.chat")) {
    denyOAuth(c, "This app was not granted access to your direct messages.");
  }
  if (nsid === "com.atproto.server.getServiceAuth") {
    const lxm = (c.req.query("lxm") ?? "").trim();
    if (!lxm || PRIVILEGED_LXM_RE.test(lxm)) {
      denyOAuth(c, "This app cannot request credentials for that method.");
    }
  }
}

/**
 * Verifies authentication for ATProto PDS write endpoints.
 * Accepts:
 *  1. PDS session JWT (`Authorization: Bearer <es256-jwt>`)
 *  2. ATProto OAuth 2.1 DPoP-bound token (`Authorization: DPoP <token>` + `DPoP` header)
 *  3. Sumi owner admin Bearer token / session cookie (requires `admin` scope)
 */
export async function verifyPdsAuth(
  c: AppContext,
  account: PdsAccount
): Promise<{ did: string; scope: string; authKind: PdsAuthKind } | null> {
  const runtime = c.get("runtime");
  const authHeader = c.req.header("authorization") ?? "";

  if (authHeader.startsWith("DPoP ")) {
    const rawToken = authHeader.slice(5).trim();
    const dpopHeader = c.req.header("dpop");
    if (!dpopHeader || !rawToken) return null;
    const proof = await verifyDpopProof(dpopHeader, c.req.method, c.req.url, { accessToken: rawToken });
    if (!proof) return null;

    const hash = await sha256Hex(rawToken);
    const row = await runtime.db.first<{
      did: string;
      scope: string;
      dpop_jkt: string | null;
      expires_at: string;
      revoked_at: string | null;
    }>("SELECT * FROM pds_oauth_tokens WHERE token_hash = ? AND token_kind = 'access'", [hash]);

    if (!row || row.revoked_at || new Date(row.expires_at).getTime() < Date.now()) return null;
    if (!row.dpop_jkt || row.dpop_jkt !== proof.jkt) return null;
    const fresh = await consumeDpopJti(runtime.db, proof.jkt, proof.jti);
    if (!fresh) return null;
    assertOAuthScopeAllows(c, row.scope);
    return { did: row.did, scope: row.scope, authKind: "oauth" };
  }

  if (authHeader.startsWith("Bearer ")) {
    const rawToken = authHeader.slice(7).trim();

    // Try PDS ES256 JWT first
    const jwtPayload = await verifyEs256Jwt(account.signingKeyJwk, rawToken);
    if (jwtPayload && jwtPayload.sub === account.did && jwtPayload.typ === "access") {
      if (typeof jwtPayload.sid === "string" && jwtPayload.sid) {
        const sess = await runtime.db.first<{ expires_at: string }>(
          "SELECT expires_at FROM pds_sessions WHERE token_hash = ? AND kind = 'refresh'",
          [jwtPayload.sid]
        );
        if (!sess || new Date(sess.expires_at).getTime() < Date.now()) {
          return null;
        }
      }
      return { did: account.did, scope: "atproto", authKind: "pds_session" };
    }
  }

  // Fall back to Sumi's own owner auth (strictly requires admin scope — never narrow `create`)
  const sumiAuth = await resolveAuth(c);
  if (sumiAuth && sumiAuth.scopes.includes("admin")) {
    return {
      did: account.did,
      scope: "atproto",
      authKind: sumiAuth.kind === "session" ? "sumi_session" : "sumi_admin",
    };
  }

  return null;
}
