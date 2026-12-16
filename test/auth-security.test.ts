import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateTotpCode } from "../src/auth/totp.js";
import { createTestHarness, type TestHarness } from "./setup.js";

function extractSessionCookie(res: Response): string {
  const header = res.headers.get("set-cookie") ?? "";
  const match = header.match(/sumi_session=[^;]+/);
  return match ? match[0] : "";
}

describe("Composable owner auth: password, TOTP 2FA, rate limits and emergency recovery", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("advertises sumi_runtime in IndieAuth metadata", async () => {
    const res = await h.request("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { sumi_runtime: string };
    expect(["cloudflare", "standalone"]).toContain(meta.sumi_runtime);
  });

  it("sets up username + password, hides raw token login, enforces last-method guard and rate limits", async () => {
    // Initially /admin/login shows the setup token form.
    const initialLogin = await (await h.request("/admin/login")).text();
    expect(initialLogin).toContain('name="token"');

    // Password too short is rejected.
    const shortRes = await h.request("/api/v1/auth/password", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ username: "writer", password: "short" }),
    });
    expect(shortRes.status).toBe(400);

    // Valid username + password succeeds.
    const setRes = await h.request("/api/v1/auth/password", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ username: "Writer", password: "correct-horse-battery" }),
    });
    expect(setRes.status).toBe(200);

    // Removing the only sign-in method (no passkeys registered) is blocked.
    const removeBlocked = await h.request("/api/v1/auth/password", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(removeBlocked.status).toBe(400);

    // /admin/login now renders username + password and hides raw token paste.
    const pwLoginPage = await (await h.request("/admin/login")).text();
    expect(pwLoginPage).toContain('name="username"');
    expect(pwLoginPage).toContain('name="password"');
    expect(pwLoginPage).not.toContain('name="token"');

    // Case-insensitive username login succeeds and issues a valid session cookie.
    const loginRes = await h.request("/auth/password/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "writer",
        password: "correct-horse-battery",
        returnTo: "/auth/authorize?client_id=https://client.example.org/",
      }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { ok: boolean; returnTo: string };
    expect(loginBody.ok).toBe(true);
    expect(loginBody.returnTo).toBe("/auth/authorize?client_id=https://client.example.org/");
    const cookie = extractSessionCookie(loginRes);
    expect(cookie).toContain("sumi_session=");

    // Session cookie accesses /admin/settings#security.
    const settingsRes = await h.request("/admin/settings", { headers: { cookie } });
    expect(settingsRes.status).toBe(200);

    // 10 failed password attempts from the same IP trigger a 429 lockout.
    for (let i = 0; i < 10; i++) {
      const bad = await h.request("/auth/password/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "writer", password: "wrong-password-123" }),
      });
      expect(bad.status).toBe(401);
    }
    const locked = await h.request("/auth/password/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "writer", password: "correct-horse-battery" }),
    });
    expect(locked.status).toBe(429);
  });

  it("counts concurrent sign-in attempts against the limit before verifying them", async () => {
    const setRes = await h.request("/api/v1/auth/password", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ username: "writer", password: "correct-horse-battery" }),
    });
    expect(setRes.status).toBe(200);

    const statuses = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        h
          .request("/auth/password/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username: "writer", password: `wrong-password-${i}` }),
          })
          .then((res) => res.status)
      )
    );
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
  });

  it("answers malformed JSON bodies with 400 rather than a server error", async () => {
    for (const path of ["/auth/passkey/login/verify", "/auth/token"]) {
      const res = await h.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      });
      expect(res.status, path).toBe(400);
    }
  });

  it("returns to the Google Drive callback after sign-in so the connection completes", async () => {
    const res = await h.request("/admin/settings/oauth/gdrive/callback?code=abc&state=xyz", { redirect: "manual" });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!, "https://example.test");
    expect(location.pathname).toBe("/admin/login");
    expect(location.searchParams.get("returnTo")).toBe("/admin/settings/oauth/gdrive/callback?code=abc&state=xyz");
  });

  it("enables TOTP 2FA, threads IndieAuth returnTo, blocks TOTP replay and supports single-use recovery codes", async () => {
    await h.request("/api/v1/auth/password", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ username: "writer", password: "correct-horse-battery" }),
    });

    // Start TOTP setup.
    const setupRes = await h.request("/api/v1/auth/totp/setup", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as {
      challengeId: string;
      secret: string;
      uri: string;
      qrSvg: string;
    };
    expect(setup.uri).toContain("otpauth://totp/");
    expect(setup.qrSvg).toContain("<svg");

    // Confirm with valid 6-digit code.
    const firstCode = await generateTotpCode(setup.secret);
    const confirmRes = await h.request("/api/v1/auth/totp/confirm", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ challengeId: setup.challengeId, code: firstCode }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmed = (await confirmRes.json()) as { ok: boolean; recoveryCodes: string[] };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.recoveryCodes).toHaveLength(8);

    // Step 1 of login requires TOTP and preserves IndieAuth returnTo.
    const indieReturn = "/auth/authorize?client_id=https://client.example.org/&state=abc";
    const step1 = await h.request("/auth/password/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "writer", password: "correct-horse-battery", returnTo: indieReturn }),
    });
    expect(step1.status).toBe(200);
    const step1Body = (await step1.json()) as { ok: boolean; requiresTotp: boolean; challengeId: string };
    expect(step1Body.ok).toBe(false);
    expect(step1Body.requiresTotp).toBe(true);

    // Replaying the exact same TOTP code used during confirmation is rejected.
    const replayRes = await h.request("/auth/password/totp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId: step1Body.challengeId, code: firstCode }),
    });
    expect(replayRes.status).toBe(401);

    // Using one of the 8 recovery codes succeeds and burns that code.
    const recoveryCode = confirmed.recoveryCodes[0]!;
    const step2 = await h.request("/auth/password/totp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId: step1Body.challengeId, code: recoveryCode }),
    });
    expect(step2.status).toBe(200);
    const step2Body = (await step2.json()) as { ok: boolean; returnTo: string; usedRecoveryCode: boolean };
    expect(step2Body.ok).toBe(true);
    expect(step2Body.usedRecoveryCode).toBe(true);
    expect(step2Body.returnTo).toBe(indieReturn);
    expect(extractSessionCookie(step2)).toContain("sumi_session=");

    // Security status reports 7 recovery codes remaining.
    const sec = (await (
      await h.request("/api/v1/auth/security", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { totpEnabled: boolean; remainingRecoveryCodes: number };
    expect(sec.totpEnabled).toBe(true);
    expect(sec.remainingRecoveryCodes).toBe(7);

    // Reusing the burned recovery code fails.
    const step1Again = (await (
      await h.request("/auth/password/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "writer", password: "correct-horse-battery" }),
      })
    ).json()) as { challengeId: string };
    const reused = await h.request("/auth/password/totp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId: step1Again.challengeId, code: recoveryCode }),
    });
    expect(reused.status).toBe(401);

    // Disabling 2FA clears totpEnabled and recovery codes.
    const disableRes = await h.request("/api/v1/auth/totp", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(disableRes.status).toBe(200);
    const secAfter = (await (
      await h.request("/api/v1/auth/security", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { totpEnabled: boolean; remainingRecoveryCodes: number };
    expect(secAfter.totpEnabled).toBe(false);
    expect(secAfter.remainingRecoveryCodes).toBe(0);
  });

  it("supports single-use admin handoff and emergency recovery claim without burning tokens on GET", async () => {
    // Authenticated admin client mints a single-use browser recovery handoff token.
    const handoffRes = await h.request("/api/v1/auth/handoff", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(handoffRes.status).toBe(200);
    const handoff = (await handoffRes.json()) as { browserRecoveryPath: string };
    expect(handoff.browserRecoveryPath).toContain("/admin/recover?token=");

    // GET /admin/recover renders app handoff confirmation without consuming the token.
    const getPage = await h.request(handoff.browserRecoveryPath);
    expect(getPage.status).toBe(200);
    expect(await getPage.text()).toContain("Sign in to your website");

    const recToken = new URL(`https://example.com${handoff.browserRecoveryPath}`).searchParams.get("token")!;

    // Claiming via API mints a fresh permanent admin token and burns the recovery token.
    const claimRes = await h.request("/api/v1/recovery/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: recToken, mintTokenName: "Recovered Client" }),
    });
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as {
      ok: boolean;
      adminToken?: string;
      browserRecoveryPath: string;
    };
    expect(claimed.ok).toBe(true);
    expect(claimed.adminToken).toMatch(/^sumi_/);

    // The minted admin token works immediately against /api/v1/status.
    const statusRes = await h.request("/api/v1/status", {
      headers: { authorization: `Bearer ${claimed.adminToken}` },
    });
    expect(statusRes.status).toBe(200);

    // Reusing the original recovery token fails.
    const replayClaim = await h.request("/api/v1/recovery/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: recToken }),
    });
    expect(replayClaim.status).toBe(401);

    // POST /admin/recover with the browser handoff token sets a session cookie and redirects to #security.
    const browserToken = new URL(`https://example.com${claimed.browserRecoveryPath}`).searchParams.get("token")!;
    const form = new URLSearchParams({ token: browserToken });
    const postRecover = await h.request("/admin/recover", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect(postRecover.status).toBe(302);
    expect(postRecover.headers.get("location")).toBe("/admin/settings#security");
    expect(extractSessionCookie(postRecover)).toContain("sumi_session=");
  });

  it("supports custom admin returnTo on handoff and exposes hasOwnerLogin in /api/v1/status", async () => {
    const beforeStatus = (await (
      await h.request("/api/v1/status", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { capabilities: { hasPassword: boolean; hasOwnerLogin: boolean } };
    expect(beforeStatus.capabilities.hasPassword).toBe(false);
    expect(beforeStatus.capabilities.hasOwnerLogin).toBe(false);

    const handoffRes = await h.request("/api/v1/auth/handoff", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ returnTo: "/admin/social" }),
    });
    expect(handoffRes.status).toBe(200);
    const handoff = (await handoffRes.json()) as { browserRecoveryPath: string };
    expect(handoff.browserRecoveryPath).toContain("returnTo=%2Fadmin%2Fsocial");

    const getPage = await h.request(handoff.browserRecoveryPath);
    expect(getPage.status).toBe(200);
    const html = await getPage.text();
    expect(html).toContain("Sign in to your website");
    expect(html).toContain('value="/admin/social"');

    const recToken = new URL(`https://example.com${handoff.browserRecoveryPath}`).searchParams.get("token")!;
    const form = new URLSearchParams({ token: recToken, returnTo: "/admin/social" });
    const postRecover = await h.request("/admin/recover", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect(postRecover.status).toBe(302);
    expect(postRecover.headers.get("location")).toBe("/admin/social");
    expect(extractSessionCookie(postRecover)).toContain("sumi_session=");
  });

  it("provides a dedicated passkey setup handoff page and single-round-trip start endpoint", async () => {
    const handoffRes = await h.request("/api/v1/auth/handoff", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        intent: "passkey",
        callback: "inkstead://passkey-added",
      }),
    });
    expect(handoffRes.status).toBe(200);
    const handoff = (await handoffRes.json()) as { browserRecoveryPath: string };
    expect(handoff.browserRecoveryPath).toContain("/admin/passkey-setup?");
    expect(handoff.browserRecoveryPath).toContain("callback=inkstead%3A%2F%2Fpasskey-added");

    // Unsafe callbacks (e.g. https or javascript) are stripped
    const badCbRes = await h.request("/api/v1/auth/handoff", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        intent: "passkey",
        callback: "https://evil.example/steal",
      }),
    });
    const badCb = (await badCbRes.json()) as { browserRecoveryPath: string };
    expect(badCb.browserRecoveryPath).not.toContain("callback=");

    // Page renders Add a passkey without scary recovery copy
    const pageRes = await h.request(handoff.browserRecoveryPath);
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("Add a passkey");
    expect(pageHtml).not.toContain("Recover admin access");

    // Single-round-trip start consumes token, sets session cookie, and returns WebAuthn options
    const setupToken = new URL(`https://example.com${handoff.browserRecoveryPath}`).searchParams.get("token")!;
    const startRes = await h.request("/admin/passkey-setup/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: setupToken }),
    });
    expect(startRes.status).toBe(200);
    const cookie = extractSessionCookie(startRes);
    expect(cookie).toContain("sumi_session=");
    const startJson = (await startRes.json()) as { challengeId: string; options: { challenge: string } };
    expect(startJson.challengeId).toBeTruthy();
    expect(startJson.options.challenge).toBeTruthy();

    // Unauthenticated replay of the single-use token fails
    const replayRes = await h.request("/admin/passkey-setup/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: setupToken }),
    });
    expect(replayRes.status).toBe(401);

    // Retrying with the established session cookie succeeds (e.g. after cancelling Face ID)
    const retryRes = await h.request("/admin/passkey-setup/start", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://example.test" },
      body: JSON.stringify({ token: "" }),
    });
    expect(retryRes.status).toBe(200);
  });
});
