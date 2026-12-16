import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "./setup.js";
import { computeBufferFreshness } from "../src/syndication/credentials.js";

describe("Buffer OAuth 2.0 + PKCE and single-use rotating refresh tokens", () => {
  let h!: TestHarness;
  let adminToken = "";

  beforeEach(async () => {
    h = await createTestHarness();
    adminToken = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.setMockFetch(null);
    await h.cleanup();
  });

  async function readBufferCreds(): Promise<Record<string, string>> {
    const row = await h.firstDb<{ credentials_json: string }>(
      "SELECT credentials_json FROM syndication_credentials WHERE provider = 'buffer'"
    );
    return row ? (JSON.parse(row.credentials_json) as Record<string, string>) : {};
  }

  const list = () => h.request("/api/v1/syndication/buffer/channels", { headers: { authorization: "Bearer " + adminToken } });
  const success = () => Response.json({ data: { account: { organizations: [{ channels: [] }] } } });
  async function connect() {
    await h.setMockFetch(async () => success());
    const result = await h.request("/api/v1/syndication/providers/buffer", {
      method: "PUT", headers: { authorization: "Bearer " + adminToken, "content-type": "application/json" },
      body: JSON.stringify({ clientId: "app", accessToken: "old", refreshToken: "once" }),
    });
    expect(result.status).toBe(200);
  }

  it("recovers from GraphQL authentication errors and delayed HTTP 401s with one rotation", async () => {
    await connect();
    let rotations = 0;
    let stale = 0;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    await h.setMockFetch(async (input, init) => {
      if (String(input).includes("auth.buffer.com")) {
        rotations++;
        return Response.json({ access_token: "new", refresh_token: "next" });
      }
      if (new Headers(init?.headers).get("authorization") === "Bearer new") return success();
      if (++stale === 1) {
        await ready;
        return new Response("invalid", { status: 401 });
      }
      return Response.json({ errors: [{ message: "Expired", extensions: { code: "UNAUTHENTICATED" } }] });
    });
    const first = list();
    const second = list();
    try {
      expect((await Promise.race([first, second])).status).toBe(200);
    } finally { release(); }
    expect((await Promise.all([first, second])).map(r => r.status)).toEqual([200, 200]);
    expect(rotations).toBe(1);
    expect((await readBufferCreds()).refreshToken).toBe("next");
  });

  it.each(["invalid_grant", "missing_rotation"])("requires reconnection without replay or leaking errors for %s", async reason => {
    await connect();
    let rotations = 0;
    await h.setMockFetch(async input => {
      if (!String(input).includes("auth.buffer.com")) return new Response("private detail", { status: 401 });
      rotations++;
      return reason === "invalid_grant"
        ? Response.json({ error: reason, error_description: "private detail" }, { status: 400 })
        : Response.json({ access_token: "new" });
    });
    for (let i = 0; i < 2; i++) {
      const result = await list();
      expect(result.status).toBe(409);
      expect(await result.json()).toEqual({ error: "buffer_reconnect_required", message: expect.not.stringContaining("private detail") });
    }
    expect(rotations).toBe(1);
    expect(computeBufferFreshness(null, Date.now(), await readBufferCreds()).status).toBe("reconnect_required");
  });

  it("leaves a renewable connection intact after a temporary failure", async () => {
    await connect();
    await h.setMockFetch(async input => new Response("private detail", { status: String(input).includes("auth.buffer.com") ? 503 : 401 }));
    const failed = await list();
    expect(failed.status).toBe(400);
    expect(await failed.text()).not.toContain("private detail");
    expect((await readBufferCreds()).refreshToken).toBe("once");
    await h.setMockFetch(async () => success());
    expect((await list()).status).toBe(200);
  });

  it("keeps an account target stable as channels are added, reordered or removed", async () => {
    const one = { id: "a", service: "twitter", name: "@first" };
    const two = { id: "b", service: "twitter", name: "@second" };
    let channels = [one];
    await h.setMockFetch(async () => Response.json({ data: { account: { organizations: [{ channels }] } } }));
    const headers = { authorization: "Bearer " + adminToken, "content-type": "application/json" };
    const saved = await h.request("/api/v1/syndication/providers/buffer", {
      method: "PUT", headers, body: JSON.stringify({ apiKey: "personal-token" })
    });
    expect(saved.status).toBe(200);
    const targets = async () => {
      const response = await h.request("/api/v1/syndication/buffer/channels", { headers });
      const result = await response.json() as { channels: { target: string }[] };
      return result.channels.map(ch => ch.target);
    };
    expect(await targets()).toEqual(["buffer:x@first"]);
    channels = [two, one];
    expect(await targets()).toEqual(["buffer:x@second", "buffer:x@first"]);
    channels = [one];
    expect(await targets()).toEqual(["buffer:x@first"]);
    channels = [one, { ...two, name: one.name }];
    expect(await targets()).toEqual(["buffer:x@id:a", "buffer:x@id:b"]);
  });

  it("checks authorized organizations separately when the nested OAuth channel lookup is denied", async () => {
    const denied = { errors: [{ message: "Not authorized to access this resource" }] };
    const tokens: string[] = [];
    await h.setMockFetch(async (input, init) => {
      if (String(input) === "https://auth.buffer.com/token") {
        return Response.json({ access_token: "renewed", refresh_token: "rotated", expires_in: 3600 });
      }
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes("query Organizations")) {
        return Response.json({ data: { account: { organizations: [{ id: "other" }, { id: "mine" }] } } });
      }
      if (query.includes("channels(input:") && variables.input.organizationId === "mine") {
        tokens.push(new Headers(init?.headers).get("authorization") ?? "");
        const channels = ["twitter", "linkedin", "instagram"].map(service => ({ id: service, service, name: "Alice" }));
        return Response.json({ data: { channels } });
      }
      return Response.json(denied);
    });
    const res = await h.request("/api/v1/syndication/providers/buffer", {
      method: "PUT",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ accessToken: "test-token", clientId: "test-client", refreshToken: "initial-refresh" }),
    });
    expect(res.status).toBe(200);
    const saved = await res.json() as { channels: { target: string }[] };
    expect(saved.channels.map(channel => channel.target)).toEqual(["buffer:x@alice", "buffer:linkedin@alice", "buffer:instagram@alice"]);
    const reload = async () => {
      const response = await h.request("/api/v1/syndication/buffer/channels", {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ authType: "oauth", channels: saved.channels });
    };
    await reload();
    await h.executeDb("UPDATE syndication_credentials SET credentials_json = ? WHERE provider = 'buffer'",
      [JSON.stringify({ ...await readBufferCreds(), expiresAt: new Date(0).toISOString() })]);
    await reload();
    expect(tokens).toEqual(["Bearer test-token", "Bearer test-token", "Bearer renewed"]);
  });

  it("does not save an OAuth token when no organization authorizes channel access", async () => {
    await h.setMockFetch(async (_input, init) => {
      const { query } = JSON.parse(String(init?.body));
      return query.includes("query Organizations")
        ? Response.json({ data: { account: { organizations: [{ id: "other" }] } } })
        : Response.json({ errors: [{ message: "Not authorized to access this resource" }] });
    });
    const res = await h.request("/api/v1/syndication/providers/buffer", {
      method: "PUT",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ accessToken: "denied-token", clientId: "test-client" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "verification_failed", message: expect.stringContaining("channel lookup") });
    expect(await readBufferCreds()).toEqual({});
  });

  it("stores Buffer OAuth credentials, marks freshness as fresh beyond 1 year and rotates refresh tokens atomically on concurrent refreshes", async () => {
    let refreshCalls = 0;
    let lastUsedRefreshToken = "";
    let lastBearerSeen = "";

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "https://api.buffer.com") {
        const headers = new Headers(init?.headers);
        lastBearerSeen = headers.get("authorization") ?? "";
        if (lastBearerSeen === "Bearer expired-access-token") {
          return new Response("Unauthorized", { status: 401 });
        }
        return new Response(
          JSON.stringify({
            data: {
              account: {
                organizations: [
                  {
                    channels: [
                      {
                        id: "ch_1",
                        service: "twitter",
                        name: "@samplewriter",
                        displayName: "Writer",
                        isDisconnected: false,
                      },
                    ],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url === "https://auth.buffer.com/token") {
        refreshCalls += 1;
        const body = new URLSearchParams(String(init?.body ?? ""));
        lastUsedRefreshToken = body.get("refresh_token") ?? "";
        // Small async delay to test concurrent lock deduplication
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            access_token: `fresh-access-${refreshCalls}`,
            refresh_token: `rotated-refresh-${refreshCalls}`,
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response("Not found", { status: 404 });
    });

    // 1. Connect via OAuth token payload (e.g. handed off from Inkstead)
    const putRes = await h.request("/api/v1/syndication/providers/buffer", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        accessToken: "initial-access-token",
        refreshToken: "initial-refresh-token",
        clientId: "buffer-public-client",
        expiresIn: 3600,
      }),
    });
    expect(putRes.status).toBe(200);
    const putData = (await putRes.json()) as {
      ok: boolean;
      authType: string;
      freshness: { status: string };
      channels: Array<{ target: string }>;
    };
    expect(putData.authType).toBe("oauth");
    expect(putData.freshness.status).toBe("fresh");
    expect(putData.channels[0]?.target).toBe("buffer:x@samplewriter");

    // 2. Verify OAuth never triggers the 365-day personal API key expiry warning
    const twoYearsAgo = new Date(Date.now() - 730 * 24 * 60 * 60 * 1000).toISOString();
    expect(computeBufferFreshness(twoYearsAgo, Date.now(), { authType: "oauth", refreshToken: "r" }).status).toBe("fresh");
    expect(computeBufferFreshness(twoYearsAgo, Date.now(), { apiKey: "legacy-key" }).status).toBe("expired");

    // 3. Simulate an expired access token and fire TWO concurrent channel requests:
    // Buffer single-use refresh lock must collapse both into ONE /token refresh!
    const credsBefore = await readBufferCreds();
    const expiredCreds = {
      ...credsBefore,
      accessToken: "expired-access-token",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      lastRefreshedAt: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
    };
    await h.executeDb(
      "UPDATE syndication_credentials SET credentials_json = ?, connected_at = ? WHERE provider = 'buffer'",
      [JSON.stringify(expiredCreds), twoYearsAgo]
    );

    const [c1, c2] = await Promise.all([
      h.request("/api/v1/syndication/buffer/channels", {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      h.request("/api/v1/syndication/buffer/channels", {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    ]);
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(lastUsedRefreshToken).toBe("initial-refresh-token");
    expect(lastBearerSeen).toBe("Bearer fresh-access-1");

    const credsAfter = await readBufferCreds();
    expect(credsAfter.accessToken).toBe("fresh-access-1");
    expect(credsAfter.refreshToken).toBe("rotated-refresh-1");

    // 4. Proactive scheduled refresh triggers after >= 14 days idle and rotates again
    const fifteenDaysLater = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString();
    const cronSummary = await h.runScheduled(fifteenDaysLater);
    expect(cronSummary.bufferTokenRefreshed).toBe(true);
    expect(refreshCalls).toBe(2);
    expect(lastUsedRefreshToken).toBe("rotated-refresh-1");

    const credsAfterProactive = await readBufferCreds();
    expect(credsAfterProactive.refreshToken).toBe("rotated-refresh-2");
  });

  it("completes server-side Buffer OAuth 2.0 + PKCE web flow when BUFFER_CLIENT_ID is supplied", async () => {
    let tokenRequestParams: URLSearchParams | null = null;

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://auth.buffer.com/token") {
        tokenRequestParams = new URLSearchParams(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            access_token: "web-oauth-access",
            refresh_token: "web-oauth-refresh",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://api.buffer.com") {
        return new Response(
          JSON.stringify({
            data: { account: { organizations: [{ channels: [] }] } },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    });

    // Establish admin session cookie for OAuth callback
    const sessionRes = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: adminToken }),
    });
    const cookiePair = sessionRes.headers.get("set-cookie")!.split(";")[0]!;

    const startRes = await h.request("/api/v1/syndication/oauth/buffer/start", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ clientId: "web-buffer-client" }),
    });
    expect(startRes.status).toBe(200);
    const startData = (await startRes.json()) as { authorizeUrl: string };
    const authUrl = new URL(startData.authorizeUrl);
    expect(authUrl.origin + authUrl.pathname).toBe("https://auth.buffer.com/auth");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("scope")).toContain("offline_access");
    const state = authUrl.searchParams.get("state")!;
    expect(state).toBeTruthy();

    const cbRes = await h.request(
      `/admin/social/oauth/buffer/callback?code=buffer-auth-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: cookiePair } }
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe("/admin/social?connected=buffer");
    expect(tokenRequestParams).not.toBeNull();
    expect(tokenRequestParams!.get("code")).toBe("buffer-auth-code");
    expect(tokenRequestParams!.get("code_verifier")).toBeTruthy();

    const stored = await readBufferCreds();
    expect(stored.authType).toBe("oauth");
    expect(stored.accessToken).toBe("web-oauth-access");
    expect(stored.refreshToken).toBe("web-oauth-refresh");
  });
});
