import type { AppContext } from "../core/context.js";
import {
  checkAuthRateLimit,
  clearAuthRateLimit,
  consumeChallenge,
  consumeRecoveryCode,
  consumeRecoveryToken,
  countRemainingRecoveryCodes,
  createBearerToken,
  createRecoveryToken,
  createSession,
  deleteAllSessions,
  deleteChallenge,
  deletePasskey,
  disableOwnerTotp,
  enableOwnerTotp,
  getOwnerAuth,
  listPasskeys,
  peekChallenge,
  recordAuthFailure,
  removeOwnerPassword,
  replaceRecoveryCodes,
  saveChallenge,
  setOwnerPassword,
  updateTotpLastStep,
} from "../db/auth.js";
import { getSiteSettings } from "../db/site.js";
import { createPasskeyRegistrationChallenge, setSessionCookie } from "./indieauth.js";
import { hasScope, isSameOriginRequest, resolveAuth } from "./middleware.js";
import { jsonForHtmlScript, sanitizeReturnTo as sanitizeRelativeReturnTo } from "../content/safe-html.js";
import { hashPassword, validatePassword, validateUsername, verifyPassword } from "./password.js";
import {
  buildTotpUri,
  generateRecoveryCodes,
  generateTotpSecret,
  renderTotpQrSvg,
  verifyTotpCode,
} from "./totp.js";
import { ADMIN_CSS } from "../admin/styles.js";
import { escapeHtml } from "../admin/shell.js";

function sanitizeReturnTo(raw: string | undefined): string {
  return sanitizeRelativeReturnTo(raw, "/admin");
}

export function clientIp(c: AppContext): string {
  const runtime = c.get("runtime");
  if (runtime.runtime === "cloudflare") {
    return c.req.header("cf-connecting-ip")?.trim() || "unknown";
  }
  if (runtime.config.trustProxy) {
    return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  }
  return c.req.header("x-sumi-remote-addr")?.trim() || "local";
}

// --- Password login & TOTP verification ---

export async function handlePasswordLoginPost(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  if (!isSameOriginRequest(c, true)) {
    return c.json({ error: "forbidden", message: "Cross-origin sign-in rejected." }, 403);
  }
  const contentType = c.req.header("content-type") ?? "";
  const isJson = contentType.includes("application/json");

  let username = "";
  let password = "";
  let returnTo = "/admin";

  if (isJson) {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, string | undefined>;
    username = body.username ?? "";
    password = body.password ?? "";
    returnTo = sanitizeReturnTo(body.returnTo);
  } else {
    const form = await c.req.parseBody();
    username = String(form.username ?? "");
    password = String(form.password ?? "");
    returnTo = sanitizeReturnTo(String(form.returnTo ?? "/admin"));
  }

  const rateKey = `login:${clientIp(c)}`;
  const [ownerLimit, ipLimit] = await Promise.all([
    checkAuthRateLimit(runtime.db, "login:owner"),
    checkAuthRateLimit(runtime.db, rateKey),
  ]);
  if (!ownerLimit.allowed || !ipLimit.allowed) {
    const retryAfter = Math.max(ownerLimit.retryAfterSeconds ?? 0, ipLimit.retryAfterSeconds ?? 0);
    const msg = "Too many failed sign-in attempts. Please wait a few minutes and try again.";
    if (isJson) {
      return c.json({ error: "rate_limited", message: msg, retryAfterSeconds: retryAfter }, 429);
    }
    return c.redirect(`/admin/login?returnTo=${encodeURIComponent(returnTo)}&error=${encodeURIComponent(msg)}`);
  }

  const owner = await getOwnerAuth(runtime.db);
  const normalizedInput = username.trim().toLowerCase();
  const normalizedStored = owner.username?.trim().toLowerCase() ?? "";

  let ok = false;
  if (owner.passwordHash && normalizedStored && normalizedInput === normalizedStored) {
    ok = await verifyPassword(password, owner.passwordHash);
  }

  if (!ok) {
    await Promise.all([
      recordAuthFailure(runtime.db, "login:owner", Date.now(), 50),
      recordAuthFailure(runtime.db, rateKey, Date.now(), 10),
    ]);
    const msg = "Invalid username or password.";
    if (isJson) {
      return c.json({ error: "unauthorized", message: msg }, 401);
    }
    return c.redirect(`/admin/login?returnTo=${encodeURIComponent(returnTo)}&error=${encodeURIComponent(msg)}`);
  }

  await Promise.all([
    clearAuthRateLimit(runtime.db, "login:owner"),
    clearAuthRateLimit(runtime.db, rateKey),
  ]);

  if (owner.totpEnabled) {
    const challengeId = await saveChallenge(
      runtime.db,
      "totp_login",
      JSON.stringify({ returnTo }),
      5
    );
    if (isJson) {
      return c.json({ ok: false, requiresTotp: true, challengeId, returnTo });
    }
    return c.redirect(
      `/admin/login?totp=${encodeURIComponent(challengeId)}&returnTo=${encodeURIComponent(returnTo)}`
    );
  }

  const sessionToken = await createSession(runtime.db);
  setSessionCookie(c, sessionToken);
  if (isJson) {
    return c.json({ ok: true, returnTo });
  }
  return c.redirect(returnTo);
}

