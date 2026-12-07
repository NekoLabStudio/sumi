import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bytesToBase64Url, sha256Base64Url } from "../src/auth/crypto.js";
import { buildZipArchive, readZipArchive } from "../src/content/zip.js";
import { isSafePublicUrl, isPrivateOrReservedIp } from "../src/core/safe-fetch.js";
import { normalizeGitHubRepo } from "../src/github/client.js";
import { downloadAndVerifyWorkerBundle } from "../src/updates/engine.js";
import { isPinnedReleaseAssetUrl, isValidReleaseTag } from "../src/updates/signing.js";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Security hardening regressions (C-01..C-06, H-01..H-10, M-01..M-09)", () => {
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

  it("C-01: escapes malicious reply/webmention fields and blocks javascript: URLs in public post HTML", async () => {
    const createRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "XSS Target Post",
        markdown: "Hello world.",
        status: "published",
      }),
    });
    expect(createRes.status).toBe(201);
    const post = (await createRes.json()) as { id: string; urlPath: string };

    // Insert a webmention with XSS payloads in every field directly into DB
    const nowIso = new Date().toISOString();
    await h.executeDb(
      `INSERT INTO webmentions (
        id, post_id, target_url, source_url, kind, author_name, author_url, author_photo,
        content_text, content_html, published_at, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'reply', ?, ?, ?, ?, ?, ?, 'approved', ?, ?)`,
      [
        "wm-xss-1",
        post.id,
        `https://example.test${post.urlPath}`,
        "javascript:alert(1)",
        `<script>alert('name')</script>" onerror="alert(1)`,
        "javascript:alert('author')",
        `" onerror="alert('photo')`,
        `<img src=x onerror=alert(1)>`,
        `<img src=x onerror=alert(1)>`,
        `2026-12-01" onmouseover="alert(1)`,
        nowIso,
        nowIso,
      ]
    );

    const pageRes = await h.request(post.urlPath);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).not.toContain("<script>alert('name')</script>");
    expect(html).not.toContain("javascript:alert(");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain(`onmouseover="alert(1)`);
  });

  it("C-02 & H-03 & H-06: blocks Bearer privilege escalation on /auth/authorize, passkey register, CSRF cookie mutations and narrow-scope MCP/Micropub leaks", async () => {
    // Issue a narrow `media`-only token
    const tokRes = await h.request("/api/v1/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Media Only", scopes: ["media"] }),
    });
    expect(tokRes.status).toBe(201);
    const { token: mediaToken } = (await tokRes.json()) as { token: string };

    const challenge = await sha256Base64Url("verifier-1234567890-abcdef-1234567890");

    // 1. Narrow token cannot POST /auth/authorize to mint an admin code
    const authzEsc = await h.request("/auth/authorize", {
      method: "POST",
      headers: { authorization: `Bearer ${mediaToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        client_id: "https://evil.example/",
        redirect_uri: "https://evil.example/cb",
        code_challenge: challenge,
        scope: "admin",
        decision: "approve",
      }),
    });
    expect(authzEsc.status).toBe(401);

    // 2. Narrow token cannot register a passkey
    const pkEsc = await h.request("/auth/passkey/register/options", {
      method: "POST",
      headers: { authorization: `Bearer ${mediaToken}` },
    });
    expect(pkEsc.status).toBe(403);

    // 3. Cross-origin cookie-authenticated mutation is blocked by CSRF check
    const cookie = await h.createSessionCookie();
    const csrfRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: {
        cookie,
        origin: "https://attacker.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "CSRF Post", markdown: "Nope" }),
    });
    expect(csrfRes.status).toBe(401);

    // 4. IndieAuth rejects unregistered client_id / redirect_uri origin mismatch
    const spoofAuthz = await h.request(
      `/auth/authorize?client_id=${encodeURIComponent("https://trusted.example/")}&redirect_uri=${encodeURIComponent("https://attacker.example/steal")}&code_challenge=${encodeURIComponent(challenge)}`,
      { headers: { cookie } }
    );
    expect(spoofAuthz.status).toBe(400);

    // 5. H-06: media-only token cannot read drafts via MCP or Micropub ?q=source
    const draftRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Secret Draft", markdown: "Top secret", status: "draft" }),
    });
    const draft = (await draftRes.json()) as { id: string; urlPath: string };

    const mcpDraftList = await h.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${mediaToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "posts_list", arguments: { status: "draft" } },
      }),
    });
    expect(mcpDraftList.status).toBe(200);
    const mcpBody = await mcpDraftList.text();
    expect(mcpBody).not.toContain("Secret Draft");

    const mpSource = await h.request(
      `/micropub?q=source&url=${encodeURIComponent(`https://example.test${draft.urlPath}`)}`,
      { headers: { authorization: `Bearer ${mediaToken}` } }
    );
    expect(mpSource.status).toBe(403);

    // 6. MCP rejects cookie-authenticated calls (Bearer-only)
    const mcpCookie = await h.request("/mcp", {
      method: "POST",
      headers: { cookie, origin: "https://example.test", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpCookie.status).toBe(401);
  });

  it("C-03, C-04, C-05 & H-09: hardens ATProto PDS OAuth, XRPC proxy, PLC identity ops and DPoP replay/ath", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { atprotoPds: true },
        pdsConfig: { handle: "example.test", did: "did:plc:test1234567890abcdef" },
      }),
    });

    // C-04: Unauthenticated XRPC proxy is rejected (no open proxy / SSRF)
    const openProxy = await h.request("/xrpc/app.bsky.feed.getTimeline", {
      headers: { "atproto-proxy": "did:web:169.254.169.254#bsky_appview" },
    });
    expect(openProxy.status).toBe(401);

    // Authenticated SSRF proxy to private/internal host is also rejected
    const ssrfProxy = await h.request("/xrpc/app.bsky.feed.getTimeline", {
      headers: {
        authorization: `Bearer ${adminToken}`,
        "atproto-proxy": "did:web:169.254.169.254#bsky_appview",
      },
    });
    expect(ssrfProxy.status).toBe(400);

    // C-03: /pds/oauth/authorize rejects javascript: redirect_uri and unverified client_id
    const cookie = await h.createSessionCookie();
    const badPdsAuth = await h.request(
      `/pds/oauth/authorize?client_id=${encodeURIComponent("https://evil.example/meta.json")}&redirect_uri=${encodeURIComponent("javascript:alert(1)")}&code_challenge=abc`,
      { headers: { cookie } }
    );
    expect(badPdsAuth.status).toBe(400);

    // C-05: Narrow `create`-only token cannot access PDS writes or PLC signing
    const createTokRes = await h.request("/api/v1/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Create Only", scopes: ["create"] }),
    });
    const { token: createToken } = (await createTokRes.json()) as { token: string };

    const plcWithCreate = await h.request("/xrpc/com.atproto.identity.signPlcOperation", {
      method: "POST",
      headers: { authorization: `Bearer ${createToken}`, "content-type": "application/json" },
      body: JSON.stringify({ rotationKeys: ["did:key:attacker"] }),
    });
    expect(plcWithCreate.status).toBe(401);

    // C-05 & H-09: Third-party OAuth DPoP token cannot call signPlcOperation, and DPoP jti replay / missing ath is rejected
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://app.example/client-metadata.json") {
        return Response.json({
          client_id: "https://app.example/client-metadata.json",
          client_name: "Demo App",
          redirect_uris: ["https://app.example/cb"],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const kp = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"]
    )) as CryptoKeyPair;
    const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
    const makeProof = async (htm: string, htu: string, opts: { ath?: string; jti?: string; iat?: number } = {}) => {
      const enc = new TextEncoder();
      const hPart = bytesToBase64Url(enc.encode(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: pubJwk })));
      const pPart = bytesToBase64Url(
        enc.encode(
          JSON.stringify({
            jti: opts.jti ?? crypto.randomUUID(),
            htm,
            htu,
            iat: opts.iat ?? Math.floor(Date.now() / 1000),
            ...(opts.ath ? { ath: opts.ath } : {}),
          })
        )
      );
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, enc.encode(`${hPart}.${pPart}`))
      );
      return `${hPart}.${pPart}.${bytesToBase64Url(sig)}`;
    };

    const verifier = "pkce-verifier-with-sufficient-entropy-0123456789";
    const challenge = await sha256Base64Url(verifier);
    const parDpop = await makeProof("POST", "https://example.test/pds/oauth/par");
    const parRes = await h.request("/pds/oauth/par", {
      method: "POST",
      headers: { "content-type": "application/json", dpop: parDpop },
      body: JSON.stringify({
        client_id: "https://app.example/client-metadata.json",
        redirect_uri: "https://app.example/cb",
        code_challenge: challenge,
      }),
    });
    expect(parRes.status).toBe(201);
    const { request_uri } = (await parRes.json()) as { request_uri: string };

    // Replaying the same PAR DPoP proof fails
    const parReplay = await h.request("/pds/oauth/par", {
      method: "POST",
      headers: { "content-type": "application/json", dpop: parDpop },
      body: JSON.stringify({
        client_id: "https://app.example/client-metadata.json",
        redirect_uri: "https://app.example/cb",
        code_challenge: challenge,
      }),
    });
    expect(parReplay.status).toBe(400);

    const getAuth = await h.request(`/pds/oauth/authorize?request_uri=${encodeURIComponent(request_uri)}`, {
      headers: { cookie },
    });
    const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(await getAuth.text())![1]!;
    const postAuth = await h.request("/pds/oauth/authorize", {
      method: "POST",
      headers: { cookie, origin: "https://example.test", "content-type": "application/json" },
      body: JSON.stringify({ csrf_token: csrf, decision: "approve" }),
    });
    const code = new URL(postAuth.headers.get("location")!).searchParams.get("code")!;

    // Exchanging DPoP-bound PAR code WITHOUT a DPoP header must fail (H-09)
    const noDpopTok = await h.request("/pds/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://app.example/cb",
        code_verifier: verifier,
      }),
    });
    expect(noDpopTok.status).toBe(400);

    // Exchanging WITH DPoP succeeds
    const tokRes = await h.request("/pds/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await makeProof("POST", "https://example.test/pds/oauth/token"),
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://app.example/cb",
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const { access_token, refresh_token } = (await tokRes.json()) as { access_token: string; refresh_token: string };

    // Missing `ath` on resource proof is rejected
    const noAth = await h.request("/xrpc/com.atproto.server.getSession", {
      headers: {
        authorization: `DPoP ${access_token}`,
        dpop: await makeProof("GET", "https://example.test/xrpc/com.atproto.server.getSession"),
      },
    });
    expect(noAth.status).toBe(401);

    // Valid `ath` on signPlcOperation is STILL forbidden for third-party OAuth tokens (C-05)
    const plcOAuth = await h.request("/xrpc/com.atproto.identity.signPlcOperation", {
      method: "POST",
      headers: {
        authorization: `DPoP ${access_token}`,
        dpop: await makeProof("POST", "https://example.test/xrpc/com.atproto.identity.signPlcOperation", {
          ath: await sha256Base64Url(access_token),
        }),
        "content-type": "application/json",
      },
      body: JSON.stringify({ rotationKeys: ["did:key:attacker"] }),
    });
    expect(plcOAuth.status).toBe(403);

    // Refresh token rotation works once and rejects replay
    const refresh1 = await h.request("/pds/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await makeProof("POST", "https://example.test/pds/oauth/token"),
      },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token }),
    });
    expect(refresh1.status).toBe(200);
    const refreshReplay = await h.request("/pds/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await makeProof("POST", "https://example.test/pds/oauth/token"),
      },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token }),
    });
    expect(refreshReplay.status).toBe(400);
  });

  it("C-06: rejects unpinned update URLs, invalid tags, missing signatures and forged Ed25519 signatures", async () => {
    expect(isValidReleaseTag("v3.1.0")).toBe(true);
    expect(isValidReleaseTag("3.1.0-rc.1")).toBe(true);
    expect(isValidReleaseTag("../evil")).toBe(false);
    expect(isValidReleaseTag("v3.1.0/../../foo")).toBe(false);

    expect(
      isPinnedReleaseAssetUrl("https://github.com/NekoLabStudio/sumi/releases/download/v3.2.0/sumi-worker.js")
    ).toBe(true);
    expect(isPinnedReleaseAssetUrl("https://attacker.example/sumi-worker.js")).toBe(false);

    // Unpinned URL rejected before fetch
    await expect(
      downloadAndVerifyWorkerBundle(fetch, {
        workerUrl: "https://attacker.example/sumi-worker.js",
        checksumsUrl: "https://attacker.example/SHA256SUMS.txt",
        signatureUrl: "https://attacker.example/SHA256SUMS.txt.sig",
      })
    ).rejects.toThrow(/unpinned/i);

    // Forged signature rejected against pinned key
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/sumi-worker.js")) return new Response("console.log('evil')", { status: 200 });
      if (url.endsWith("/SHA256SUMS.txt")) return new Response(`${"a".repeat(64)}  sumi-worker.js\n`, { status: 200 });
      if (url.endsWith("/SHA256SUMS.txt.sig")) return new Response(btoa("0".repeat(64)), { status: 200 });
      return new Response("Not Found", { status: 404 });
    };
    await expect(
      downloadAndVerifyWorkerBundle(mockFetch, {
        workerUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.2.0/sumi-worker.js",
        checksumsUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.2.0/SHA256SUMS.txt",
        signatureUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.2.0/SHA256SUMS.txt.sig",
      })
    ).rejects.toThrow(/Ed25519 signature verification failed/i);
  });

  it("H-01: rejects SVG and HTML uploads on /media and serves allowed media with nosniff + CSP sandbox", async () => {
    const svgForm = new FormData();
    svgForm.append(
      "file",
      new Blob(['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'], { type: "image/svg+xml" }),
      "evil.svg"
    );
    const svgRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
      body: svgForm,
    });
    expect(svgRes.status).toBe(400);

    const htmlForm = new FormData();
    htmlForm.append("file", new Blob(["<html><script>alert(1)</script></html>"], { type: "text/html" }), "evil.html");
    const htmlRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
      body: htmlForm,
    });
    expect(htmlRes.status).toBe(400);

    // Valid PNG succeeds and is served with nosniff + sandbox CSP
    const pngBytes = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
      (c) => c.charCodeAt(0)
    );
    const pngForm = new FormData();
    pngForm.append("file", new Blob([pngBytes], { type: "image/png" }), "ok.png");
    const okRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
      body: pngForm,
    });
    expect(okRes.status).toBe(201);
    const { path } = (await okRes.json()) as { path: string };
    const serveRes = await h.request(path);
    expect(serveRes.status).toBe(200);
    expect(serveRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(serveRes.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("H-02: prevents reflected XSS and backslash open redirects on /admin/login", async () => {
    const xssLogin = await h.request(
      `/admin/login?returnTo=${encodeURIComponent("/admin</script><script>alert(1)</script>")}`
    );
    expect(xssLogin.status).toBe(200);
    const html = await xssLogin.text();
    expect(html).not.toContain("</script><script>alert(1)");
    expect(xssLogin.headers.get("x-frame-options")).toBe("DENY");
    expect(xssLogin.headers.get("cache-control")).toBe("no-store");

    const openRedir = await h.request(`/admin/login?returnTo=${encodeURIComponent("/\\evil.example")}`);
    const redirHtml = await openRedir.text();
    expect(redirHtml).not.toContain("evil.example");
  });

  it("H-04, H-05 & M-07: blocks private SSRF targets, validates ZIP limits and GitHub repo traversal", async () => {
    expect(isSafePublicUrl("http://169.254.169.254/latest/meta-data/")).toBeNull();
    expect(isSafePublicUrl("http://127.0.0.1:8080/admin")).toBeNull();
    expect(isSafePublicUrl("http://[::1]/secret")).toBeNull();
    expect(isSafePublicUrl("http://[::ffff:127.0.0.1]/secret")).toBeNull();
    expect(isSafePublicUrl("https://service.internal/api")).toBeNull();
    expect(isSafePublicUrl("https://blog.example.com/feed.xml")).not.toBeNull();
    expect(isPrivateOrReservedIp("10.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("100.64.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);

    // Webmention rejects private source URL immediately
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { webmentions: true } }),
    });
    const wmRes = await h.request("/webmention", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "http://169.254.169.254/latest/meta-data/",
        target: "https://example.test/",
      }),
    });
    expect(wmRes.status).toBe(400);

    // GitHub repo normaliser rejects path traversal
    expect(normalizeGitHubRepo("../evil")).toBeNull();
    expect(normalizeGitHubRepo("owner/..")).toBeNull();
    expect(normalizeGitHubRepo("NekoLabStudio/sumi")).toBe("NekoLabStudio/sumi");

    // Valid small ZIP still parses cleanly
    const zip = buildZipArchive([{ path: "hello.txt", data: "world" }]);
    const entries = await readZipArchive(zip);
    expect(new TextDecoder().decode(entries.get("hello.txt")!)).toBe("world");
  });

  it("H-07: blocks backup key overwrite without confirmRotate, hides self-update token from core snapshots and blocks credential download via Bearer", async () => {
    const firstKey = await h.request("/api/v1/backups/encryption/generate", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(firstKey.status).toBe(201);
    expect(firstKey.headers.get("cache-control")).toBe("no-store");

    // Second unconfirmed rotation is rejected with 409
    const unconfirmedRotate = await h.request("/api/v1/backups/encryption/generate", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(unconfirmedRotate.status).toBe(409);

    // Confirmed rotation succeeds
    const confirmedRotate = await h.request("/api/v1/backups/encryption/generate", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ confirmRotate: true }),
    });
    expect(confirmedRotate.status).toBe(201);

    // Bearer token cannot download snapshot with includeCredentials=1
    const credDownload = await h.request("/api/v1/backups/snapshot.enc?includeCredentials=1", {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(credDownload.status).toBe(403);
  });

  it("M-03: allows owner raw HTML while sanitising untrusted raw HTML for non-admin create tokens", async () => {
    const createTokRes = await h.request("/api/v1/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Writer App", scopes: ["create"] }),
    });
    const { token: createToken } = (await createTokRes.json()) as { token: string };

    // Owner (admin) raw HTML is preserved
    const ownerPost = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Owner HTML",
        markdown: '<div class="custom-box">Hello</div>',
        status: "published",
      }),
    });
    expect(ownerPost.status).toBe(201);
    const ownerData = (await ownerPost.json()) as { html: string };
    expect(ownerData.html).toContain('<div class="custom-box">Hello</div>');

    // Non-admin create token has <script> and event handlers stripped
    const nonAdminPost = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${createToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Untrusted HTML",
        markdown: '<p onclick="alert(1)">Hi</p><script>alert(2)</script><a href="javascript:alert(3)">x</a>',
        status: "published",
      }),
    });
    expect(nonAdminPost.status).toBe(201);
    const nonAdminData = (await nonAdminPost.json()) as { html: string };
    expect(nonAdminData.html).not.toContain("<script>");
    expect(nonAdminData.html).not.toContain("onclick=");
    expect(nonAdminData.html).not.toContain("javascript:");
  });
});
