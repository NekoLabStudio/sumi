import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Base64Url } from "../src/auth/crypto.js";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Remote Web MCP (/mcp) and OAuth 2.1 Discovery", () => {
  let h!: TestHarness;
  let adminToken = "";

  beforeEach(async () => {
    h = await createTestHarness();
    adminToken = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  async function mcpRpc(
    method: string,
    params: Record<string, unknown> = {},
    token = adminToken,
    id: number | null = 1
  ) {
    const body =
      id === null
        ? { jsonrpc: "2.0", method, params }
        : { jsonrpc: "2.0", id, method, params };
    return h.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  it("exposes OAuth 2.1 protected resource metadata, Dynamic Client Registration and completes PKCE login for /mcp", async () => {
    // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header
    const unauth = await h.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://example.test/.well-known/oauth-protected-resource/mcp"'
    );

    // 2. Path-scoped protected resource metadata for /mcp (RFC 9728; root stays for ATProto PDS)
    const prmRes = await h.request("/.well-known/oauth-protected-resource/mcp");
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
    };
    expect(prm.resource).toBe("https://example.test/mcp");
    expect(prm.authorization_servers).toEqual(["https://example.test/"]);
    expect(prm.bearer_methods_supported).toContain("header");

    // 3. Authorization server metadata advertises DCR
    const asmRes = await h.request("/.well-known/oauth-authorization-server");
    expect(asmRes.status).toBe(200);
    const asm = (await asmRes.json()) as {
      registration_endpoint: string;
      grant_types_supported: string[];
    };
    expect(asm.registration_endpoint).toBe("https://example.test/auth/register");
    expect(asm.grant_types_supported).toContain("authorization_code");

    // 4. Dynamic Client Registration (RFC 7591)
    const regRes = await h.request("/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Example Desktop",
        redirect_uris: ["https://client.example.org/api/mcp/auth_callback"],
      }),
    });
    expect(regRes.status).toBe(201);
    const registered = (await regRes.json()) as { client_id: string; client_name: string };
    expect(registered.client_id).toMatch(/^mcp_/);
    expect(registered.client_name).toBe("Example Desktop");

    // 5. Reject unregistered redirect_uri for DCR client
    const verifier = "mcp-pkce-verifier-string-1234567890";
    const challenge = await sha256Base64Url(verifier);
    const cookie = await h.createSessionCookie();
    const badRedirect = await h.request(
      `/auth/authorize?client_id=${encodeURIComponent(registered.client_id)}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${encodeURIComponent(challenge)}`,
      { headers: { cookie } }
    );
    expect(badRedirect.status).toBe(400);

    // 6. Complete OAuth PKCE flow with registered redirect_uri
    const getAuthz = await h.request(
      `/auth/authorize?client_id=${encodeURIComponent(registered.client_id)}&redirect_uri=${encodeURIComponent("https://client.example.org/api/mcp/auth_callback")}&code_challenge=${encodeURIComponent(challenge)}&scope=${encodeURIComponent("admin create update")}`,
      { headers: { cookie } }
    );
    expect(getAuthz.status).toBe(200);
    const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(await getAuthz.text());
    expect(csrfMatch?.[1]).toBeTruthy();

    const authzRes = await h.request("/auth/authorize", {
      method: "POST",
      headers: { cookie, origin: "https://example.test", "content-type": "application/json" },
      body: JSON.stringify({
        csrf_token: csrfMatch![1],
        client_id: registered.client_id,
        redirect_uri: "https://client.example.org/api/mcp/auth_callback",
        code_challenge: challenge,
        scope: "admin create update",
        decision: "approve",
      }),
    });
    expect(authzRes.status).toBe(302);
    const code = new URL(authzRes.headers.get("location")!).searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tokenRes = await h.request("/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id: registered.client_id,
        redirect_uri: "https://client.example.org/api/mcp/auth_callback",
        code_verifier: verifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const issued = (await tokenRes.json()) as { access_token: string; token_type: string };
    expect(issued.token_type).toBe("Bearer");

    // Verify token works against /mcp and recorded human-readable client name
    const initRes = await mcpRpc("initialize", { protocolVersion: "2025-03-26" }, issued.access_token);
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(initJson.result.protocolVersion).toBe("2025-03-26");
    expect(initJson.result.serverInfo.name).toBe("sumi-site");

    const tokensRes = await h.request("/api/v1/tokens", {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const tokensData = (await tokensRes.json()) as { items: Array<{ name: string }> };
    expect(tokensData.items.some((t) => t.name === "Example Desktop")).toBe(true);
  });

  it("handles MCP tools, resources, draft-by-default post creation, lists, replies and stateless HTTP methods", async () => {
    // GET/DELETE return 405 cleanly; OPTIONS returns 204 CORS
    expect((await h.request("/mcp", { method: "GET" })).status).toBe(405);
    expect((await h.request("/mcp", { method: "OPTIONS" })).status).toBe(204);

    // Notification returns 202 Accepted with empty body
    const notif = await mcpRpc("notifications/initialized", {}, adminToken, null);
    expect(notif.status).toBe(202);

    // tools/list
    const listRes = await mcpRpc("tools/list");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listed.result.tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "site_info",
        "site_update",
        "posts_list",
        "posts_get",
        "posts_create",
        "posts_update",
        "lists_list",
        "lists_items",
        "lists_add_item",
        "replies_list",
        "replies_moderate",
        "backup_status",
      ])
    );

    // posts_create defaults to draft for safety
    const createRes = await mcpRpc("tools/call", {
      name: "posts_create",
      arguments: {
        title: "AI Drafted Essay",
        markdown: "Draft body from a test client.",
        categories: ["Notes"],
      },
    });
    expect(createRes.status).toBe(200);
    const createdBody = (await createRes.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(createdBody.result.isError).toBeUndefined();
    const created = JSON.parse(createdBody.result.content[0]!.text) as { id: string; status: string };
    expect(created.status).toBe("draft");

    // posts_update can publish it
    const updateRes = await mcpRpc("tools/call", {
      name: "posts_update",
      arguments: { idOrSlug: created.id, status: "published", title: "Published Essay" },
    });
    const updatedBody = (await updateRes.json()) as { result: { content: Array<{ text: string }> } };
    const updated = JSON.parse(updatedBody.result.content[0]!.text) as { status: string; title: string };
    expect(updated.status).toBe("published");
    expect(updated.title).toBe("Published Essay");

    // site_update + resources/read
    await mcpRpc("tools/call", {
      name: "site_update",
      arguments: { title: "Updated via MCP" },
    });
    const resRead = await mcpRpc("resources/read", { uri: "sumi://site/info" });
    expect(resRead.status).toBe(200);
    const readJson = (await resRead.json()) as {
      result: { contents: Array<{ uri: string; text: string }> };
    };
    const siteInfo = JSON.parse(readJson.result.contents[0]!.text) as { title: string };
    expect(siteInfo.title).toBe("Updated via MCP");

    // backup_status works
    const bkRes = await mcpRpc("tools/call", { name: "backup_status", arguments: {} });
    const bkJson = (await bkRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(bkJson.result.content[0]!.text)).toHaveProperty("encryption");
  });
});
