import { setCookie, deleteCookie } from "hono/cookie";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { AppContext } from "../core/context.js";
import { effectiveSiteAuthor, getSiteSettings } from "../db/site.js";
import {
  claimAuthAttempt,
  clearAuthRateLimit,
  consumeAuthCode,
  consumeChallenge,
  createAuthCode,
  createBearerToken,
  createSession,
  deleteSession,
  hasAnyOwnerLoginMethod,
  listPasskeys,
  revokeToken,
  saveChallenge,
  savePasskey,
  updatePasskeyCounter,
  verifyBearerToken,
} from "../db/auth.js";
import { bytesToBase64Url, randomId, sha256Base64Url, timingSafeEqual } from "./crypto.js";
import { clientIp, hasScope, isSameOriginRequest, matchesActiveBootstrapToken, resolveAuth, SESSION_COOKIE } from "./middleware.js";
import { sanitizeReturnTo } from "../content/safe-html.js";
import { listPosts } from "../db/posts.js";
import { isOnboardingCompleted } from "../api/v1.js";

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function setSessionCookie(c: AppContext, sessionToken: string): void {
  const runtime = c.get("runtime");
  let isHttps = new URL(c.req.url).protocol === "https:";
  if (!isHttps && runtime.config.siteUrl) {
    try {
      isHttps = new URL(runtime.config.siteUrl).protocol === "https:";
    } catch {
      // ignore
    }
  }
  setCookie(c, SESSION_COOKIE, sessionToken, {
    httpOnly: true,
    secure: isHttps,
    sameSite: "Lax",
    path: "/",
    maxAge: 14 * 24 * 60 * 60,
  });
}

const ALLOWED_OAUTH_SCOPES = new Set(["admin", "create", "update", "delete", "media", "draft"]);

function isLoopbackRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

function validateIndieAuthClientAndRedirect(
  clientId: string,
  redirectUri: string,
  registeredClient: RegisteredOAuthClient | null
): { ok: true } | { ok: false; message: string } {
  if (!isAllowedRedirectUri(redirectUri)) {
    return { ok: false, message: "Redirect URI must use HTTPS or a loopback address." };
  }
  if (registeredClient) {
    if (!registeredClient.redirect_uris.includes(redirectUri)) {
      return { ok: false, message: "Redirect URI is not registered for this client." };
    }
    return { ok: true };
  }
  let clientUrl: URL;
  let redirectUrl: URL;
  try {
    clientUrl = new URL(clientId);
    redirectUrl = new URL(redirectUri);
  } catch {
    return { ok: false, message: "Invalid client_id or redirect_uri." };
  }
  if (clientUrl.protocol !== "https:" && clientUrl.protocol !== "http:") {
    return { ok: false, message: "client_id must be an http(s) URL." };
  }
  if (redirectUrl.origin === clientUrl.origin || isLoopbackRedirectUri(redirectUri)) {
    return { ok: true };
  }
  return {
    ok: false,
    message: "Redirect URI origin does not match client_id.",
  };
}

function filterAllowedScopes(rawScope: string, fallback: string[]): string[] {
  const valid = rawScope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => ALLOWED_OAUTH_SCOPES.has(s));
  return valid.length > 0 ? Array.from(new Set(valid)) : fallback;
}

interface RegisteredOAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  created_at: string;
}

const OAUTH_CLIENT_KEY_PREFIX = "sumi:oauth_client:";

async function getRegisteredOAuthClient(
  db: AppContext["var"]["runtime"]["db"],
  clientId: string
): Promise<RegisteredOAuthClient | null> {
  if (!clientId) return null;
  const row = await db.first<{ value: string }>("SELECT value FROM kv_store WHERE key = ?", [
    `${OAUTH_CLIENT_KEY_PREFIX}${clientId}`,
  ]);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as RegisteredOAuthClient;
  } catch {
    return null;
  }
}

function isAllowedRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function handleOAuthProtectedResourceMetadata(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const base = (site.url || origin).replace(/\/+$/, "");

  c.header("access-control-allow-origin", "*");
  return c.json({
    resource: `${base}/mcp`,
    authorization_servers: [`${base}/`],
    scopes_supported: ["admin", "create", "update", "delete", "media"],
    bearer_methods_supported: ["header"],
  });
}

export async function handleIndieAuthMetadata(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const base = (site.url || origin).replace(/\/+$/, "");

  c.header("access-control-allow-origin", "*");
  return c.json({
    issuer: `${base}/`,
    authorization_endpoint: `${base}/auth/authorize`,
    token_endpoint: `${base}/auth/token`,
    revocation_endpoint: `${base}/auth/revoke`,
    registration_endpoint: `${base}/auth/register`,
    sumi_api: `${base}/api/v1`,
    sumi_runtime: runtime.runtime,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["create", "update", "delete", "media", "admin"],
    client_id_metadata_document_supported: true,
  });
}

export async function handleOAuthRegisterPost(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  c.header("access-control-allow-origin", "*");

  const ipKey = `oauth_reg:${clientIp(c)}`;
  const regLimit = await claimAuthAttempt(runtime.db, ipKey, 20);
  if (!regLimit.allowed) {
    return c.json(
      { error: "too_many_requests", error_description: "Too many client registrations. Try again later." },
      429
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid_client_metadata", error_description: "Expected JSON body." }, 400);
  }

  const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  const redirectUris = rawUris.filter((u): u is string => typeof u === "string" && isAllowedRedirectUri(u));
  if (redirectUris.length === 0) {
    return c.json(
      { error: "invalid_redirect_uri", error_description: "At least one valid HTTPS or loopback redirect_uri is required." },
      400
    );
  }

  const clientName =
    typeof body.client_name === "string" && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : "MCP Client";
  const clientId = `mcp_${randomId()}`;
  const nowSec = Math.floor(Date.now() / 1000);
  const record: RegisteredOAuthClient = {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    created_at: new Date().toISOString(),
  };

  await runtime.db.execute(
    "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)",
    [`${OAUTH_CLIENT_KEY_PREFIX}${clientId}`, JSON.stringify(record), Date.now() + 90 * 24 * 60 * 60 * 1000]
  );

  return c.json(
    {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: nowSec,
    },
    201
  );
}

const SCOPE_DESCRIPTIONS: Record<string, string> = {
  admin: "Do anything you can do on your site, including settings, sign-in and security",
  create: "Publish new posts",
  update: "Edit your posts",
  delete: "Delete your posts",
  media: "Upload photos and videos",
};

function describeScopes(scopes: string[]): string[] {
  if (scopes.includes("admin")) return [SCOPE_DESCRIPTIONS.admin!];
  return scopes.map((s) => SCOPE_DESCRIPTIONS[s]).filter((d): d is string => Boolean(d));
}

export async function handleAuthorizeGet(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAuth(c);
  const url = new URL(c.req.url);
  if (!auth || auth.kind !== "session") {
    return c.redirect(`/admin/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
  }

  const clientId = c.req.query("client_id") ?? "";
  const redirectUri = c.req.query("redirect_uri") ?? "";
  const state = c.req.query("state") ?? "";
  const codeChallenge = c.req.query("code_challenge") ?? "";
  const rawScope = (c.req.query("scope") ?? "").trim();
  // Full admin is only granted when a client asks for it by name, never by default
  const scopes = filterAllowedScopes(rawScope, ["create", "update", "media"]);
  const scope = scopes.join(" ");

  if (!clientId || !redirectUri || !codeChallenge) {
    return c.text("Missing required IndieAuth parameters (client_id, redirect_uri, code_challenge).", 400);
  }

  const registeredClient = await getRegisteredOAuthClient(runtime.db, clientId);
  const validation = validateIndieAuthClientAndRedirect(clientId, redirectUri, registeredClient);
  if (!validation.ok) {
    return c.text(validation.message, 400);
  }
  // Self-registered names are chosen by the app itself, so the callback host is what identifies it
  const clientDisplayName = registeredClient?.client_name ?? clientId;
  const redirectHost = new URL(redirectUri).host;
  const permissionItems = describeScopes(scopes)
    .map((text) => `<li>${escapeHtml(text)}</li>`)
    .join("");
  const csrfToken = await saveChallenge(runtime.db, "oauth_csrf", `${clientId}\n${redirectUri}`, 10);

  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? url.origin);
  const host = new URL(site.url || url.origin).host;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Approve connection | ${escapeHtml(site.title)}</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; }
    body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 24px; background: #f9f6f0; color: #1b1814; }
    @media (prefers-color-scheme: dark) { body { background: #141210; color: #eee8de; } .card { background: #1c1915; border-color: rgba(238,232,222,0.12); } }
    .card { width: min(420px, 100%); background: #fff; border: 1px solid rgba(27,24,20,0.12); border-radius: 12px; padding: 28px; }
    h1 { margin: 0 0 8px; font-size: 1.2rem; font-weight: 600; }
    p { margin: 0 0 18px; color: #6e665c; font-size: 0.94rem; line-height: 1.5; }
    code { font-size: 0.85em; word-break: break-all; }
    ul { margin: 0 0 18px; padding-left: 1.2em; font-size: 0.94rem; line-height: 1.6; }
    .actions { display: flex; gap: 10px; margin-top: 20px; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 1px solid transparent; font: inherit; font-weight: 500; cursor: pointer; }
    .primary { background: #9a3b26; color: #fff; }
    .secondary { background: transparent; border-color: rgba(128,128,128,0.3); color: inherit; }
  </style>
</head>
<body>
  <form class="card" method="post" action="/auth/authorize">
    <h1>Allow access to ${escapeHtml(host)}?</h1>
    <p><strong>${escapeHtml(clientDisplayName)}</strong>${registeredClient ? " (name provided by the app)" : ""} at <code>${escapeHtml(redirectHost)}</code> wants to:</p>
    <ul>${permissionItems}</ul>
    <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
    <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
    <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
    <input type="hidden" name="state" value="${escapeHtml(state)}">
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
    <input type="hidden" name="scope" value="${escapeHtml(scope)}">
    <div class="actions">
      <button class="secondary" type="submit" name="decision" value="deny">Cancel</button>
      <button class="primary" type="submit" name="decision" value="approve">Approve</button>
    </div>
  </form>
</body>
</html>`;

  return c.html(html);
}

export async function handleAuthorizePost(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAuth(c);
  if (!auth || auth.kind !== "session") {
    return c.json({ error: "unauthorized", error_description: "Interactive owner session required." }, 401);
  }

  const contentType = c.req.header("content-type") ?? "";
  let clientId = "";
  let redirectUri = "";
  let state = "";
  let codeChallenge = "";
  let scope = "create update media";
  let decision = "approve";
  let csrfToken = "";

  if (contentType.includes("application/json")) {
    const body = (await c.req.json()) as Record<string, string | undefined>;
    clientId = body.client_id ?? "";
    redirectUri = body.redirect_uri ?? "";
    state = body.state ?? "";
    codeChallenge = body.code_challenge ?? "";
    scope = body.scope ?? scope;
    decision = body.decision ?? "approve";
    csrfToken = body.csrf_token ?? "";
  } else {
    const form = await c.req.parseBody();
    clientId = String(form.client_id ?? "");
    redirectUri = String(form.redirect_uri ?? "");
    state = String(form.state ?? "");
    codeChallenge = String(form.code_challenge ?? "");
    scope = String(form.scope ?? scope);
    decision = String(form.decision ?? "approve");
    csrfToken = String(form.csrf_token ?? "");
  }

  if (!clientId || !redirectUri || !codeChallenge) {
    return c.json({ error: "invalid_request" }, 400);
  }

  const registeredClient = await getRegisteredOAuthClient(runtime.db, clientId);
  const validation = validateIndieAuthClientAndRedirect(clientId, redirectUri, registeredClient);
  if (!validation.ok) {
    return c.json({ error: "invalid_redirect_uri", error_description: validation.message }, 400);
  }

  if (!csrfToken) {
    return c.json({ error: "invalid_csrf", error_description: "Missing consent token. Reload and try again." }, 403);
  }
  const expectedCsrf = await consumeChallenge(runtime.db, csrfToken, "oauth_csrf");
  if (expectedCsrf !== `${clientId}\n${redirectUri}`) {
    return c.json({ error: "invalid_csrf", error_description: "Consent token expired or invalid." }, 403);
  }

  const redirect = new URL(redirectUri);
  if (decision !== "approve") {
    redirect.searchParams.set("error", "access_denied");
    if (state) redirect.searchParams.set("state", state);
    return c.redirect(redirect.toString());
  }

  const scopes = filterAllowedScopes(scope, ["create", "update", "media"]);
  const code = await createAuthCode(runtime.db, {
    clientId,
    redirectUri,
    codeChallenge,
    scopes,
  });

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  redirect.searchParams.set("code", code);
  if (state) redirect.searchParams.set("state", state);
  redirect.searchParams.set("iss", `${site.url || origin}/`);

  return c.redirect(redirect.toString());
}

export async function handleTokenPost(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const contentType = c.req.header("content-type") ?? "";
  let grantType = "";
  let code = "";
  let clientId = "";
  let redirectUri = "";
  let codeVerifier = "";

  if (contentType.includes("application/json")) {
    const body = (await c.req.json()) as Record<string, string | undefined>;
    grantType = body.grant_type ?? "authorization_code";
    code = body.code ?? "";
    clientId = body.client_id ?? "";
    redirectUri = body.redirect_uri ?? "";
    codeVerifier = body.code_verifier ?? "";
  } else {
    const form = await c.req.parseBody();
    grantType = String(form.grant_type ?? "authorization_code");
    code = String(form.code ?? "");
    clientId = String(form.client_id ?? "");
    redirectUri = String(form.redirect_uri ?? "");
    codeVerifier = String(form.code_verifier ?? "");
  }

  if (grantType !== "authorization_code" || !code || !clientId || !redirectUri || !codeVerifier) {
    return c.json({ error: "invalid_request" }, 400);
  }

  const record = await consumeAuthCode(runtime.db, code);
  if (!record || record.clientId !== clientId || record.redirectUri !== redirectUri) {
    return c.json({ error: "invalid_grant" }, 400);
  }

  const computedChallenge = await sha256Base64Url(codeVerifier);
  if (!timingSafeEqual(computedChallenge, record.codeChallenge)) {
    return c.json({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
  }

  const registeredClient = await getRegisteredOAuthClient(runtime.db, clientId);
  const { token } = await createBearerToken(runtime.db, {
    name: registeredClient?.client_name ?? clientId,
    clientId,
    scopes: record.scopes,
  });

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);

  c.header("access-control-allow-origin", "*");
  return c.json({
    access_token: token,
    token_type: "Bearer",
    scope: record.scopes.join(" "),
    me: `${site.url || origin}/`,
  });
}

export async function handleRevokePost(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const contentType = c.req.header("content-type") ?? "";
  let rawToken = "";
  if (contentType.includes("application/json")) {
    const body = (await c.req.json()) as Record<string, string | undefined>;
    rawToken = body.token ?? "";
  } else {
    const form = await c.req.parseBody();
    rawToken = String(form.token ?? "");
  }

  if (rawToken) {
    const found = await verifyBearerToken(runtime.db, rawToken);
    if (found) {
      await revokeToken(runtime.db, found.id);
    }
  }
  return c.json({ ok: true });
}

export async function handleBootstrapSession(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  if (!isSameOriginRequest(c, true)) {
    return c.json({ error: "forbidden", error_description: "Cross-origin session login rejected." }, 403);
  }
  const ipKey = `session:${clientIp(c)}`;
  const rate = await claimAuthAttempt(runtime.db, ipKey, 10);
  if (!rate.allowed) {
    return c.json({ error: "rate_limited", error_description: "Too many failed attempts." }, 429);
  }

  const contentType = c.req.header("content-type") ?? "";
  let rawToken = "";
  let returnTo = "/admin";

  if (contentType.includes("application/json")) {
    const body = (await c.req.json()) as Record<string, string | undefined>;
    rawToken = body.token ?? "";
    returnTo = body.returnTo ?? "/admin";
  } else {
    const form = await c.req.parseBody();
    rawToken = String(form.token ?? "");
    returnTo = String(form.returnTo ?? "/admin");
  }

  if (!rawToken) {
    return c.json({ error: "invalid_request", error_description: "Token is required." }, 400);
  }

  const matchesBootstrap = await matchesActiveBootstrapToken(runtime, rawToken);
  const verifiedToken = matchesBootstrap ? null : await verifyBearerToken(runtime.db, rawToken);
  if (!matchesBootstrap && (!verifiedToken || !verifiedToken.scopes.includes("admin"))) {
    return c.json({ error: "unauthorized", error_description: "Invalid or insufficient token." }, 401);
  }

  await clearAuthRateLimit(runtime.db, ipKey);
  const sessionToken = await createSession(runtime.db);
  setSessionCookie(c, sessionToken);

  if (contentType.includes("application/json")) {
    return c.json({ ok: true });
  }
  const safeReturn = sanitizeReturnTo(returnTo, "/admin");
  if (safeReturn === "/admin") {
    const [onboarded, hasLoginMethod, posts] = await Promise.all([
      isOnboardingCompleted(runtime.db),
      hasAnyOwnerLoginMethod(runtime.db),
      listPosts(runtime.db, { kind: "post", status: "all", limit: 1 }),
    ]);
    if (!onboarded && !hasLoginMethod && posts.total === 0) {
      return c.redirect("/admin/setup");
    }
  }
  return c.redirect(safeReturn);
}

export async function handleLogout(c: AppContext): Promise<Response> {
  if (!isSameOriginRequest(c, true)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const runtime = c.get("runtime");
  const cookie = c.req.header("cookie") ?? "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (match?.[1]) {
    await deleteSession(runtime.db, decodeURIComponent(match[1]));
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.redirect("/");
}

/**
 * Passkeys are bound to the site's configured URL, never the request's Host
 * header, so registration and sign-in always agree on the relying party.
 */
async function passkeyRelyingParty(c: AppContext) {
  const runtime = c.get("runtime");
  const url = new URL(c.req.url);
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? url.origin);
  const rpUrl = site.url ? new URL(site.url) : url;
  return { site, rpUrl };
}

export async function createPasskeyRegistrationChallenge(c: AppContext) {
  const runtime = c.get("runtime");
  const { site, rpUrl } = await passkeyRelyingParty(c);
  const existing = await listPasskeys(runtime.db);

  const options = await generateRegistrationOptions({
    rpName: site.title,
    rpID: rpUrl.hostname,
    userName: effectiveSiteAuthor(site) || rpUrl.hostname,
    userDisplayName: effectiveSiteAuthor(site),
    attestationType: "none",
    excludeCredentials: existing.map((pk) => ({ id: pk.id })),
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "required",
    },
  });

  const challengeId = await saveChallenge(runtime.db, "register", options.challenge);
  return { challengeId, options };
}

export async function handlePasskeyRegisterOptions(c: AppContext): Promise<Response> {
  const auth = await resolveAuth(c);
  if (!auth) return c.json({ error: "unauthorized" }, 401);
  if (!hasScope(auth, "admin")) return c.json({ error: "insufficient_scope" }, 403);

  return c.json(await createPasskeyRegistrationChallenge(c));
}

export async function handlePasskeyRegisterVerify(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAuth(c);
  if (!auth) return c.json({ error: "unauthorized" }, 401);
  if (!hasScope(auth, "admin")) return c.json({ error: "insufficient_scope" }, 403);

  const body = (await c.req.json()) as {
    challengeId: string;
    name?: string;
    response: RegistrationResponseJSON;
  };
  const expectedChallenge = await consumeChallenge(runtime.db, body.challengeId, "register");
  if (!expectedChallenge) {
    return c.json({ error: "invalid_challenge" }, 400);
  }

  const { rpUrl } = await passkeyRelyingParty(c);
  const verification = await verifyRegistrationResponse({
    response: body.response,
    expectedChallenge,
    expectedOrigin: rpUrl.origin,
    expectedRPID: rpUrl.hostname,
  });

  if (!verification.verified || !verification.registrationInfo) {
    return c.json({ error: "verification_failed" }, 400);
  }

  const { credential } = verification.registrationInfo;
  await savePasskey(runtime.db, {
    id: credential.id,
    publicKey: bytesToBase64Url(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports ?? [],
    name: body.name?.trim() || "Passkey",
  });

  return c.json({ verified: true, id: credential.id });
}

export async function handlePasskeyLoginOptions(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const passkeys = await listPasskeys(runtime.db);
  if (passkeys.length === 0) {
    return c.json({ error: "no_passkeys", message: "No passkeys registered yet." }, 404);
  }

  const { rpUrl } = await passkeyRelyingParty(c);
  const options = await generateAuthenticationOptions({
    rpID: rpUrl.hostname,
    userVerification: "required",
    allowCredentials: passkeys.map((pk) => ({ id: pk.id })),
  });

  const challengeId = await saveChallenge(runtime.db, "login", options.challenge);
  return c.json({ challengeId, options });
}

export async function handlePasskeyLoginVerify(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const body = (await c.req.json()) as {
    challengeId: string;
    response: AuthenticationResponseJSON;
  };
  if (typeof body?.challengeId !== "string" || typeof body.response?.id !== "string") {
    return c.json({ error: "invalid_request" }, 400);
  }
  const expectedChallenge = await consumeChallenge(runtime.db, body.challengeId, "login");
  if (!expectedChallenge) {
    return c.json({ error: "invalid_challenge" }, 400);
  }

  const passkeys = await listPasskeys(runtime.db);
  const matched = passkeys.find((pk) => pk.id === body.response.id);
  if (!matched) {
    return c.json({ error: "unknown_credential" }, 400);
  }

  const { rpUrl } = await passkeyRelyingParty(c);
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge,
      requireUserVerification: true,
      expectedOrigin: rpUrl.origin,
      expectedRPID: rpUrl.hostname,
      credential: {
        id: matched.id,
        publicKey: base64UrlToBytes(matched.publicKey),
        counter: matched.counter,
      },
    });
  } catch (error) {
    // The verifier throws on rejected assertions. Never echo its raw diagnostic,
    // which may contain challenge values or user-supplied client data.
    if (error instanceof Error && error.message === "User verification required, but user could not be verified") {
      return c.json({ error: "user_verification_required" }, 401);
    }
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "UNEXPECTED_ORIGIN" || code === "UNEXPECTED_RP_ID") {
      return c.json({ error: "passkey_origin_mismatch" }, 400);
    }
    return c.json({ error: "verification_failed" }, 401);
  }

  if (!verification.verified) {
    return c.json({ error: "verification_failed" }, 401);
  }

  await updatePasskeyCounter(runtime.db, matched.id, verification.authenticationInfo.newCounter);
  const sessionToken = await createSession(runtime.db);
  setSessionCookie(c, sessionToken);

  return c.json({ verified: true });
}