export async function handlePasswordTotpPost(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  if (!isSameOriginRequest(c, true)) {
    return c.json({ error: "forbidden", message: "Cross-origin verification rejected." }, 403);
  }
  const contentType = c.req.header("content-type") ?? "";
  const isJson = contentType.includes("application/json");

  let challengeId = "";
  let code = "";
  let fallbackReturnTo = "/admin";

  if (isJson) {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, string | undefined>;
    challengeId = body.challengeId ?? "";
    code = body.code ?? "";
    fallbackReturnTo = sanitizeReturnTo(body.returnTo);
  } else {
    const form = await c.req.parseBody();
    challengeId = String(form.challengeId ?? "");
    code = String(form.code ?? "");
    fallbackReturnTo = sanitizeReturnTo(String(form.returnTo ?? "/admin"));
  }

  const ipKey = `totp:${clientIp(c)}`;
  const [ownerLimit, ipLimit] = await Promise.all([
    checkAuthRateLimit(runtime.db, "totp:owner"),
    checkAuthRateLimit(runtime.db, ipKey),
  ]);
  if (!ownerLimit.allowed || !ipLimit.allowed) {
    const retryAfter = Math.max(ownerLimit.retryAfterSeconds ?? 0, ipLimit.retryAfterSeconds ?? 0);
    const msg = "Too many failed verification codes. Please wait a few minutes and try again.";
    if (isJson) {
      return c.json({ error: "rate_limited", message: msg, retryAfterSeconds: retryAfter }, 429);
    }
    return c.redirect(
      `/admin/login?totp=${encodeURIComponent(challengeId)}&returnTo=${encodeURIComponent(fallbackReturnTo)}&error=${encodeURIComponent(msg)}`
    );
  }

  const storedChallenge = await peekChallenge(runtime.db, challengeId, "totp_login");
  if (!storedChallenge) {
    const msg = "Verification session expired. Please sign in again.";
    if (isJson) {
      return c.json({ error: "expired", message: msg }, 400);
    }
    return c.redirect(`/admin/login?returnTo=${encodeURIComponent(fallbackReturnTo)}&error=${encodeURIComponent(msg)}`);
  }

  let returnTo = fallbackReturnTo;
  try {
    const parsed = JSON.parse(storedChallenge) as { returnTo?: string };
    if (parsed.returnTo) returnTo = sanitizeReturnTo(parsed.returnTo);
  } catch {
    // keep fallback
  }

  const owner = await getOwnerAuth(runtime.db);
  if (!owner.totpEnabled || !owner.totpSecret) {
    await deleteChallenge(runtime.db, challengeId);
    return c.json({ error: "totp_not_enabled", message: "Two-factor authentication is not enabled." }, 400);
  }

  const totpCheck = await verifyTotpCode(owner.totpSecret, code, {
    lastUsedStep: owner.totpLastStep,
  });

  let verified = false;
  let usedRecoveryCode = false;
  if (totpCheck.valid && totpCheck.step !== undefined) {
    await updateTotpLastStep(runtime.db, totpCheck.step);
    verified = true;
  } else if (await consumeRecoveryCode(runtime.db, code)) {
    verified = true;
    usedRecoveryCode = true;
  }

  if (!verified) {
    await Promise.all([
      recordAuthFailure(runtime.db, "totp:owner", Date.now(), 50),
      recordAuthFailure(runtime.db, ipKey, Date.now(), 10),
    ]);
    const msg = "Invalid authenticator or recovery code.";
    if (isJson) {
      return c.json({ error: "invalid_code", message: msg }, 401);
    }
    return c.redirect(
      `/admin/login?totp=${encodeURIComponent(challengeId)}&returnTo=${encodeURIComponent(returnTo)}&error=${encodeURIComponent(msg)}`
    );
  }

  await Promise.all([
    clearAuthRateLimit(runtime.db, "totp:owner"),
    clearAuthRateLimit(runtime.db, ipKey),
    deleteChallenge(runtime.db, challengeId),
  ]);

  const sessionToken = await createSession(runtime.db);
  setSessionCookie(c, sessionToken);
  if (isJson) {
    return c.json({ ok: true, returnTo, usedRecoveryCode });
  }
  return c.redirect(returnTo);
}

