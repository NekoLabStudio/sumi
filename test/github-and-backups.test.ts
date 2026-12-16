import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptBackupPayload, encryptBackupPayload, generateBackupKeypair } from "../src/backups/crypto.js";
import { isBackupScheduleDue, type BackupTargetSummary } from "../src/backups/engine.js";
import { encodeBase64Bytes } from "../src/github/client.js";
import { createTestHarness, type TestHarness } from "./setup.js";

function b64(text: string): string {
  return encodeBase64Bytes(new TextEncoder().encode(text));
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function makeMockS3Store() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();

  const handler = async (url: URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    // Path style: /<bucket> or /<bucket>/<key...>
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const key = parts.slice(1).map(decodeURIComponent).join("/");

    if (method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const matching = Array.from(objects.entries())
        .filter(([k]) => !prefix || k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      const contents = matching
        .map(([k, v]) => `<Contents><Key>${xmlEscape(k)}</Key><Size>${v.bytes.byteLength}</Size></Contents>`)
        .join("");
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`;
      return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
    }

    if (method === "PUT") {
      const body = init?.body;
      let bytes: Uint8Array;
      if (body instanceof Uint8Array) bytes = body;
      else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
      else if (typeof body === "string") bytes = new TextEncoder().encode(body);
      else bytes = new Uint8Array();
      const ct =
        (init?.headers instanceof Headers
          ? init.headers.get("content-type")
          : (init?.headers as Record<string, string> | undefined)?.["content-type"]) ?? "application/octet-stream";
      objects.set(key, { bytes: new Uint8Array(bytes), contentType: ct });
      return new Response(null, { status: 200 });
    }

    if (method === "GET") {
      const hit = objects.get(key);
      if (!hit) return new Response("Not Found", { status: 404 });
      return new Response(hit.bytes.slice(), {
        status: 200,
        headers: {
          "content-type": hit.contentType,
          "content-length": String(hit.bytes.byteLength),
        },
      });
    }

    if (method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }

    return new Response("Method Not Allowed", { status: 405 });
  };

  return { objects, handler };
}

function makeMockGoogleDrive() {
  interface DriveNode {
    id: string;
    name: string;
    mimeType: string;
    parentId: string;
    bytes?: Uint8Array;
  }
  const nodes = new Map<string, DriveNode>();
  let seq = 1;

  function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
    outer: for (let i = from; i <= haystack.length - needle.length; i += 1) {
      for (let j = 0; j < needle.length; j += 1) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  // Splits a multipart/related upload on byte positions so binary payloads survive intact
  function parseMultipart(body: Uint8Array, contentType: string): { meta: Record<string, unknown>; payload: Uint8Array } {
    const boundary = /boundary=([^\s;]+)/.exec(contentType)?.[1] ?? "";
    const enc = new TextEncoder();
    const headerGap = enc.encode("\r\n\r\n");
    const metaStart = indexOfBytes(body, headerGap) + headerGap.length;
    const metaEnd = indexOfBytes(body, enc.encode(`\r\n--${boundary}`), metaStart);
    const dataStart = indexOfBytes(body, headerGap, metaEnd) + headerGap.length;
    const dataEnd = indexOfBytes(body, enc.encode(`\r\n--${boundary}--`), dataStart);
    const meta = JSON.parse(new TextDecoder().decode(body.subarray(metaStart, metaEnd))) as Record<string, unknown>;
    return { meta, payload: body.slice(dataStart, dataEnd) };
  }

  const handler = async (url: URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.hostname === "www.googleapis.com" && url.pathname === "/oauth2/v3/userinfo") {
      return Response.json({ email: "writer@example.com" });
    }

    if (url.hostname === "www.googleapis.com" && url.pathname === "/drive/v3/files" && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const nameMatch = /name = '([^']+)'/.exec(q);
      const parentMatch = /'([^']+)' in parents/.exec(q);
      const isFolderQuery = q.includes("mimeType = 'application/vnd.google-apps.folder'");
      const notFolderQuery = q.includes("mimeType != 'application/vnd.google-apps.folder'");

      const files = Array.from(nodes.values())
        .filter((n) => {
          if (parentMatch && n.parentId !== parentMatch[1]) return false;
          if (nameMatch && n.name !== nameMatch[1]) return false;
          if (isFolderQuery && n.mimeType !== "application/vnd.google-apps.folder") return false;
          if (notFolderQuery && n.mimeType === "application/vnd.google-apps.folder") return false;
          return true;
        })
        .map((n) => ({
          id: n.id,
          name: n.name,
          mimeType: n.mimeType,
          size: n.bytes ? String(n.bytes.byteLength) : undefined,
        }));
      return Response.json({ files });
    }

    if (url.hostname === "www.googleapis.com" && url.pathname === "/drive/v3/files" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        name: string;
        mimeType: string;
        parents?: string[];
      };
      const id = `gd_${seq++}`;
      nodes.set(id, {
        id,
        name: body.name,
        mimeType: body.mimeType,
        parentId: body.parents?.[0] ?? "root",
      });
      return Response.json({ id });
    }

    if (url.hostname === "www.googleapis.com" && url.pathname.startsWith("/upload/drive/v3/files")) {
      const ct =
        (init?.headers instanceof Headers
          ? init.headers.get("content-type")
          : (init?.headers as Record<string, string> | undefined)?.["Content-Type"]) ?? "";
      const rawBody = init?.body;
      const bytes =
        rawBody instanceof Uint8Array
          ? rawBody
          : rawBody instanceof ArrayBuffer
            ? new Uint8Array(rawBody)
            : new TextEncoder().encode(String(rawBody ?? ""));
      const { meta, payload } = parseMultipart(bytes, ct);
      const existingMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (existingMatch && method === "PATCH") {
        const node = nodes.get(existingMatch[1]!);
        if (node) node.bytes = payload;
        return Response.json({ id: existingMatch[1] });
      }
      const id = `gd_${seq++}`;
      nodes.set(id, {
        id,
        name: String(meta.name ?? "file"),
        mimeType: "application/octet-stream",
        parentId: Array.isArray(meta.parents) ? String(meta.parents[0]) : "root",
        bytes: payload,
      });
      return Response.json({ id });
    }

    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (url.hostname === "www.googleapis.com" && fileMatch) {
      const id = fileMatch[1]!;
      const node = nodes.get(id);
      if (!node) return new Response("Not Found", { status: 404 });
      if (method === "DELETE") {
        nodes.delete(id);
        return new Response(null, { status: 204 });
      }
      if (url.searchParams.get("alt") === "media") {
        return new Response((node.bytes ?? new Uint8Array()).slice(), { status: 200 });
      }
      return Response.json({ id: node.id, name: node.name, trashed: false });
    }

    return new Response("Not Found", { status: 404 });
  };

  return { nodes, handler };
}

describe("GitHub App themes, proactive refresh, and encrypted S3/Google Drive backups", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.setMockFetch(null);
    await h.cleanup();
  });

  it("encrypts with only the public key and decrypts only with the matching recovery key", async () => {
    const keypair = await generateBackupKeypair();
    const other = await generateBackupKeypair();
    const secret = new TextEncoder().encode(JSON.stringify({ privateKey: "rsa-top-secret", posts: 42 }));

    const encrypted = await encryptBackupPayload(secret, keypair.publicKeyJwk, keypair.keyFingerprint);
    const asText = new TextDecoder().decode(encrypted);
    expect(asText).not.toContain("rsa-top-secret");
    expect(asText).toContain(keypair.keyFingerprint);

    const decrypted = await decryptBackupPayload(encrypted, keypair.recoveryKey);
    expect(new TextDecoder().decode(decrypted)).toBe(new TextDecoder().decode(secret));

    await expect(decryptBackupPayload(encrypted, other.recoveryKey)).rejects.toThrow(/recovery key/i);
  });

  it("evaluates flexible backup schedules (6h, daily, weekly, monthly, custom)", () => {
    const base: BackupTargetSummary = {
      provider: "s3",
      configured: true,
      enabled: true,
      cadence: "daily",
      intervalHours: 24,
      scheduleHour: 3,
      scheduleDay: 0,
      retentionMode: "count",
      retentionValue: 30,
      includeCredentials: false,
      includeOwnerCredentials: false,
      lastBackupAt: "2026-12-05T03:05:00.000Z",
      lastSnapshotId: "s1",
      lastStatus: "ok",
      lastError: null,
      updatedAt: "2026-12-05T03:05:00.000Z",
    };

    expect(isBackupScheduleDue(base, "2026-12-05T23:00:00.000Z")).toBe(false);
    expect(isBackupScheduleDue(base, "2026-12-06T03:00:00.000Z")).toBe(true);

    expect(
      isBackupScheduleDue({ ...base, cadence: "every_6_hours", lastBackupAt: "2026-12-05T00:00:00.000Z" }, "2026-12-05T06:00:00.000Z")
    ).toBe(true);
    expect(
      isBackupScheduleDue({ ...base, cadence: "custom", intervalHours: 48, lastBackupAt: "2026-12-05T00:00:00.000Z" }, "2026-12-06T12:00:00.000Z")
    ).toBe(false);
    expect(
      isBackupScheduleDue({ ...base, cadence: "custom", intervalHours: 48, lastBackupAt: "2026-12-05T00:00:00.000Z" }, "2026-12-07T00:00:00.000Z")
    ).toBe(true);
    expect(
      isBackupScheduleDue(
        { ...base, cadence: "weekly", scheduleDay: 0, scheduleHour: 4, lastBackupAt: "2026-11-29T04:10:00.000Z" },
        "2026-12-06T04:05:00.000Z"
      )
    ).toBe(true);
    expect(
      isBackupScheduleDue(
        { ...base, cadence: "monthly", scheduleDay: 15, scheduleHour: 2, lastBackupAt: "2026-11-15T02:10:00.000Z" },
        "2026-12-15T02:01:00.000Z"
      )
    ).toBe(true);
  });

  it("connects a GitHub App with refresh tokens, lists installation repos, proactively refreshes at 30 days, and installs/syncs public and private themes", async () => {
    let headSha = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
    let layoutHtml = "<!doctype html><html><body><h1>V1 Theme</h1>{{ content_for_layout }}</body></html>";
    let refreshCalls = 0;

    await h.setMockFetch(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);
      const auth =
        init?.headers instanceof Headers
          ? init.headers.get("authorization")
          : (init?.headers as Record<string, string> | undefined)?.Authorization ??
            (init?.headers as Record<string, string> | undefined)?.authorization;

      if (urlStr === "https://github.com/login/oauth/access_token") {
        refreshCalls += 1;
        const bodyText = String(init?.body ?? "");
        expect(bodyText).toContain("grant_type=refresh_token");
        expect(bodyText).toContain("client_id=Iv23liTestClient");
        expect(bodyText).not.toContain("client_secret");
        return Response.json({
          access_token: `ghu_rotated_${refreshCalls}`,
          refresh_token: `ghr_rotated_${refreshCalls}`,
          expires_in: 28800,
          refresh_token_expires_in: 15897600,
        });
      }

      if (urlStr === "https://api.github.com/user") {
        return Response.json({ login: "samplewriter", name: "Sample Writer", avatar_url: "https://avatars.example/writer.png" });
      }

      if (urlStr.startsWith("https://api.github.com/user/installations?")) {
        return Response.json({
          installations: [
            {
              id: 77,
              html_url: "https://github.com/settings/installations/77",
              repository_selection: "selected",
              account: { login: "samplewriter" },
            },
          ],
        });
      }

      if (urlStr.startsWith("https://api.github.com/user/installations/77/repositories")) {
        return Response.json({
          repositories: [
            {
              full_name: "samplewriter/private-theme",
              name: "private-theme",
              owner: { login: "samplewriter" },
              private: true,
              default_branch: "main",
              html_url: "https://github.com/samplewriter/private-theme",
              description: "My private theme",
              updated_at: "2026-12-05T10:00:00Z",
            },
          ],
        });
      }

      // Public theme (must work without Authorization header)
      if (url.pathname === "/repos/samplepublisher/public-theme") {
        return Response.json({ full_name: "samplepublisher/public-theme", name: "public-theme", default_branch: "main", owner: { login: "samplepublisher" } });
      }
      if (url.pathname === "/repos/samplepublisher/public-theme/branches/main") {
        return Response.json({ name: "main", commit: { sha: "pubsha1", commit: { tree: { sha: "pubtree1" } } } });
      }
      if (url.pathname === "/repos/samplepublisher/public-theme/git/trees/pubtree1") {
        return Response.json({
          sha: "pubtree1",
          tree: [{ path: "style.css", mode: "100644", type: "blob", sha: "pubcss", size: 20 }],
        });
      }
      if (url.pathname === "/repos/samplepublisher/public-theme/git/blobs/pubcss") {
        return Response.json({ sha: "pubcss", encoding: "base64", content: b64("body{color:navy;}") });
      }

      // Private theme (requires Bearer auth)
      if (url.pathname.startsWith("/repos/samplewriter/private-theme")) {
        if (!auth?.startsWith("Bearer ghu_")) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        if (url.pathname === "/repos/samplewriter/private-theme") {
          return Response.json({ full_name: "samplewriter/private-theme", name: "private-theme", default_branch: "main", owner: { login: "samplewriter" } });
        }
        if (url.pathname === "/repos/samplewriter/private-theme/branches/main") {
          return Response.json({ name: "main", commit: { sha: headSha, commit: { tree: { sha: `tree_${headSha}` } } } });
        }
        if (url.pathname === `/repos/samplewriter/private-theme/git/trees/tree_${headSha}`) {
          return Response.json({
            sha: `tree_${headSha}`,
            tree: [
              { path: "theme/theme.json", mode: "100644", type: "blob", sha: "blob_manifest", size: 80 },
              { path: "theme/layout.liquid", mode: "100644", type: "blob", sha: `blob_layout_${headSha}`, size: 120 },
              { path: "theme/style.css", mode: "100644", type: "blob", sha: "blob_css", size: 40 },
              { path: "theme/public/sampleapp/indieauth/index.html", mode: "100644", type: "blob", sha: "blob_indieauth", size: 60 },
              { path: "theme/public/favicon.ico", mode: "100644", type: "blob", sha: "blob_favicon", size: 16 },
            ],
          });
        }
        if (url.pathname === "/repos/samplewriter/private-theme/git/blobs/blob_manifest") {
          return Response.json({
            sha: "blob_manifest",
            encoding: "base64",
            content: b64(JSON.stringify({ id: "studio-dark", name: "Studio Dark", description: "Private custom theme", feedAccentColor: "#23a6d5" })),
          });
        }
        if (url.pathname === `/repos/samplewriter/private-theme/git/blobs/blob_layout_${headSha}`) {
          return Response.json({ sha: `blob_layout_${headSha}`, encoding: "base64", content: b64(layoutHtml) });
        }
        if (url.pathname === "/repos/samplewriter/private-theme/git/blobs/blob_css") {
          return Response.json({ sha: "blob_css", encoding: "base64", content: b64("body{background:#111;}") });
        }
        if (url.pathname === "/repos/samplewriter/private-theme/git/blobs/blob_indieauth") {
          return Response.json({
            sha: "blob_indieauth",
            encoding: "base64",
            content: b64("<!doctype html><html><body>GitHub IndieAuth</body></html>"),
          });
        }
        if (url.pathname === "/repos/samplewriter/private-theme/git/blobs/blob_favicon") {
          return Response.json({
            sha: "blob_favicon",
            encoding: "base64",
            content: "AAABAAEAAQ==",
          });
        }
      }

      return new Response("Not Found", { status: 404 });
    });

    // 1. Public repo theme works without connecting GitHub
    const pubInstall = await h.request("/api/v1/themes/github", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ repo: "samplepublisher/public-theme" }),
    });
    expect(pubInstall.status).toBe(201);
    const pubTheme = (await pubInstall.json()) as { id: string; source: string; githubCommitSha: string };
    expect(pubTheme.source).toBe("github");
    expect(pubTheme.githubCommitSha).toBe("pubsha1");

    // 2. Connect GitHub App with Device Flow refresh token
    const connRes = await h.request("/api/v1/integrations/github", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        accessToken: "ghu_initial_token",
        refreshToken: "ghr_initial_refresh",
        expiresIn: 28800,
        refreshTokenExpiresIn: 15897600,
        clientId: "Iv23liTestClient",
        appSlug: "sampleapp-sumi",
        authKind: "github_app",
      }),
    });
    expect(connRes.status).toBe(200);
    const connBody = (await connRes.json()) as { connection: Record<string, unknown> };
    expect(connBody.connection.connected).toBe(true);
    expect(connBody.connection.accountLogin).toBe("samplewriter");
    expect(connBody.connection.installUrl).toBe("https://github.com/apps/sampleapp-sumi/installations/new");
    expect(JSON.stringify(connBody)).not.toContain("ghu_initial_token");
    expect(JSON.stringify(connBody)).not.toContain("ghr_initial_refresh");

    // 3. List installation-scoped repositories
    const reposRes = await h.request("/api/v1/integrations/github/repos", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(reposRes.status).toBe(200);
    const reposBody = (await reposRes.json()) as { repos: Array<{ fullName: string }>; installations: Array<{ id: number }> };
    expect(reposBody.installations).toHaveLength(1);
    expect(reposBody.repos[0]?.fullName).toBe("samplewriter/private-theme");

    // An older Worker synced this exact commit before it understood feedAccentColor.
    await h.executeDb(
      `INSERT INTO themes (id, name, source, manifest_json, files_json, github_repo, github_branch,
        github_path, github_commit_sha, updated_at)
       VALUES ('legacy', 'Legacy', 'github', '{"id":"legacy","name":"Legacy"}', '{}',
        'samplewriter/private-theme', 'main', 'theme', ?, ?)`,
      [headSha, new Date().toISOString()]
    );
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const sync = async (id: string) => {
      const response = await h.request(`/api/v1/themes/${id}/sync`, {
        method: "POST", headers, body: JSON.stringify({ force: false }),
      });
      expect(response.status).toBe(200);
      return (await response.json() as { updated: boolean }).updated;
    };
    await h.request("/api/v1/site", { method: "PATCH", headers, body: JSON.stringify({ themeId: "legacy" }) });
    const preview = async () => (await h.request("/_sumi/feed.js")).text();
    expect(await preview()).not.toContain("#23a6d5");
    expect(await sync("legacy")).toBe(true);
    expect(await preview()).toContain("#23a6d5");
    expect(await sync("legacy")).toBe(false);
    // Themes with no explicit accent must also skip repeat downloads.
    expect(await sync(pubTheme.id)).toBe(false);

    // 4. Install private theme from subfolder with autoUpdate enabled
    const privInstall = await h.request("/api/v1/themes/github", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        repo: "samplewriter/private-theme",
        path: "theme",
        autoUpdate: true,
        activate: true,
      }),
    });
    expect(privInstall.status).toBe(201);
    const privTheme = (await privInstall.json()) as { id: string; githubAutoUpdate: boolean; githubCommitSha: string };
    expect(privTheme.id).toBe("studio-dark");
    expect(privTheme.githubAutoUpdate).toBe(true);

    const homeV1 = await h.request("/");
    expect(await homeV1.text()).toContain("V1 Theme");

    // Static HTML and binary favicon from GitHub theme public/ are served at site root
    const ghIndie = await h.request("/sampleapp/indieauth/");
    expect(ghIndie.status).toBe(200);
    expect(await ghIndie.text()).toContain("GitHub IndieAuth");
    const ghFav = await h.request("/favicon.ico");
    expect(ghFav.status).toBe(200);
    expect(ghFav.headers.get("content-type")).toBe("image/x-icon");
    expect(new Uint8Array(await ghFav.arrayBuffer())).toEqual(new Uint8Array([0, 0, 1, 0, 1, 0, 1]));

    // 5. Advance 31 days + update repo commit -> scheduled tick rotates refresh token AND auto-updates theme!
    headSha = "9999888877776666555544443333222211110000";
    layoutHtml = "<!doctype html><html><body><h1>V2 Theme Updated</h1>{{ content_for_layout }}</body></html>";
    const futureIso = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
    const cronSummary = await h.runScheduled(futureIso);
    expect(cronSummary.githubTokenRefreshed).toBe(true);
    expect(cronSummary.githubThemesUpdated).toBe(1);
    expect(refreshCalls).toBeGreaterThanOrEqual(1);

    const homeV2 = await h.request("/");
    expect(await homeV2.text()).toContain("V2 Theme Updated");

    // 6. Verify admin Appearance page uses updated label ("Install a custom theme", not LiquidJS)
    const appearanceRes = await h.request("/admin/appearance", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(appearanceRes.status).toBe(200);
    const appearanceHtml = await appearanceRes.text();
    expect(appearanceHtml).toContain("Install a custom theme");
    expect(appearanceHtml).not.toContain("Install a custom LiquidJS theme");
  });

  it("keeps rotated backups independent and rolls back incomplete media and PDS restores", async () => {
    const s3 = makeMockS3Store();
    await h.setMockFetch(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      return url.hostname === "s3.mock.test" ? s3.handler(url, init) : new Response(null, { status: 404 });
    });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const send = (path: string, body: unknown, method = "POST") =>
      h.request(path, { method, headers, body: JSON.stringify(body) });
    const generate = async (confirmRotate: boolean) => {
      const res = await send("/api/v1/backups/encryption/generate", { confirmRotate });
      expect(res.status).toBe(201);
      return (await res.json() as { recoveryKey: string }).recoveryKey;
    };
    const target = "/api/v1/backups/targets/s3";
    const run = async () => {
      const res = await send(target + "/run", {});
      expect(res.status).toBe(200);
      return await res.json() as { snapshotId: string; uploadedMedia: number };
    };
    const restore = (snapshotId: string, recoveryKey: string) =>
      send(target + "/restore", { snapshotId, recoveryKey });

    const firstKey = await generate(false);
    expect((await send(target, {
      enabled: true, endpoint: "https://s3.mock.test", bucket: "backup", region: "auto",
      accessKeyId: "test", secretAccessKey: "test", includeCredentials: true,
    }, "PUT")).status).toBe(200);
    await send("/api/v1/site", { features: { atprotoPds: true }, pdsConfig: { handle: "example.test", relayUrl: "" } }, "PATCH");
    const session = await send("/xrpc/com.atproto.server.createSession", { identifier: "example.test", password: token });
    const { accessJwt, did } = await session.json() as { accessJwt: string; did: string };
    const upload = await h.request("/xrpc/com.atproto.repo.uploadBlob", {
      method: "POST", headers: { authorization: `Bearer ${accessJwt}`, "content-type": "text/plain" },
      body: "PDS backup sample",
    });
    expect(upload.status).toBe(200);
    const { blob } = await upload.json() as { blob: { ref: { $link: string } } };
    const cid = blob.ref.$link;
    const fd = new FormData();
    fd.append("file", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "test.png");
    const photo = await h.request("/media", { method: "POST", headers: { authorization: headers.authorization }, body: fd });
    expect(photo.status).toBe(201);
    const path = new URL(photo.headers.get("location")!, "https://example.test").pathname;
    const first = await run();
    expect(first.uploadedMedia).toBeGreaterThanOrEqual(2);
    const secondKey = await generate(true);
    await send(target, { includeCredentials: false, includeOwnerCredentials: true }, "PUT");
    const second = await run();
    expect(second.uploadedMedia).toBe(first.uploadedMedia);
    const readSnapshot = async (id: string, key: string) => {
      const bytes = s3.objects.get(`snapshots/${id}/database.enc`)!.bytes;
      return JSON.parse(new TextDecoder().decode(await decryptBackupPayload(bytes, key)));
    };
    const old = await readSnapshot(first.snapshotId, firstKey);
    const current = await readSnapshot(second.snapshotId, secondKey);
    expect(old.tables).toHaveProperty("syndication_credentials");
    expect(old.tables).not.toHaveProperty("owner_auth");
    expect(current.tables).toHaveProperty("owner_auth");
    expect(current.tables).not.toHaveProperty("syndication_credentials");
    expect(old.mediaKeyId).not.toEqual(current.mediaKeyId);

    const clear = async () => {
      await h.deleteMedia(path.slice(1));
      await h.deleteMedia("pds-blobs/" + cid);
      await h.executeDb("DELETE FROM pds_blobs");
    };
    await clear();
    const remote = `objects/${current.mediaKeyId}/pds-blobs/${cid}.enc`;
    const saved = s3.objects.get(remote)!;
    s3.objects.delete(remote);
    expect((await restore(second.snapshotId, secondKey)).status).toBe(409);
    expect(await h.firstDb("SELECT cid FROM pds_blobs")).toBeNull();
    expect((await h.request(path)).status).toBe(404);
    s3.objects.set(remote, { ...saved, bytes: saved.bytes.slice(0, -1) });
    expect((await restore(second.snapshotId, secondKey)).status).toBe(400);
    expect(await h.firstDb("SELECT cid FROM pds_blobs")).toBeNull();
    expect((await h.request(path)).status).toBe(404);
    s3.objects.set(remote, saved);
    for (const [id, key] of [[second.snapshotId, secondKey], [first.snapshotId, firstKey]] as const) {
      await clear();
      expect((await restore(id, key)).status).toBe(200);
      expect((await h.request(path)).status).toBe(200);
      const fetched = await h.request(`/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${cid}`);
      expect(await fetched.text()).toBe("PDS backup sample");
    }
  });

  it("runs encrypted S3 backups with incremental media, retention pruning, and full restore including PDS binary blocks and ActivityPub keys", async () => {
    const s3 = makeMockS3Store();
    await h.setMockFetch(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);
      if (url.hostname === "s3.mock.test") {
        return s3.handler(url, init);
      }
      return new Response("Not Found", { status: 404 });
    });

    // 1. Generate asymmetric recovery key (server keeps only public key)
    const keyRes = await h.request("/api/v1/backups/encryption/generate", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(keyRes.status).toBe(201);
    const { recoveryKey, keyFingerprint } = (await keyRes.json()) as { recoveryKey: string; keyFingerprint: string };
    expect(recoveryKey.startsWith("sumi-bk-")).toBe(true);

    // 2. Seed site state: post, media, ActivityPub actor key and binary PDS block
    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Disaster Recovery Post", markdown: "Never lose this.", status: "published" }),
    });
    expect(postRes.status).toBe(201);

    const fd = new FormData();
    fd.append("file", new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], { type: "image/png" }), "photo.png");
    const mediaRes = await h.request("/api/v1/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: fd,
    });
    expect(mediaRes.status).toBe(201);
    const mediaJson = (await mediaRes.json()) as { path: string };

    const samplePdsBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]);
    await h.executeDb(
      `INSERT OR REPLACE INTO activitypub_keys (actor_handle, key_type, public_jwk, private_jwk, created_at)
       VALUES ('writer', 'rsa', '{"kty":"RSA","n":"pub"}', '{"kty":"RSA","d":"secret-ap-key"}', ?)`,
      [new Date().toISOString()]
    );
    await h.executeDb(
      `INSERT OR REPLACE INTO pds_blocks (cid, bytes, created_at) VALUES (?, ?, ?)`,
      ["bafyreitestblock123", samplePdsBytes, new Date().toISOString()]
    );

    // 3. Configure S3 backup target (keep last 2 snapshots)
    const putS3 = await h.request("/api/v1/backups/targets/s3", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        endpoint: "https://s3.mock.test",
        bucket: "sumi-backups",
        region: "auto",
        prefix: "prod",
        accessKeyId: "AKIA_TEST",
        secretAccessKey: "SUPER_SECRET_S3_KEY",
        cadence: "daily",
        scheduleHour: 3,
        retentionMode: "count",
        retentionValue: 2,
      }),
    });
    expect(putS3.status).toBe(200);

    // Secret key must never leak in GET /api/v1/backups
    const statusRes = await h.request("/api/v1/backups", { headers: { authorization: `Bearer ${token}` } });
    const statusText = await statusRes.text();
    expect(statusText).toContain(keyFingerprint);
    expect(statusText).not.toContain("SUPER_SECRET_S3_KEY");

    // 4. Run 3 backups: verify incremental media sync + retention pruning to 2 snapshots
    const run1 = await h.request("/api/v1/backups/targets/s3/run", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(run1.status).toBe(200);
    const run1Body = (await run1.json()) as { snapshotId: string; uploadedMedia: number };
    expect(run1Body.uploadedMedia).toBeGreaterThanOrEqual(1);

    // Media is stored encrypted, and the readable manifest names no files
    const mediaKey = mediaJson.path.replace(/^\/+/, "");
    const storedKeys = Array.from(s3.objects.keys());
    const encryptedMediaKey = storedKeys.find((k) => k.endsWith(`${mediaKey}.enc`));
    expect(encryptedMediaKey).toBeDefined();
    expect(storedKeys.some((k) => k.endsWith(mediaKey))).toBe(false);
    const storedMedia = s3.objects.get(encryptedMediaKey!)!.bytes;
    expect(new TextDecoder().decode(storedMedia.subarray(0, 15))).toBe("sumi-backup-v2\n");
    const manifestKey = storedKeys.find((k) => k.endsWith(`${run1Body.snapshotId}/manifest.json`))!;
    const manifestText = new TextDecoder().decode(s3.objects.get(manifestKey)!.bytes);
    expect(manifestText).not.toContain(mediaKey);

    await new Promise((r) => setTimeout(r, 15));
    const run2 = await h.request("/api/v1/backups/targets/s3/run", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    const run2Body = (await run2.json()) as { snapshotId: string; uploadedMedia: number };
    expect(run2Body.uploadedMedia).toBe(0);

    await new Promise((r) => setTimeout(r, 15));
    const run3 = await h.request("/api/v1/backups/targets/s3/run", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    const run3Body = (await run3.json()) as { snapshotId: string; prunedSnapshots: number };
    expect(run3Body.prunedSnapshots).toBe(1);

    const snapsRes = await h.request("/api/v1/backups/targets/s3/snapshots", {
      headers: { authorization: `Bearer ${token}` },
    });
    const snapsBody = (await snapsRes.json()) as { items: Array<{ snapshotId: string }> };
    expect(snapsBody.items).toHaveLength(2);
    expect(snapsBody.items[0]?.snapshotId).toBe(run3Body.snapshotId);

    // 5. Simulate disaster: lose the unreferenced upload to the cleanup sweep, then wipe posts, AP keys and PDS blocks
    await h.runScheduled(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString());
    expect((await h.request(mediaJson.path)).status).toBe(404);
    await h.executeDb("DELETE FROM posts");
    await h.executeDb("DELETE FROM activitypub_keys");
    await h.executeDb("DELETE FROM pds_blocks");

    // Wrong key must fail without touching DB
    const badRestore = await h.request("/api/v1/backups/targets/s3/restore", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ snapshotId: run3Body.snapshotId, recoveryKey: "sumi-bk-invalid" }),
    });
    expect(badRestore.status).toBeGreaterThanOrEqual(400);

    // Correct recovery key restores everything cleanly
    const goodRestore = await h.request("/api/v1/backups/targets/s3/restore", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ snapshotId: run3Body.snapshotId, recoveryKey }),
    });
    expect(goodRestore.status).toBe(200);
    const restoreBody = (await goodRestore.json()) as { restoredRows: number };
    expect(restoreBody.restoredRows).toBeGreaterThan(0);

    const postsAfter = await h.queryDb<{ title: string }>("SELECT title FROM posts");
    expect(postsAfter.some((p) => p.title === "Disaster Recovery Post")).toBe(true);

    const apKeyAfter = await h.firstDb<{ private_jwk: string }>(
      "SELECT private_jwk FROM activitypub_keys WHERE actor_handle = 'writer' AND key_type = 'rsa'"
    );
    expect(apKeyAfter?.private_jwk).toContain("secret-ap-key");

    const pdsBlockAfter = await h.firstDb<{ bytes: Uint8Array }>(
      "SELECT bytes FROM pds_blocks WHERE cid = 'bafyreitestblock123'"
    );
    expect(Array.from(new Uint8Array(pdsBlockAfter!.bytes))).toEqual(Array.from(samplePdsBytes));

    const mediaCheck = await h.request(mediaJson.path);
    expect(mediaCheck.status).toBe(200);
    expect(mediaCheck.headers.get("content-type")).toContain("image/png");
    expect(Array.from(new Uint8Array(await mediaCheck.arrayBuffer()))).toEqual([1, 2, 3, 4, 5, 6]);

    // Legacy snapshots used the original media path without an encryption key directory.
    const database = s3.objects.get(`prod/snapshots/${run3Body.snapshotId}/database.enc`)!;
    const legacy = JSON.parse(new TextDecoder().decode(await decryptBackupPayload(database.bytes, recoveryKey)));
    delete legacy.mediaKeyId;
    const keyRow = await h.firstDb<{ public_key_jwk: string }>("SELECT public_key_jwk FROM backup_encryption");
    database.bytes = await encryptBackupPayload(new TextEncoder().encode(JSON.stringify(legacy)), JSON.parse(keyRow!.public_key_jwk));
    s3.objects.set(`prod/${mediaKey}.enc`, s3.objects.get(encryptedMediaKey!)!);
    await h.deleteMedia(mediaKey);
    const legacyRestore = await h.request("/api/v1/backups/targets/s3/restore", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ snapshotId: run3Body.snapshotId, recoveryKey }),
    });
    expect(legacyRestore.status).toBe(200);
    expect((await h.request(mediaJson.path)).status).toBe(200);
  });

  it("backs up and restores via Google Drive and proactively refreshes the Google OAuth token at 30 days without client_secret", async () => {
    const gdrive = makeMockGoogleDrive();
    let googleRefreshCalls = 0;

    await h.setMockFetch(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);

      if (urlStr === "https://oauth2.googleapis.com/token") {
        googleRefreshCalls += 1;
        const bodyText = String(init?.body ?? "");
        expect(bodyText).toContain("grant_type=refresh_token");
        expect(bodyText).toContain("client_id=google-ios-client.apps.googleusercontent.com");
        expect(bodyText).not.toContain("client_secret");
        return Response.json({
          access_token: `ya29_fresh_${googleRefreshCalls}`,
          expires_in: 3600,
        });
      }

      if (url.hostname === "www.googleapis.com") {
        return gdrive.handler(url, init);
      }
      return new Response("Not Found", { status: 404 });
    });

    const keyRes = await h.request("/api/v1/backups/encryption/generate", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    const { recoveryKey } = (await keyRes.json()) as { recoveryKey: string };

    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Google Drive Snapshot Post", markdown: "Stored in Drive.", status: "published" }),
    });

    const connectRes = await h.request("/api/v1/backups/targets/gdrive", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        folderName: "Sumi Backups",
        accessToken: "ya29_initial",
        refreshToken: "1//refresh_ios_token",
        expiresIn: 3600,
        clientId: "google-ios-client.apps.googleusercontent.com",
        cadence: "weekly",
        scheduleDay: 0,
        scheduleHour: 3,
        retentionMode: "days",
        retentionValue: 90,
      }),
    });
    expect(connectRes.status).toBe(200);
    const connJson = (await connectRes.json()) as { target: BackupTargetSummary };
    expect(connJson.target.gdrive?.accountEmail).toBe("writer@example.com");

    const runRes = await h.request("/api/v1/backups/targets/gdrive/run", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as { snapshotId: string };

    const snapsRes = await h.request("/api/v1/backups/targets/gdrive/snapshots", {
      headers: { authorization: `Bearer ${token}` },
    });
    const snapsJson = (await snapsRes.json()) as { items: Array<{ snapshotId: string }> };
    expect(snapsJson.items.some((s) => s.snapshotId === runJson.snapshotId)).toBe(true);

    // Wipe posts and restore from Google Drive
    await h.executeDb("DELETE FROM posts");
    const restoreRes = await h.request("/api/v1/backups/targets/gdrive/restore", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ snapshotId: runJson.snapshotId, recoveryKey }),
    });
    expect(restoreRes.status).toBe(200);
    const restoredPosts = await h.queryDb<{ title: string }>("SELECT title FROM posts");
    expect(restoredPosts.some((p) => p.title === "Google Drive Snapshot Post")).toBe(true);

    // Advance 31 days -> proactive Google Drive refresh + scheduled backup fire!
    const futureIso = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
    const cron = await h.runScheduled(futureIso);
    expect(cron.googleDriveTokenRefreshed).toBe(true);
    expect(cron.backupsRun?.some((b) => b.provider === "gdrive" && b.status === "ok")).toBe(true);
    expect(googleRefreshCalls).toBeGreaterThanOrEqual(1);
  });
});
