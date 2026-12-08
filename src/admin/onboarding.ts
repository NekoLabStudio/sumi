import type { AppContext } from "../core/context.js";
import { getSiteSettings, isFreeSubdomainUrl, resolveActivityPubHandleDomain, resolvePdsHandle } from "../db/site.js";
import { getOwnerAuth, listPasskeys } from "../db/auth.js";
import { listAllThemes } from "../themes/registry.js";
import { resolveAdminAuth } from "../auth/middleware.js";
import { ADMIN_CSS } from "./styles.js";
import { escapeHtml, PASSKEY_CLIENT_HELPERS, renderThemePreviewMarkup } from "./shell.js";
import { jsonForHtmlScript } from "../content/safe-html.js";

const ACCENT_PRESETS = [
  { name: "Terracotta", hex: "#9a3b26" },
  { name: "Slate", hex: "#2b5b84" },
  { name: "Forest", hex: "#2f6b4f" },
  { name: "Plum", hex: "#6c3d72" },
  { name: "Ochre", hex: "#a66a1e" },
  { name: "Charcoal", hex: "#2c2c2c" },
];

export async function handleAdminOnboarding(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAdminAuth(c);
  if (!auth) {
    return c.redirect("/admin/login?returnTo=/admin/setup");
  }

  const reqUrl = new URL(c.req.url);
  const origin = reqUrl.origin;
  const canUsePasskeys =
    reqUrl.protocol === "https:" || reqUrl.hostname === "localhost" || reqUrl.hostname === "127.0.0.1";
  const [site, themes, passkeys, owner] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listAllThemes(runtime.db),
    listPasskeys(runtime.db),
    getOwnerAuth(runtime.db),
  ]);
  const defaultAuthTab = canUsePasskeys && !owner.passwordHash ? "passkey" : "password";
  const suggestedUsername =
    owner.username ||
    (site.activitypubConfig.handle && site.activitypubConfig.handle !== "owner"
      ? site.activitypubConfig.handle
      : (site.author || site.title).toLowerCase().replace(/[^a-z0-9._-]+/g, "")) ||
    "owner";

  const currentHost = resolveActivityPubHandleDomain(site, origin) || new URL(site.url || origin).hostname;
  const defaultPdsHandle = resolvePdsHandle(site, origin) || currentHost;
  const onFreeSubdomain = isFreeSubdomainUrl(site.url || origin);
  const apBlockedByFreeSubdomain = onFreeSubdomain && !site.features.activitypub;
  const pdsBlockedByFreeSubdomain = onFreeSubdomain && !site.features.atprotoPds;
  const accentColor = String(site.themeSettings.accentColor ?? "#9a3b26");

  const themeCards = themes
    .map((t) => {
      const selected = t.id === site.themeId ? " is-selected" : "";
      return `<button type="button" class="theme-card${selected}" data-theme-id="${escapeHtml(t.id)}">
        ${renderThemePreviewMarkup(t.id, site.title, accentColor, "data-preview-title")}
        <div class="theme-card-meta">
          <div class="theme-card-name">${escapeHtml(t.name)}</div>
          <div class="theme-card-desc">${escapeHtml(t.manifest.description ?? "")}</div>
        </div>
      </button>`;
    })
    .join("");

  const swatchesHtml = ACCENT_PRESETS.map((p) => {
    const active = p.hex.toLowerCase() === accentColor.toLowerCase();
    return `<button type="button" class="swatch-btn${active ? " is-active" : ""}" data-swatch="${p.hex}" title="${p.name}" style="width:28px;height:28px;border-radius:50%;border:2px solid ${active ? "var(--text)" : "transparent"};background:${p.hex};cursor:pointer;padding:0"></button>`;
  }).join("");

  const html = `<!doctype html>
<html lang="${escapeHtml(site.lang || "en")}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Set up ${escapeHtml(site.title)}</title>
  <style>${ADMIN_CSS}</style>
</head>
<body>
  <div class="onboard-wrap">
    <div class="onboard-card">
      <div class="step-dots" aria-label="Setup progress">
        <span class="step-dot is-active" data-dot="0"></span>
        <span class="step-dot" data-dot="1"></span>
        <span class="step-dot" data-dot="2"></span>
        <span class="step-dot" data-dot="3"></span>
        <span id="step-label" style="margin-left:auto">Step 1 of 4</span>
      </div>

      <form id="onboard-form">
        <!-- Step 1: Site identity -->
        <section class="step-pane is-active" data-step="0">
          <h1 class="onboard-title">Name your site</h1>
          <div class="field">
            <label for="ob-title">Site name</label>
            <input id="ob-title" name="title" type="text" value="${escapeHtml(site.title)}" required>
          </div>
          <div class="field">
            <label for="ob-description">About (optional)</label>
            <input id="ob-description" name="description" type="text" value="${escapeHtml(site.description ?? "")}" placeholder="Notes, essays and photographs.">
          </div>
          <p class="hint" style="margin-top:16px">Moving from Sumi v2? <a href="/admin/settings#import">Import an existing site</a>.</p>
        </section>

        <!-- Step 2: Theme & accent -->
        <section class="step-pane" data-step="1">
          <h1 class="onboard-title">Choose a theme</h1>
          <input type="hidden" id="ob-theme-id" name="themeId" value="${escapeHtml(site.themeId)}">
          <div class="theme-grid" id="ob-theme-grid">${themeCards}</div>
          <div class="field" style="margin-top:18px">
            <label for="ob-accent">Accent colour</label>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
              ${swatchesHtml}
              <input id="ob-accent" name="accentColor" type="color" value="${escapeHtml(accentColor)}" title="Custom colour" style="width:34px;height:28px;padding:2px;cursor:pointer">
            </div>
          </div>
        </section>

        <!-- Step 3: Sign-in method -->
        <section class="step-pane" data-step="2">
          <h1 class="onboard-title">Choose how you sign in</h1>
          <p class="muted" style="margin:0 0 16px">Pick a passkey or a username and password. You can add, combine or switch methods later in Settings.</p>
          <div style="display:flex;gap:8px;margin-bottom:18px">
            <button type="button" class="btn ${defaultAuthTab === "passkey" ? "btn-primary" : ""}" id="ob-auth-tab-passkey" data-auth-tab="passkey">Passkey</button>
            <button type="button" class="btn ${defaultAuthTab === "password" ? "btn-primary" : ""}" id="ob-auth-tab-password" data-auth-tab="password">Username &amp; password</button>
          </div>

          <div id="ob-auth-panel-passkey" style="display:${defaultAuthTab === "passkey" ? "block" : "none"}">
            ${
              !canUsePasskeys
                ? `<p class="hint" style="margin:0 0 14px;color:var(--danger)">Passkeys require HTTPS or localhost. Use username and password for now, then add a passkey once HTTPS is configured.</p>`
                : `<p class="muted" style="margin:0 0 14px">Sign in with Touch ID, Face ID or your password manager with no password to remember.</p>`
            }
            <div class="field">
              <label for="ob-passkey-name">Device label</label>
              <input id="ob-passkey-name" type="text" value="This device" placeholder="MacBook, iPhone, 1Password...">
            </div>
            <div style="display:flex;align-items:center;gap:12px">
              <button type="button" class="btn btn-primary" id="ob-passkey-btn"${canUsePasskeys ? "" : " disabled"}>Register passkey</button>
              <span id="ob-passkey-status" class="muted">${passkeys.length > 0 ? `${passkeys.length} passkey${passkeys.length === 1 ? "" : "s"} already registered.` : ""}</span>
            </div>
          </div>

          <div id="ob-auth-panel-password" style="display:${defaultAuthTab === "password" ? "block" : "none"}">
            <div class="field">
              <label for="ob-username">Username</label>
              <input id="ob-username" type="text" autocomplete="username" value="${escapeHtml(suggestedUsername)}" placeholder="owner">
            </div>
            <div class="field-row">
              <div class="field">
                <label for="ob-password">Password (at least 10 characters)</label>
                <input id="ob-password" type="password" autocomplete="new-password" minlength="10">
              </div>
              <div class="field">
                <label for="ob-password-confirm">Confirm password</label>
                <input id="ob-password-confirm" type="password" autocomplete="new-password" minlength="10">
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
              <button type="button" class="btn btn-primary" id="ob-password-btn">Save password</button>
              <span id="ob-password-status" class="muted">${owner.passwordHash ? `Password set for ${escapeHtml(owner.username ?? "owner")}.` : ""}</span>
            </div>

            <div id="ob-totp-wrap" style="margin-top:18px;padding-top:16px;border-top:1px solid var(--line);display:${owner.passwordHash && !owner.totpEnabled ? "block" : "none"}">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
                <div>
                  <div class="toggle-title">Two-factor authentication (optional)</div>
                  <div class="toggle-desc">Protect password sign-in with an authenticator app.</div>
                </div>
                <button type="button" class="btn btn-sm" id="ob-totp-start">Set up 2FA</button>
              </div>
              <div id="ob-totp-setup" style="display:none;margin-top:14px">
                <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap">
                  <div id="ob-totp-qr" style="width:140px;height:140px;background:#fff;padding:8px;border-radius:8px"></div>
                  <div style="flex:1;min-width:200px">
                    <div class="hint" style="margin:0 0 8px">Scan with your authenticator app or enter this key:</div>
                    <div class="code-box" style="margin-bottom:10px"><span id="ob-totp-secret" class="mono"></span></div>
                    <div style="display:flex;gap:8px">
                      <input id="ob-totp-code" type="text" inputmode="numeric" placeholder="6-digit code" style="max-width:160px">
                      <button type="button" class="btn btn-primary btn-sm" id="ob-totp-confirm">Verify</button>
                    </div>
                  </div>
                </div>
                <div id="ob-totp-msg" class="hint" style="margin-top:8px"></div>
              </div>
              <div id="ob-totp-codes" style="display:none;margin-top:12px">
                <div class="hint" style="margin-bottom:6px">Save these one-time recovery codes somewhere safe:</div>
                <pre id="ob-totp-codes-list" class="code-box" style="white-space:pre-wrap;font-family:var(--font-mono);font-size:12.5px"></pre>
              </div>
            </div>
          </div>

          <p class="hint" style="margin-top:16px">You can skip this step and configure sign-in later in Settings.</p>
        </section>

        <!-- Step 4: Connect the wider web -->
        <section class="step-pane" data-step="3">
          <h1 class="onboard-title">Connect the wider web</h1>
          <p class="muted" style="margin:0 0 16px">Turn on anything you want now, or leave these off and connect social accounts later in Social.</p>
          <div>
            <div class="toggle-row">
              <div>
                <div class="toggle-title">Fediverse</div>
                <div class="toggle-desc">${
                  apBlockedByFreeSubdomain
                    ? "Requires a custom domain. Connect your own domain first, then turn this on in Social."
                    : "Let people follow your website from Mastodon and the rest of the Fediverse."
                }</div>
              </div>
              <input class="switch" type="checkbox" id="ob-ap" name="feat_activitypub"${site.features.activitypub ? " checked" : ""}${apBlockedByFreeSubdomain ? " disabled" : ""}>
            </div>
            <div class="sub-config" id="ob-ap-config" style="display:${site.features.activitypub ? "block" : "none"}">
              <div class="field">
                <label for="ob-ap-handle">Your handle</label>
                <input id="ob-ap-handle" name="apHandle" type="text" value="${escapeHtml(site.activitypubConfig.handle || suggestedUsername)}" placeholder="you">
                <div class="hint" id="ob-ap-preview"></div>
              </div>
            </div>

            <div class="toggle-row">
              <div>
                <div class="toggle-title">Atmosphere</div>
                <div class="toggle-desc">${
                  pdsBlockedByFreeSubdomain
                    ? "Requires a custom domain. Connect your own domain first, then turn this on in Social."
                    : "Host your own account for Bluesky and the Atmosphere ecosystem under your own domain."
                }</div>
              </div>
              <input class="switch" type="checkbox" id="ob-pds" name="feat_atprotoPds"${site.features.atprotoPds ? " checked" : ""}${pdsBlockedByFreeSubdomain ? " disabled" : ""}>
            </div>
            <div class="sub-config" id="ob-pds-config" style="display:${site.features.atprotoPds ? "block" : "none"}">
              <div class="hint" style="margin:0">Your Atmosphere handle will be <strong>@${escapeHtml(defaultPdsHandle)}</strong>.</div>
            </div>

            <div class="toggle-row" style="border-bottom:0">
              <div>
                <div class="toggle-title">Replies from other sites</div>
                <div class="toggle-desc">Notify linked sites when you publish and accept verified replies back.</div>
              </div>
              <input class="switch" type="checkbox" id="ob-wm" name="feat_webmentions"${site.features.webmentions ? " checked" : ""}>
            </div>
          </div>
        </section>

        <div class="onboard-foot">
          <button type="button" class="btn btn-ghost" id="ob-back" style="visibility:hidden">Back</button>
          <div style="display:flex;gap:8px;align-items:center">
            <button type="button" class="btn btn-ghost" id="ob-skip">Skip</button>
            <button type="button" class="btn btn-primary" id="ob-next">Continue</button>
            <button type="submit" class="btn btn-primary" id="ob-finish" style="display:none">Finish setup</button>
          </div>
        </div>
      </form>
    </div>
  </div>

  <div class="toast" id="sumi-toast" role="status" aria-live="polite"></div>
  <script>
    ${PASSKEY_CLIENT_HELPERS}
    const panes = Array.from(document.querySelectorAll('.step-pane'));
    const dots = Array.from(document.querySelectorAll('.step-dot'));
    const stepLabel = document.getElementById('step-label');
    const backBtn = document.getElementById('ob-back');
    const nextBtn = document.getElementById('ob-next');
    const finishBtn = document.getElementById('ob-finish');
    const skipBtn = document.getElementById('ob-skip');
    let step = 0;

    function renderStep() {
      panes.forEach((p, i) => p.classList.toggle('is-active', i === step));
      dots.forEach((d, i) => {
        d.classList.toggle('is-active', i === step);
        d.classList.toggle('is-done', i < step);
      });
      stepLabel.textContent = 'Step ' + (step + 1) + ' of ' + panes.length;
      backBtn.style.visibility = step === 0 ? 'hidden' : 'visible';
      nextBtn.style.display = step < panes.length - 1 ? '' : 'none';
      finishBtn.style.display = step === panes.length - 1 ? '' : 'none';
    }

    backBtn.addEventListener('click', () => { if (step > 0) { step--; renderStep(); } });
    nextBtn.addEventListener('click', () => {
      if (step === 0) {
        const titleEl = document.getElementById('ob-title');
        const authorEl = document.getElementById('ob-author');
        if (titleEl && !titleEl.reportValidity()) return;
        if (authorEl && !authorEl.reportValidity()) return;
        document.querySelectorAll('[data-preview-title]').forEach(el => { el.textContent = (titleEl && titleEl.value) || 'My Site'; });
      }
      if (step < panes.length - 1) { step++; renderStep(); }
    });

    // Theme picker & live accent swatches
    function setAccent(hex) {
      document.getElementById('ob-accent').value = hex;
      document.querySelectorAll('.theme-preview').forEach(p => p.style.setProperty('--preview-accent', hex));
      document.querySelectorAll('.swatch-btn').forEach(s => {
        s.style.borderColor = s.dataset.swatch.toLowerCase() === hex.toLowerCase() ? 'var(--text)' : 'transparent';
      });
    }
    document.querySelectorAll('#ob-theme-grid .theme-card').forEach(card => {
      card.addEventListener('click', () => {
        document.querySelectorAll('#ob-theme-grid .theme-card').forEach(c => c.classList.remove('is-selected'));
        card.classList.add('is-selected');
        document.getElementById('ob-theme-id').value = card.dataset.themeId;
      });
    });
    document.querySelectorAll('.swatch-btn').forEach(btn => {
      btn.addEventListener('click', () => setAccent(btn.dataset.swatch));
    });
    document.getElementById('ob-accent').addEventListener('input', (e) => setAccent(e.target.value));

    // Sign-in method tabs (Passkey vs Username & password)
    document.querySelectorAll('[data-auth-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        const chosen = btn.dataset.authTab;
        document.getElementById('ob-auth-tab-passkey').classList.toggle('btn-primary', chosen === 'passkey');
        document.getElementById('ob-auth-tab-password').classList.toggle('btn-primary', chosen === 'password');
        document.getElementById('ob-auth-panel-passkey').style.display = chosen === 'passkey' ? 'block' : 'none';
        document.getElementById('ob-auth-panel-password').style.display = chosen === 'password' ? 'block' : 'none';
      });
    });

    // Passkey registration
    document.getElementById('ob-passkey-btn').addEventListener('click', async () => {
      const status = document.getElementById('ob-passkey-status');
      status.textContent = 'Waiting for device...';
      try {
        await registerSumiPasskey(document.getElementById('ob-passkey-name').value.trim() || 'Passkey');
        status.textContent = 'Passkey added.';
      } catch (err) {
        status.textContent = err.message || 'Could not register passkey.';
      }
    });

    // Password setup & optional 2FA
    document.getElementById('ob-password-btn').addEventListener('click', async () => {
      const status = document.getElementById('ob-password-status');
      const username = document.getElementById('ob-username').value.trim();
      const password = document.getElementById('ob-password').value;
      const confirm = document.getElementById('ob-password-confirm').value;
      if (!username) { status.textContent = 'Enter a username.'; return; }
      if (password.length < 10) { status.textContent = 'Password must be at least 10 characters.'; return; }
      if (password !== confirm) { status.textContent = 'Passwords do not match.'; return; }
      status.textContent = 'Saving...';
      const res = await fetch('/api/v1/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        status.textContent = 'Password saved for ' + username + '.';
        document.getElementById('ob-password').value = '';
        document.getElementById('ob-password-confirm').value = '';
        document.getElementById('ob-totp-wrap').style.display = 'block';
      } else {
        status.textContent = data.message || 'Could not save password.';
      }
    });

    let obTotpChallengeId = null;
    document.getElementById('ob-totp-start').addEventListener('click', async () => {
      const res = await fetch('/api/v1/auth/totp/setup', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        document.getElementById('ob-password-status').textContent = data.message || 'Could not start 2FA setup.';
        return;
      }
      obTotpChallengeId = data.challengeId;
      document.getElementById('ob-totp-qr').innerHTML = data.qrSvg;
      document.getElementById('ob-totp-secret').textContent = data.secret;
      document.getElementById('ob-totp-setup').style.display = 'block';
    });

    document.getElementById('ob-totp-confirm').addEventListener('click', async () => {
      const msg = document.getElementById('ob-totp-msg');
      const code = document.getElementById('ob-totp-code').value.trim();
      const res = await fetch('/api/v1/auth/totp/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challengeId: obTotpChallengeId, code })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        document.getElementById('ob-totp-setup').style.display = 'none';
        document.getElementById('ob-totp-start').style.display = 'none';
        document.getElementById('ob-totp-codes-list').textContent = (data.recoveryCodes || []).join('\\n');
        document.getElementById('ob-totp-codes').style.display = 'block';
        msg.textContent = '';
      } else {
        msg.textContent = data.message || 'Code did not match.';
      }
    });

    function bindToggle(checkboxId, panelId) {
      const cb = document.getElementById(checkboxId);
      const panel = document.getElementById(panelId);
      cb.addEventListener('change', () => { panel.style.display = cb.checked ? 'block' : 'none'; });
    }
    bindToggle('ob-ap', 'ob-ap-config');
    bindToggle('ob-pds', 'ob-pds-config');

    function updateApPreview() {
      const handle = (document.getElementById('ob-ap-handle').value || 'owner').trim().toLowerCase();
      const siteHost = ${jsonForHtmlScript(currentHost)};
      document.getElementById('ob-ap-preview').textContent = 'People can follow you as @' + handle + '@' + siteHost;
    }
    document.getElementById('ob-ap-handle').addEventListener('input', updateApPreview);
    updateApPreview();

    skipBtn.addEventListener('click', async () => {
      await fetch('/api/v1/onboarding/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      window.location.href = '/admin';
    });

    document.getElementById('onboard-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      finishBtn.disabled = true;
      finishBtn.textContent = 'Saving...';
      const f = e.target;
      const res = await fetch('/api/v1/onboarding/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: f.title.value.trim(),
          description: f.description.value.trim() || null,
          themeId: f.themeId.value,
          themeSettings: { accentColor: f.accentColor.value },
          features: {
            activitypub: f.feat_activitypub.checked,
            atprotoPds: f.feat_atprotoPds.checked,
            webmentions: f.feat_webmentions.checked
          },
          activitypubConfig: {
            handle: f.apHandle.value.trim() || 'owner'
          },
          pdsConfig: {
            handle: ${jsonForHtmlScript(defaultPdsHandle)},
            publishBskyPost: true,
            publishStandardDocument: true
          }
        })
      });
      if (res.ok) {
        window.location.href = '/admin';
      } else {
        finishBtn.disabled = false;
        finishBtn.textContent = 'Finish setup';
      }
    });
  </script>
</body>
</html>`;

  return c.html(html);
}