// --- Security management API (requireAuth("admin")) ---

export async function handleGetSecurityApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const [passkeys, owner, remainingRecoveryCodes] = await Promise.all([
    listPasskeys(runtime.db),
    getOwnerAuth(runtime.db),
    countRemainingRecoveryCodes(runtime.db),
  ]);

  return c.json({
    runtime: runtime.runtime,
    hasPassword: Boolean(owner.passwordHash),
    username: owner.username,
    totpEnabled: owner.totpEnabled,
    remainingRecoveryCodes,
    passkeys: passkeys.map((pk) => ({
      id: pk.id,
      name: pk.name,
      createdAt: pk.createdAt,
      lastUsedAt: pk.lastUsedAt,
    })),
  });
}

export async function handleSetPasswordApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = c.get("auth");
  const body = (await c.req.json().catch(() => ({}))) as {
    username?: string;
    password?: string;
    currentPassword?: string;
  };

  const username = validateUsername(body.username ?? "");
  if (!username) {
    return c.json({ error: "invalid_username", message: "Enter a valid username." }, 400);
  }
  const passwordError = validatePassword(body.password ?? "");
  if (passwordError) {
    return c.json({ error: "invalid_password", message: passwordError }, 400);
  }

  const existingOwner = await getOwnerAuth(runtime.db);
  if (existingOwner.passwordHash && typeof body.currentPassword === "string" && body.currentPassword.length > 0) {
    const verified = await verifyPassword(body.currentPassword, existingOwner.passwordHash);
    if (!verified) {
      return c.json({ error: "invalid_current_password", message: "Current password did not match." }, 403);
    }
  }

  const passwordHash = await hashPassword(body.password!);
  await setOwnerPassword(runtime.db, { username, passwordHash });
  await clearAuthRateLimit(runtime.db, "login:owner");
  await deleteAllSessions(runtime.db);
  if (auth?.kind === "session") {
    const freshSession = await createSession(runtime.db);
    setSessionCookie(c, freshSession);
  }

  return c.json({ ok: true, username });
}

export async function handleRemovePasswordApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const passkeys = await listPasskeys(runtime.db);
  if (passkeys.length === 0) {
    return c.json(
      {
        error: "last_auth_method",
        message: "Register a passkey before removing your password so you are not locked out.",
      },
      400
    );
  }

  await removeOwnerPassword(runtime.db);
  return c.json({ ok: true });
}

export async function handleDeletePasskeyApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id") ?? "";
  const [passkeys, owner] = await Promise.all([
    listPasskeys(runtime.db),
    getOwnerAuth(runtime.db),
  ]);

  const exists = passkeys.some((pk) => pk.id === id);
  if (!exists) {
    return c.json({ error: "not_found", message: "Passkey not found." }, 404);
  }

  if (passkeys.length <= 1 && !owner.passwordHash) {
    return c.json(
      {
        error: "last_auth_method",
        message: "Set a password or add another passkey before removing your last passkey.",
      },
      400
    );
  }

  await deletePasskey(runtime.db, id);
  return c.json({ ok: true });
}

