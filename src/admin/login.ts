import type { AppContext } from "../core/context.js";
import { getSiteSettings } from "../db/site.js";
import { getOwnerAuth, listPasskeys, peekChallenge } from "../db/auth.js";
import { resolveAuth } from "../auth/middleware.js";
import { ADMIN_CSS } from "./styles.js";
import { escapeHtml } from "./shell.js";
import { jsonForHtmlScript, sanitizeReturnTo } from "../content/safe-html.js";

export async function handleAdminLoginPage(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAuth(c);
  const safeReturnTo = sanitizeReturnTo(c.req.query("returnTo"), "/admin");
  if (auth) {
    return c.redirect(safeReturnTo);
  }

  const origin = new URL(c.req.url).origin;
  const totpChallengeId = c.req.query("totp") ?? "";
  const queryError = c.req.query("error") ?? "";

  const [site, passkeys, owner, pendingTotp] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listPasskeys(runtime.db),
    getOwnerAuth(runtime.db),
    totpChallengeId ? peekChallenge(runtime.db, totpChallengeId, "totp_login") : Promise.resolve(null),
  ]);

  const host = new URL(site.url || origin).host;
  const hasPasskey = passkeys.length > 0;
  const hasPassword = Boolean(owner.passwordHash);
  const showTotpStep = Boolean(totpChallengeId && pendingTotp && owner.totpEnabled);
  const showTokenFallback = !hasPasskey && !hasPassword;

  let bodyHtml = "";
  if (showTotpStep) {
    bodyHtml = `
      <form method="post" action="/auth/password/totp" id="totp-form">
        <input type="hidden" name="challengeId" value="${escapeHtml(totpChallengeId)}">
        <input type="hidden" name="returnTo" value="${escapeHtml(safeReturnTo)}">
        <div class="field">
          <label for="totp-code">Authenticator or recovery code</label>
          <input id="totp-code" name="code" type="text" inputmode="text" autocomplete="one-time-code" placeholder="123456 or ABCD-EFGH" required autofocus>
        </div>
        <button class="btn btn-primary" style="width:100%" type="submit">Verify and sign in</button>
      </form>
      <p class="hint" style="margin-top:14px"><a href="/admin/login?returnTo=${encodeURIComponent(safeReturnTo)}">Back to sign in</a></p>
    `;
  } else {
    const passkeyBlock = hasPasskey
      ? `<button id="passkey-btn" class="btn btn-primary" style="width:100%" type="button">Sign in with Passkey</button>`
      : "";

    const passwordBlock = hasPassword
      ? `${hasPasskey ? `<div class="divider">or sign in with password</div>` : ""}
         <form method="post" action="/auth/password/login" id="password-form">
           <input type="hidden" name="returnTo" value="${escapeHtml(safeReturnTo)}">
           <div class="field">
             <label for="username">Username</label>
             <input id="username" name="username" type="text" autocomplete="username" required>
           </div>
           <div class="field">
             <label for="password">Password</label>
             <input id="password" name="password" type="password" autocomplete="current-password" required>
           </div>
           <button class="btn ${hasPasskey ? "" : "btn-primary"}" style="width:100%" type="submit">Sign in</button>
         </form>`
      : "";

    const tokenBlock = showTokenFallback
      ? `<form method="post" action="/auth/session">
           <input type="hidden" name="returnTo" value="${escapeHtml(safeReturnTo)}">
           <div class="field">
             <label for="token">Setup or admin token</label>
             <input id="token" name="token" type="password" autocomplete="off" placeholder="Paste your initial setup token" required>
           </div>
           <button class="btn btn-primary" style="width:100%" type="submit">Continue</button>
         </form>`
      : "";

    bodyHtml = `${passkeyBlock}${passwordBlock}${tokenBlock}`;
  }

  const html = `<!doctype html>
<html lang="${escapeHtml(site.lang || "en")}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sign in | ${escapeHtml(site.title)}</title>
  <style>${ADMIN_CSS}
    body { min-height: 100dvh; display: grid; place-items: center; padding: 24px; }
    .login-card { width: min(390px, 100%); background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 28px 30px; }
    .login-card h1 { font-family: var(--font-serif); font-size: 1.4rem; font-weight: 600; margin: 0 0 4px; letter-spacing: -0.02em; }
    .login-sub { margin: 0 0 22px; color: var(--muted); font-size: 13.5px; }
    .divider { display: flex; align-items: center; gap: 10px; margin: 18px 0; color: var(--soft); font-size: 12px; }
    .divider::before, .divider::after { content: ""; flex: 1; border-top: 1px solid var(--line); }
    .error { color: var(--danger); font-size: 13px; margin: 12px 0 0; min-height: 1.2em; }
  </style>
</head>
<body>
  <div class="login-card">
    <h1>${showTotpStep ? "Two-factor verification" : `Sign in to ${escapeHtml(host)}`}</h1>
    <p class="login-sub">${escapeHtml(site.title)}</p>
    ${bodyHtml}
    <p id="err" class="error">${escapeHtml(queryError)}</p>
  </div>
  ${
    hasPasskey && !showTotpStep
      ? `<script>
    function b64ToBuf(s){const p=s.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-s.length%4)%4);const b=atob(p);const a=new Uint8Array(b.length);for(let i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return a.buffer;}
    function bufToB64(buf){let s='';new Uint8Array(buf).forEach(b=>s+=String.fromCharCode(b));return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');}
    const button = document.getElementById('passkey-btn');
    button.addEventListener('click', async () => {
      button.disabled = true;
      const err = document.getElementById('err'); err.textContent = '';
      try {
        const res = await fetch('/auth/passkey/login/options', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || 'Could not start passkey sign-in.');
        const opts = data.options;
        opts.challenge = b64ToBuf(opts.challenge);
        if (opts.allowCredentials) opts.allowCredentials = opts.allowCredentials.map(c => ({ ...c, id: b64ToBuf(c.id) }));
        const cred = await navigator.credentials.get({ publicKey: opts });
        const id = bufToB64(cred.rawId);
        const payload = {
          id, rawId: id, type: cred.type,
          response: {
            authenticatorData: bufToB64(cred.response.authenticatorData),
            clientDataJSON: bufToB64(cred.response.clientDataJSON),
            signature: bufToB64(cred.response.signature),
            userHandle: cred.response.userHandle ? bufToB64(cred.response.userHandle) : null
          }
        };
        const verify = await fetch('/auth/passkey/login/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ challengeId: data.challengeId, response: payload })
        });
        if (!verify.ok) {
          const { error } = await verify.json().catch(() => ({}));
          if (error === 'invalid_challenge') throw new Error('This sign-in request expired or was already used. Try again.');
          if (error === 'user_verification_required') throw new Error('Your device did not confirm your identity. Try again with Touch ID, Face ID or your device PIN.');
          if (error === 'unknown_credential') throw new Error('This passkey is not registered here. Choose another passkey for this site.');
          if (error === 'passkey_origin_mismatch') throw new Error('Open the sign-in page directly at ' + ${jsonForHtmlScript(host)} + ' and try again.');
          if (verify.status >= 500) throw new Error('The server could not complete sign-in. Try again later.');
          throw new Error('Could not verify this passkey. Try again and confirm on your device, or use another sign-in method.');
        }
        window.location.href = ${jsonForHtmlScript(safeReturnTo)};
      } catch (e) { err.textContent = e.message || String(e); }
      finally { button.disabled = false; }
    });
  </script>`
      : ""
  }
</body>
</html>`;

  return c.html(html);
}
