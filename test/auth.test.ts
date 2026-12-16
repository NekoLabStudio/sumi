import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Base64Url } from "../src/auth/crypto.js";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("IndieAuth PKCE flow and site-branded admin", () => {
  let h!: TestHarness;
  let adminToken = "";

  beforeEach(async () => {
    h = await createTestHarness();
    adminToken = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("exposes IndieAuth server metadata", async () => {
    const res = await h.request("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const meta = (await res.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(meta.issuer).toBe("https://example.test/");
    expect(meta.authorization_endpoint).toBe("https://example.test/auth/authorize");
    expect(meta.token_endpoint).toBe("https://example.test/auth/token");
    expect(meta.code_challenge_methods_supported).toContain("S256");
  });

  it("completes IndieAuth PKCE authorization, token issuance and revocation", async () => {
    const verifier = "super-secret-pkce-verifier-1234567890";
    const challenge = await sha256Base64Url(verifier);
    const cookie = await h.createSessionCookie();

    const extractCsrf = (html: string): string => {
      const m = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
      expect(m?.[1]).toBeTruthy();
      return m![1]!;
    };

    const getAuthz1 = await h.request(
      `/auth/authorize?client_id=${encodeURIComponent("https://client.example.net/")}&redirect_uri=${encodeURIComponent("https://client.example.net/auth/callback")}&state=xyz123&code_challenge=${encodeURIComponent(challenge)}&scope=${encodeURIComponent("create update")}`,
      { headers: { cookie } }
    );
    expect(getAuthz1.status).toBe(200);
    expect(getAuthz1.headers.get("referrer-policy")).toBe("same-origin");
    const csrf1 = extractCsrf(await getAuthz1.text());

    const form = new URLSearchParams({
      csrf_token: csrf1,
      client_id: "https://client.example.net/",
      redirect_uri: "https://client.example.net/auth/callback",
      state: "xyz123",
      code_challenge: challenge,
      scope: "create update",
      decision: "approve",
    });
    const approve = (origin: string) => h.request("/auth/authorize", {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect((await approve("null")).status).toBe(401);
    expect((await approve("https://other.test")).status).toBe(401);
    const authzRes = await approve("https://example.test");
    expect(authzRes.status).toBe(302);
    expect(authzRes.headers.get("referrer-policy")).toBe("no-referrer");
    const redirect = new URL(authzRes.headers.get("location")!);
    expect(redirect.searchParams.get("state")).toBe("xyz123");
    const code = redirect.searchParams.get("code");
    expect(code).toBeTruthy();

    const badTokenRes = await h.request("/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id: "https://client.example.net/",
        redirect_uri: "https://client.example.net/auth/callback",
        code_verifier: "wrong-verifier",
      }),
    });
    expect(badTokenRes.status).toBe(400);

    const getAuthz2 = await h.request(
      `/auth/authorize?client_id=${encodeURIComponent("https://client.example.net/")}&redirect_uri=${encodeURIComponent("https://client.example.net/auth/callback")}&code_challenge=${encodeURIComponent(challenge)}&scope=create`,
      { headers: { cookie } }
    );
    expect(getAuthz2.status).toBe(200);
    const csrf2 = extractCsrf(await getAuthz2.text());

    const authzRes2 = await h.request("/auth/authorize", {
      method: "POST",
      headers: {
        cookie,
        origin: "https://example.test",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        csrf_token: csrf2,
        client_id: "https://client.example.net/",
        redirect_uri: "https://client.example.net/auth/callback",
        code_challenge: challenge,
        scope: "create",
        decision: "approve",
      }),
    });
    const code2 = new URL(authzRes2.headers.get("location")!).searchParams.get("code")!;

    const tokenRes = await h.request("/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: code2,
        client_id: "https://client.example.net/",
        redirect_uri: "https://client.example.net/auth/callback",
        code_verifier: verifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const issued = (await tokenRes.json()) as { access_token: string; me: string; scope: string };
    expect(issued.me).toBe("https://example.test/");
    expect(issued.scope).toBe("create");

    const createRes = await h.request("/micropub", {
      method: "POST",
      headers: { authorization: `Bearer ${issued.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ type: ["h-entry"], properties: { content: ["From a test client"] } }),
    });
    expect(createRes.status).toBe(201);
    expect(
      (await h.request("/api/v1/site", { headers: { authorization: `Bearer ${issued.access_token}` } })).status
    ).toBe(403);

    await h.request("/auth/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: issued.access_token }),
    });
    expect(
      (await h.request("/micropub?q=config", { headers: { authorization: `Bearer ${issued.access_token}` } })).status
    ).toBe(401);
  });

  it("renders site-branded admin login and dashboard via session cookie", async () => {
    const loginPage = await h.request("/admin/login");
    expect(loginPage.status).toBe(200);
    const loginHtml = await loginPage.text();
    expect(loginHtml).toContain("Sign in to example.test");
    expect(loginHtml).toContain("Test Journal");

    const sessionRes = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: adminToken }),
    });
    expect(sessionRes.status).toBe(200);
    const setCookie = sessionRes.headers.get("set-cookie");
    expect(setCookie).toContain("sumi_session=");
    const cookiePair = setCookie!.split(";")[0]!;

    const adminRes = await h.request("/admin", {
      headers: { cookie: cookiePair },
    });
    expect(adminRes.status).toBe(200);
    const adminHtml = await adminRes.text();
    expect(adminHtml).toContain("Test Journal");
    expect(adminHtml).toContain("Social");

    const socialRes = await h.request("/admin/social", {
      headers: { cookie: cookiePair },
    });
    expect(socialRes.status).toBe(200);
    const socialHtml = await socialRes.text();
    expect(socialHtml).toContain("Cross-posting");
    expect(socialHtml).toContain("Fediverse");
    expect(socialHtml).toContain("Atmosphere");
  });
});