export async function handleTotpSetupApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const owner = await getOwnerAuth(runtime.db);
  if (!owner.passwordHash) {
    return c.json(
      {
        error: "password_required",
        message: "Set a username and password before enabling two-factor authentication.",
      },
      400
    );
  }

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const host = new URL(site.url || origin).hostname;
  const secret = generateTotpSecret();
  const uri = buildTotpUri({
    secret,
    issuer: site.title || host,
    accountName: owner.username || host,
  });
  const qrSvg = renderTotpQrSvg(uri);
  const challengeId = await saveChallenge(runtime.db, "totp_setup", secret, 10);

  return c.json({ challengeId, secret, uri, qrSvg });
}

export async function handleTotpConfirmApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const body = (await c.req.json().catch(() => ({}))) as {
    challengeId?: string;
    code?: string;
  };

  if (!body.challengeId || !body.code) {
    return c.json({ error: "invalid_request", message: "Enter the 6-digit code from your authenticator app." }, 400);
  }

  const secret = await peekChallenge(runtime.db, body.challengeId, "totp_setup");
  if (!secret) {
    return c.json({ error: "expired", message: "Setup expired. Start two-factor setup again." }, 400);
  }

  const check = await verifyTotpCode(secret, body.code);
  if (!check.valid || check.step === undefined) {
    return c.json({ error: "invalid_code", message: "That code did not match. Check your device clock and try again." }, 400);
  }

  const recoveryCodes = generateRecoveryCodes(8);
  await consumeChallenge(runtime.db, body.challengeId, "totp_setup");
  await enableOwnerTotp(runtime.db, secret);
  await updateTotpLastStep(runtime.db, check.step);
  await replaceRecoveryCodes(runtime.db, recoveryCodes);

  return c.json({ ok: true, recoveryCodes });
}

export async function handleTotpRegenerateRecoveryCodesApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const owner = await getOwnerAuth(runtime.db);
  if (!owner.totpEnabled) {
    return c.json({ error: "totp_not_enabled", message: "Two-factor authentication is not enabled." }, 400);
  }

  const recoveryCodes = generateRecoveryCodes(8);
  await replaceRecoveryCodes(runtime.db, recoveryCodes);
  return c.json({ ok: true, recoveryCodes });
}

export async function handleTotpDisableApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  await disableOwnerTotp(runtime.db);
  return c.json({ ok: true });
}

// --- Emergency recovery & authenticated browser handoff ---

function sanitizeAdminReturnTo(raw: string | undefined): string {
  const safe = sanitizeRelativeReturnTo(raw, "/admin/settings#security");
  if (safe === "/admin" || safe.startsWith("/admin/")) {
    return safe;
  }
  return "/admin/settings#security";
}

function sanitizePasskeyCallback(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (!match) return undefined;
  const scheme = match[1]!.toLowerCase();
  if (["http", "https", "javascript", "data", "vbscript", "file"].includes(scheme)) {
    return undefined;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\/[a-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export async function handleAdminRecoverGet(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const host = new URL(site.url || origin).host;
  const token = c.req.query("token") ?? "";
  const errorMsg = c.req.query("error") ?? "";
  const rawReturnTo = c.req.query("returnTo");
  const returnTo = sanitizeAdminReturnTo(rawReturnTo);
  const isAppHandoff = Boolean(token && (c.req.query("handoff") === "1" || (rawReturnTo && returnTo !== "/admin/settings#security")));
  const heading = isAppHandoff ? "Sign in to your website" : "Recover admin access";
  const subtitle = isAppHandoff
    ? `Continue to <strong>${escapeHtml(host)}</strong> in this browser.`
    : `Use your one-time recovery token for <strong>${escapeHtml(host)}</strong> to sign in and update your passkeys, password or two-factor authentication.`;
  const buttonLabel = isAppHandoff ? "Continue" : "Continue to Security settings";

  const html = `<!doctype html>
<html lang="${escapeHtml(site.lang || "en")}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(heading)} | ${escapeHtml(site.title)}</title>
  <style>${ADMIN_CSS}
    body { min-height: 100dvh; display: grid; place-items: center; padding: 24px; }
    .login-card { width: min(410px, 100%); background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 28px 30px; }
    .login-card h1 { font-family: var(--font-serif); font-size: 1.4rem; font-weight: 600; margin: 0 0 6px; letter-spacing: -0.02em; }
    .login-sub { margin: 0 0 20px; color: var(--muted); font-size: 13.5px; line-height: 1.5; }
    .error { color: var(--danger); font-size: 13px; margin: 12px 0 0; }
  </style>
</head>
<body>
  <div class="login-card">
    <h1>${escapeHtml(heading)}</h1>
    <p class="login-sub">${subtitle}</p>
    <form method="post" action="/admin/recover">
      <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">
      ${
        token
          ? `<input type="hidden" name="token" value="${escapeHtml(token)}">`
          : `<div class="field">
               <label for="rec-token">Recovery token</label>
               <input id="rec-token" name="token" type="password" autocomplete="off" placeholder="Paste your recovery token" required>
             </div>`
      }
      <button class="btn btn-primary" style="width:100%" type="submit">${escapeHtml(buttonLabel)}</button>
    </form>
    ${errorMsg ? `<p class="error">${escapeHtml(errorMsg)}</p>` : ""}
  </div>
  ${token ? `<script>try{if(history&&history.replaceState){history.replaceState(null,'',window.location.pathname);}}catch(_){}</script>` : ""}
</body>
</html>`;

  return c.html(html);
}

export async function handleAdminRecoverPost(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  if (!isSameOriginRequest(c, true)) {
    return c.json({ error: "forbidden" }, 403);
  }
  const ipKey = `recover:${clientIp(c)}`;
  const rate = await checkAuthRateLimit(runtime.db, ipKey);
  if (!rate.allowed) {
    const msg = "Too many recovery attempts. Please wait a few minutes and try again.";
    return c.redirect(`/admin/recover?error=${encodeURIComponent(msg)}`);
  }

  const form = await c.req.parseBody();
  const token = String(form.token ?? "").trim();
  const returnTo = sanitizeAdminReturnTo(typeof form.returnTo === "string" ? form.returnTo : undefined);

  const ok = await consumeRecoveryToken(runtime.db, token, runtime.config.recoveryToken);
  if (!ok) {
    await recordAuthFailure(runtime.db, ipKey, Date.now(), 10);
    const msg = "This recovery token is invalid, expired or has already been used.";
    return c.redirect(`/admin/recover?error=${encodeURIComponent(msg)}`);
  }

  await Promise.all([
    clearAuthRateLimit(runtime.db, "login:owner"),
    clearAuthRateLimit(runtime.db, "totp:owner"),
    clearAuthRateLimit(runtime.db, ipKey),
    deleteAllSessions(runtime.db),
  ]);
  const sessionToken = await createSession(runtime.db);
  setSessionCookie(c, sessionToken);
  return c.redirect(returnTo);
}

export async function handleRecoveryClaimApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const ipKey = `recover_api:${clientIp(c)}`;
  const rate = await checkAuthRateLimit(runtime.db, ipKey);
  if (!rate.allowed) {
    return c.json(
      { error: "rate_limited", message: "Too many recovery attempts. Please wait a few minutes." },
      429
    );
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    token?: string;
    mintTokenName?: string;
  };

  let rawToken = body.token?.trim() ?? "";
  if (!rawToken) {
    const authHeader = c.req.header("authorization") ?? "";
    if (authHeader.startsWith("Bearer ")) {
      rawToken = authHeader.slice(7).trim();
    }
  }

  const ok = await consumeRecoveryToken(runtime.db, rawToken, runtime.config.recoveryToken);
  if (!ok) {
    await recordAuthFailure(runtime.db, ipKey, Date.now(), 10);
    return c.json(
      { error: "invalid_recovery_token", message: "Recovery token is invalid, expired or already used." },
      401
    );
  }

  await Promise.all([
    clearAuthRateLimit(runtime.db, "login:owner"),
    clearAuthRateLimit(runtime.db, "totp:owner"),
    clearAuthRateLimit(runtime.db, ipKey),
    deleteAllSessions(runtime.db),
  ]);

  let mintedToken: string | undefined;
  if (body.mintTokenName && body.mintTokenName.trim().length > 0) {
    const created = await createBearerToken(runtime.db, {
      name: body.mintTokenName.trim(),
      scopes: ["admin", "create", "update", "delete", "media"],
    });
    mintedToken = created.token;
  }

  const browserRecovery = await createRecoveryToken(runtime.db, {
    source: "admin",
    ttlMinutes: 10,
  });

  return c.json({
    ok: true,
    adminToken: mintedToken,
    browserRecoveryPath: `/admin/recover?token=${encodeURIComponent(browserRecovery.token)}`,
    expiresAt: browserRecovery.expiresAt,
  });
}

export async function handleAdminPasskeySetupGet(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const host = new URL(site.url || origin).host;
  const token = c.req.query("token") ?? "";
  const callback = sanitizePasskeyCallback(c.req.query("callback"));

  const html = `<!doctype html>
<html lang="${escapeHtml(site.lang || "en")}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Add a passkey | ${escapeHtml(site.title)}</title>
  <style>${ADMIN_CSS}
    body { min-height: 100dvh; display: grid; place-items: center; padding: 24px; }
    .login-card { width: min(410px, 100%); background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 28px 30px; }
    .login-card h1 { font-family: var(--font-serif); font-size: 1.4rem; font-weight: 600; margin: 0 0 8px; letter-spacing: -0.02em; }
    .login-sub { margin: 0 0 22px; color: var(--muted); font-size: 13.5px; line-height: 1.5; }
    .error { color: var(--danger); font-size: 13px; margin: 12px 0 0; }
    .ok { color: var(--ok); font-size: 13.5px; margin: 12px 0 0; }
  </style>
</head>
<body>
  <div class="login-card">
    <h1 id="pk-heading">Add a passkey</h1>
    <p class="login-sub" id="pk-sub">Create a passkey for <strong>${escapeHtml(host)}</strong> using Face ID, Touch ID or your device passkey manager.</p>
    <button class="btn btn-primary" id="pk-btn" style="width:100%" type="button">Add passkey</button>
    <p class="error" id="pk-err" style="display:none"></p>
    <p class="ok" id="pk-ok" style="display:none"></p>
  </div>
  <script>
    (function() {
      var token = ${jsonForHtmlScript(token)};
      var callbackUrl = ${jsonForHtmlScript(callback ?? "")};
      try { if (token && history && history.replaceState) { history.replaceState(null, '', window.location.pathname); } } catch (_) {}
      var btn = document.getElementById('pk-btn');
      var errEl = document.getElementById('pk-err');
      var okEl = document.getElementById('pk-ok');
      var headingEl = document.getElementById('pk-heading');
      var subEl = document.getElementById('pk-sub');

      function b64ToBuf(s) {
        var p = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4);
        var b = atob(p);
        var a = new Uint8Array(b.length);
        for (var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
        return a.buffer;
      }
      function bufToB64(buf) {
        var s = '';
        new Uint8Array(buf).forEach(function(b) { s += String.fromCharCode(b); });
        return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
      }
      function defaultLabel() {
        var ua = navigator.userAgent || '';
        if (/iPhone/i.test(ua)) return 'iPhone';
        if (/iPad/i.test(ua)) return 'iPad';
        if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
        return 'Passkey';
      }

      btn.addEventListener('click', async function() {
        errEl.style.display = 'none';
        errEl.textContent = '';
        if (!window.PublicKeyCredential) {
          errEl.textContent = 'Passkeys are not supported in this browser.';
          errEl.style.display = 'block';
          return;
        }
        btn.disabled = true;
        btn.textContent = 'Waiting for passkey...';
        try {
          var startRes = await fetch('/admin/passkey-setup/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: token })
          });
          var data = await startRes.json().catch(function() { return {}; });
          if (!startRes.ok) {
            throw new Error(data.message || 'This setup link has expired. Return to the app and try again.');
          }
          token = '';
          var opts = data.options;
          opts.challenge = b64ToBuf(opts.challenge);
          opts.user.id = b64ToBuf(opts.user.id);
          if (opts.excludeCredentials) {
            opts.excludeCredentials = opts.excludeCredentials.map(function(c) {
              return Object.assign({}, c, { id: b64ToBuf(c.id) });
            });
          }
          var cred = await navigator.credentials.create({ publicKey: opts });
          if (!cred) throw new Error('Passkey creation was cancelled.');
          var payload = {
            id: cred.id,
            rawId: bufToB64(cred.rawId),
            type: cred.type,
            response: {
              attestationObject: bufToB64(cred.response.attestationObject),
              clientDataJSON: bufToB64(cred.response.clientDataJSON),
              transports: typeof cred.response.getTransports === 'function' ? cred.response.getTransports() : []
            }
          };
          var verRes = await fetch('/auth/passkey/register/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ challengeId: data.challengeId, name: defaultLabel(), response: payload })
          });
          if (!verRes.ok) {
            var verErr = await verRes.json().catch(function() { return {}; });
            throw new Error(verErr.message || 'Could not save passkey.');
          }
          headingEl.textContent = 'Passkey added';
          subEl.textContent = 'You can now return to Inkstead.';
          btn.style.display = 'none';
          okEl.textContent = 'Passkey saved.';
          okEl.style.display = 'block';
          if (callbackUrl) {
            window.location.href = callbackUrl;
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Add passkey';
          var message = err && err.name === 'NotAllowedError'
            ? 'Passkey prompt was cancelled. Tap Add passkey to try again.'
            : ((err && err.message) || 'Could not add passkey.');
          errEl.textContent = message;
          errEl.style.display = 'block';
        }
      });
    })();
  </script>
</body>
</html>`;

  return c.html(html);
}

export async function handleAdminPasskeySetupStart(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAuth(c);
  if (auth && !hasScope(auth, "admin")) {
    return c.json({ error: "insufficient_scope", message: "Admin scope required." }, 403);
  }

  if (!auth) {
    const ipKey = `passkey_setup:${clientIp(c)}`;
    const rate = await checkAuthRateLimit(runtime.db, ipKey);
    if (!rate.allowed) {
      return c.json({ error: "rate_limited", message: "Too many attempts. Try again later." }, 429);
    }
    const body = (await c.req.json().catch(() => ({}))) as { token?: string };
    const token = body.token?.trim() ?? "";
    const ok = await consumeRecoveryToken(runtime.db, token, runtime.config.recoveryToken);
    if (!ok) {
      await recordAuthFailure(runtime.db, ipKey, Date.now(), 10);
      return c.json(
        { error: "invalid_token", message: "This setup link has expired. Return to the app and try again." },
        401
      );
    }
    await Promise.all([
      clearAuthRateLimit(runtime.db, "login:owner"),
      clearAuthRateLimit(runtime.db, "totp:owner"),
      clearAuthRateLimit(runtime.db, ipKey),
    ]);
    const sessionToken = await createSession(runtime.db);
    setSessionCookie(c, sessionToken);
  }

  return c.json(await createPasskeyRegistrationChallenge(c));
}

export async function handleAdminHandoffApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const body = (await c.req.json().catch(() => ({}))) as {
    returnTo?: string;
    intent?: string;
    callback?: string;
  };
  const handoff = await createRecoveryToken(runtime.db, {
    source: "admin",
    ttlMinutes: 10,
  });

  if (body.intent === "passkey") {
    const params = new URLSearchParams({ token: handoff.token });
    const safeCallback = sanitizePasskeyCallback(body.callback);
    if (safeCallback) {
      params.set("callback", safeCallback);
    }
    return c.json({
      ok: true,
      browserRecoveryPath: `/admin/passkey-setup?${params.toString()}`,
      expiresAt: handoff.expiresAt,
    });
  }

  const returnTo = body.returnTo ? sanitizeAdminReturnTo(body.returnTo) : undefined;
  const params = new URLSearchParams({ token: handoff.token, handoff: "1" });
  if (returnTo && returnTo !== "/admin/settings#security") {
    params.set("returnTo", returnTo);
  }
  return c.json({
    ok: true,
    browserRecoveryPath: `/admin/recover?${params.toString()}`,
    expiresAt: handoff.expiresAt,
  });
}
