import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStandaloneRuntime } from "../src/adapters/standalone/runtime.js";
import { startStandaloneServer } from "../src/adapters/standalone/server.js";
import { runMigrations } from "../src/db/migrations.js";
import { createBearerToken } from "../src/db/auth.js";
import { updateSiteSettings } from "../src/db/site.js";
import { createPost } from "../src/db/posts.js";
import { upsertWebmention } from "../src/webmentions/db.js";
import { upsertCollection } from "../src/collections/db.js";
import { createApp } from "../src/routes.js";
import {
  checkLocalTheme,
  cmdThemeInit,
  cmdThemeRemote,
  loadLocalThemeDir,
  seedThemeDevSite,
} from "../src/cli/theme-dev.js";
import { createCliMcpServer } from "../src/cli/mcp.js";
import { cmdMigrate, cmdUpdate, detectBinaryAssetName } from "../src/cli/update.js";
import { sha256HexBytes } from "../src/updates/engine.js";
import {
  cmdBackup,
  cmdLists,
  cmdLogin,
  cmdLogout,
  cmdMedia,
  cmdPages,
  cmdPosts,
  cmdReplies,
  cmdSite,
  cmdSites,
} from "../src/cli/remote.js";
import { loadCliConfig } from "../src/cli/config.js";

async function captureLogs(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  });
  try {
    await fn();
    return lines.join("\n");
  } finally {
    spy.mockRestore();
  }
}

describe("Sumi CLI: theme dev tooling and remote site management", () => {
  const cleanupFns: Array<() => Promise<void>> = [];
  const prevConfigDir = process.env.SUMI_CONFIG_DIR;

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop()!;
      await fn();
    }
    if (prevConfigDir === undefined) {
      delete process.env.SUMI_CONFIG_DIR;
    } else {
      process.env.SUMI_CONFIG_DIR = prevConfigDir;
    }
  });

  it("scaffolds a local theme with theme init, validates every route with theme check and catches template errors", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "sumi-cli-theme-"));
    cleanupFns.push(() => rm(workDir, { recursive: true, force: true }));

    const themeDir = join(workDir, "studio-notes");
    await captureLogs(() => cmdThemeInit(themeDir, { from: "editorial", name: "Studio Notes" }));

    const bundle = await loadLocalThemeDir(themeDir);
    expect(bundle.id).toBe("studio-notes");
    expect(bundle.name).toBe("Studio Notes");
    expect(bundle.files["layout.liquid"]).toBeTruthy();
    expect(bundle.files["home.liquid"]).toBeTruthy();
    expect(bundle.files["styles.css"]).toBeTruthy();

    // Add public/ static HTML, binary PNG and custom Liquid page and verify loadLocalThemeDir + checkLocalTheme
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await mkdir(join(themeDir, "public", "sampleapp", "indieauth"), { recursive: true });
    await mkdir(join(themeDir, "public", "assets"), { recursive: true });
    await writeFile(
      join(themeDir, "public", "sampleapp", "indieauth", "index.html"),
      "<!doctype html><html><body>IndieAuth</body></html>",
      "utf8"
    );
    await writeFile(
      join(themeDir, "public", "sampleapp", "index.liquid"),
      "<!doctype html><html><body>{{ site.title }} Sample App</body></html>",
      "utf8"
    );
    await writeFile(join(themeDir, "public", "assets", "icon.png"), pngBytes);

    const bundleWithPublic = await loadLocalThemeDir(themeDir);
    expect(bundleWithPublic.files["public/sampleapp/indieauth/index.html"]).toContain("IndieAuth");
    expect(bundleWithPublic.files["public/assets/icon.png"]?.startsWith("base64:")).toBe(true);

    const okResult = await checkLocalTheme(themeDir);
    expect(okResult.ok).toBe(true);
    expect(okResult.errors).toEqual([]);
    expect(okResult.routesChecked).toBeGreaterThanOrEqual(11);

    // Introduce a Liquid syntax error and verify checkLocalTheme flags it
    await writeFile(join(themeDir, "home.liquid"), "{% if posts %}\n<p>Unclosed block\n", "utf8");
    const badResult = await checkLocalTheme(themeDir);
    expect(badResult.ok).toBe(false);
    expect(badResult.errors.some((e) => e.includes("home.liquid"))).toBe(true);
  });

  it("seeds rich dummy content for local theme preview (posts, pagination, comments, pages, lists and sample media)", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "sumi-cli-seed-"));
    const handle = await createStandaloneRuntime({
      dataDir,
      siteUrl: "http://127.0.0.1:4100",
      enableAlarmTimers: false,
      enableImageProcessing: false,
    });
    cleanupFns.push(async () => {
      await handle.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    const sample = await seedThemeDevSite(handle.runtime, "http://127.0.0.1:4100");
    const app = createApp(handle.runtime);
    const checkPaths = [
      "/",
      "/page/2/",
      sample.essayPath,
      sample.pagePath,
      sample.categoryPath,
      sample.listPath,
      "/media/sample-landscape.svg",
    ];
    for (const p of checkPaths) {
      const res = await app.fetch(new Request(`http://127.0.0.1:4100${p}`));
      expect(res.status, `GET ${p}`).toBe(200);
    }

    const essayHtml = await (await app.fetch(new Request(`http://127.0.0.1:4100${sample.essayPath}`))).text();
    expect(essayHtml).toContain("Small websites built to last");
    expect(essayHtml).toContain("Mateo Silva");
  });

  it("manages a hosted Sumi site end-to-end via CLI commands (login, site, posts, pages, lists, media, replies, themes, backups)", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "sumi-cli-remote-data-"));
    const cfgDir = await mkdtemp(join(tmpdir(), "sumi-cli-remote-cfg-"));
    process.env.SUMI_CONFIG_DIR = cfgDir;

    const handle = await createStandaloneRuntime({
      dataDir,
      enableAlarmTimers: false,
      enableImageProcessing: false,
    });
    const server = await startStandaloneServer(handle, { host: "127.0.0.1", port: 0 });
    cleanupFns.push(async () => {
      await server.close();
      await handle.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(cfgDir, { recursive: true, force: true });
    });

    await runMigrations(handle.runtime.db);
    await updateSiteSettings(
      handle.runtime.db,
      { title: "Hosted Test Site", author: "Writer", url: server.url },
      server.url
    );
    const { token } = await createBearerToken(handle.runtime.db, {
      name: "CLI Test",
      scopes: ["admin", "create", "update", "delete", "media"],
    });

    // 1. Login and profile store
    await captureLogs(() => cmdLogin(server.url, { token, alias: "testsite" }));
    const savedCfg = await loadCliConfig();
    expect(savedCfg.active).toBe("testsite");
    expect(savedCfg.sites.testsite?.url).toBe(server.url);

    const sitesJson = JSON.parse(await captureLogs(() => cmdSites({ json: true }))) as Array<{
      alias: string;
      active: boolean;
    }>;
    expect(sitesJson.some((s) => s.alias === "testsite" && s.active)).toBe(true);

    // 2. Site info & settings update
    const infoBefore = JSON.parse(await captureLogs(() => cmdSite("info", [], { json: true }))) as {
      site: { title: string };
    };
    expect(infoBefore.site.title).toBe("Hosted Test Site");

    await captureLogs(() => cmdSite("set", [], { title: "Renamed From CLI", about: "Fast and calm" }));
    const infoAfter = JSON.parse(await captureLogs(() => cmdSite("info", [], { json: true }))) as {
      site: { title: string; description: string };
    };
    expect(infoAfter.site.title).toBe("Renamed From CLI");
    expect(infoAfter.site.description).toBe("Fast and calm");

    // 3. Posts CRUD (including frontmatter file import)
    const mdFile = join(cfgDir, "draft.md");
    await writeFile(
      mdFile,
      `---\ntitle: "CLI Post"\ncategories:\n  - Notes\n  - CLI\n---\n\nHello from a Markdown file.\n`,
      "utf8"
    );
    const createdPost = JSON.parse(await captureLogs(() => cmdPosts("new", [], { file: mdFile, json: true }))) as {
      id: string;
      title: string;
      categories: string[];
    };
    expect(createdPost.title).toBe("CLI Post");
    expect(createdPost.categories).toEqual(["Notes", "CLI"]);

    const postList = JSON.parse(await captureLogs(() => cmdPosts("list", [], { json: true }))) as Array<{ id: string }>;
    expect(postList.some((p) => p.id === createdPost.id)).toBe(true);

    await captureLogs(() => cmdPosts("edit", [createdPost.id], { title: "CLI Post Edited" }));
    const fetchedPost = JSON.parse(await captureLogs(() => cmdPosts("get", [createdPost.id], { json: true }))) as {
      title: string;
    };
    expect(fetchedPost.title).toBe("CLI Post Edited");

    // 4. Pages CRUD
    const createdPage = JSON.parse(
      await captureLogs(() => cmdPages("new", [], { title: "Uses", slug: "uses", body: "My setup.", json: true }))
    ) as { id: string; slug: string };
    expect(createdPage.slug).toBe("uses");
    await captureLogs(() => cmdPages("delete", [createdPage.id], {}));

    // 5. Media upload (valid 1x1 PNG; SVG uploads are blocked for security)
    const samplePngPath = join(cfgDir, "photo.png");
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64"
    );
    await writeFile(samplePngPath, tinyPng);
    const uploaded = JSON.parse(await captureLogs(() => cmdMedia("upload", [samplePngPath], { json: true }))) as {
      url: string;
    };
    expect(uploaded.url).toContain("/media/");

    // 6. Lists
    await upsertCollection(handle.runtime.db, {
      name: "reading",
      title: "Reading",
      path: "/reading/",
      visibility: "public",
    });
    const listsOut = JSON.parse(await captureLogs(() => cmdLists("list", [], { json: true }))) as Array<{ name: string }>;
    expect(listsOut.map((c) => c.name)).toContain("reading");
    await captureLogs(() => cmdLists("add-item", ["reading"], { title: "Sample Novel", body: "Sample book description." }));
    const listItems = JSON.parse(await captureLogs(() => cmdLists("items", ["reading"], { json: true }))) as Array<{
      title: string;
    }>;
    expect(listItems.map((i) => i.title)).toContain("Sample Novel");

    // 7. Replies / comments moderation
    const seededPost = await createPost(
      handle.runtime.db,
      { title: "Comment Target", markdown: "Leave a note.", status: "published" },
      "dated"
    );
    const wm = await upsertWebmention(handle.runtime.db, {
      postId: seededPost.id,
      targetUrl: `${server.url}${seededPost.urlPath}`,
      sourceUrl: "https://friend.example/reply/1",
      kind: "reply",
      authorName: "Friend",
      contentText: "Nice post!",
      status: "pending",
    });
    await captureLogs(() => cmdReplies("approve", [wm.id], {}));
    const approvedList = JSON.parse(
      await captureLogs(() => cmdReplies("list", [], { status: "approved", json: true }))
    ) as Array<{ id: string }>;
    expect(approvedList.some((m) => m.id === wm.id)).toBe(true);

    // 8. Theme push -> list -> remove
    const localThemeDir = join(cfgDir, "cli-pushed-theme");
    await captureLogs(() => cmdThemeInit(localThemeDir, { from: "minimal", name: "CLI Pushed Theme" }));
    await captureLogs(() => cmdThemeRemote("push", [localThemeDir], { activate: true }));
    const themesJson = JSON.parse(await captureLogs(() => cmdThemeRemote("list", [], { json: true }))) as Array<{
      id: string;
    }>;
    expect(themesJson.some((t) => t.id === "cli-pushed-theme")).toBe(true);
    const siteWithTheme = JSON.parse(await captureLogs(() => cmdSite("info", [], { json: true }))) as {
      site: { themeId: string };
    };
    expect(siteWithTheme.site.themeId).toBe("cli-pushed-theme");

    // Switch back to editorial and remove the custom theme
    await captureLogs(() => cmdSite("set", [], { theme: "editorial" }));
    await captureLogs(() => cmdThemeRemote("remove", ["cli-pushed-theme"], {}));

    // 9. Backup status
    const backupStatus = JSON.parse(await captureLogs(() => cmdBackup("status", [], { json: true }))) as {
      encryption: { configured: boolean };
    };
    expect(backupStatus.encryption.configured).toBe(false);

    // 10. Delete post & logout
    await captureLogs(() => cmdPosts("delete", [createdPost.id], {}));
    await captureLogs(() => cmdLogout("testsite"));
    const cfgAfterLogout = await loadCliConfig();
    expect(cfgAfterLogout.sites.testsite).toBeUndefined();
    const rawFile = await readFile(join(cfgDir, "sites.json"), "utf8");
    expect(rawFile).not.toContain(token);
  });

  it("serves offline Sumi docs and local theme validation through the CLI MCP server", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "sumi-cli-mcp-"));
    const prevAllowAny = process.env.SUMI_MCP_ALLOW_ANY_DIR;
    process.env.SUMI_MCP_ALLOW_ANY_DIR = "1";
    cleanupFns.push(async () => {
      if (prevAllowAny === undefined) delete process.env.SUMI_MCP_ALLOW_ANY_DIR;
      else process.env.SUMI_MCP_ALLOW_ANY_DIR = prevAllowAny;
      await rm(workDir, { recursive: true, force: true });
    });

    const server = createCliMcpServer();
    const initResp = await server.handleMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      undefined
    );
    expect(initResp && "result" in initResp).toBe(true);
    expect((initResp as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("sumi-cli");

    // docs_search & docs_read work offline
    const searchResp = await server.handleMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "docs_search", arguments: { query: "theme.json" } } },
      undefined
    );
    const searchData = JSON.parse(
      (searchResp as { result: { content: Array<{ text: string }> } }).result.content[0]!.text
    ) as { matches: Array<{ slug: string }> };
    expect(searchData.matches.some((m) => m.slug === "start/themes")).toBe(true);

    const docReadResp = await server.handleMessage(
      { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "sumi://docs/start/themes" } },
      undefined
    );
    expect((docReadResp as { result: { contents: Array<{ text: string }> } }).result.contents[0]!.text).toContain(
      "sumi theme dev"
    );

    // theme_init & theme_check over MCP
    const themeDir = join(workDir, "mcp-theme");
    const initThemeResp = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "theme_init", arguments: { dir: themeDir, from: "minimal", name: "MCP Theme" } },
      },
      undefined
    );
    const initThemeResult = JSON.parse(
      (initThemeResp as { result: { content: Array<{ text: string }> } }).result.content[0]!.text
    ) as { id: string; fileCount: number };
    expect(initThemeResult.id).toBe("mcp-theme");
    expect(initThemeResult.fileCount).toBeGreaterThan(3);

    const checkResp = await server.handleMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "theme_check", arguments: { dir: themeDir } } },
      undefined
    );
    const checkResult = JSON.parse(
      (checkResp as { result: { content: Array<{ text: string }>; isError?: boolean } }).result.content[0]!.text
    ) as { ok: boolean; routesChecked: number };
    expect(checkResult.ok).toBe(true);
    expect(checkResult.routesChecked).toBeGreaterThanOrEqual(6);
  });

  it("runs sumi migrate and supports sumi update for both self-hosted binary and Cloudflare Worker", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "sumi-cli-update-"));
    cleanupFns.push(() => rm(workDir, { recursive: true, force: true }));

    // 1. sumi migrate creates/migrates SQLite cleanly
    const dataDir = join(workDir, "data");
    const migOut = JSON.parse(await captureLogs(() => cmdMigrate({ "data-dir": dataDir, json: true }))) as {
      ok: boolean;
      applied: string[];
    };
    expect(migOut.ok).toBe(true);
    expect(migOut.applied.length).toBeGreaterThan(0);

    // Second run is idempotent (0 new migrations)
    const migAgain = JSON.parse(await captureLogs(() => cmdMigrate({ "data-dir": dataDir, json: true }))) as {
      applied: string[];
    };
    expect(migAgain.applied).toEqual([]);

    // 2. sumi update binary with Ed25519 signature + SHA-256 verification into --target
    expect(detectBinaryAssetName("darwin", "arm64")).toBe("sumi-darwin-arm64");
    expect(detectBinaryAssetName("linux", "x64")).toBe("sumi-linux-x64");
    expect(detectBinaryAssetName("linux", "arm64")).toBe("sumi-linux-arm64");
    expect(detectBinaryAssetName("win32", "x64")).toBe("sumi-windows-x64.exe");
    expect(detectBinaryAssetName("darwin", "x64")).toBeNull();
    const assetName = detectBinaryAssetName();
    expect(assetName).toBeTruthy();
    const fakeBin = new TextEncoder().encode("#!/bin/sh\necho sumi-3.3.0\n");
    const fakeBinHash = await sha256HexBytes(fakeBin);
    const fakeWorker = new TextEncoder().encode("export default { fetch() { return new Response('ok'); } };");
    const fakeWorkerHash = await sha256HexBytes(fakeWorker);
    const sumsText = `${fakeBinHash}  ${assetName}\n${fakeWorkerHash}  sumi-worker.js\n`;

    const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const publicKeySpkiB64 = Buffer.from(
      (await crypto.subtle.exportKey("spki", kp.publicKey)) as ArrayBuffer
    ).toString("base64");
    const sumsSig = Buffer.from(
      (await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(sumsText))) as ArrayBuffer
    ).toString("base64");

    let cfUploaded = false;
    let healthWarmed = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oss.nekolab.studio/sumi/latest.json") {
        return new Response(
          JSON.stringify({
            version: "3.3.0",
            major: 3,
            tag: "v3.3.0",
            prerelease: false,
            workerUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.3.0/sumi-worker.js",
            checksumsUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.3.0/SHA256SUMS.txt",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith(`/${assetName}`)) {
        return new Response(fakeBin, { status: 200 });
      }
      if (url.endsWith("/sumi-worker.js")) {
        return new Response(fakeWorker, { status: 200 });
      }
      if (url.endsWith("/SHA256SUMS.txt")) {
        return new Response(sumsText, { status: 200 });
      }
      if (url.endsWith("/SHA256SUMS.txt.sig")) {
        return new Response(sumsSig, { status: 200 });
      }
      if (url === "https://api.cloudflare.com/client/v4/accounts/acct_cli/workers/scripts/my-site") {
        cfUploaded = true;
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === "https://my-site.example/api/v1/health") {
        healthWarmed = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const targetBin = join(workDir, "sumi");
    const binResult = JSON.parse(
      await captureLogs(() => cmdUpdate("binary", { target: targetBin, json: true }, mockFetch, { publicKeySpkiB64 }))
    ) as { ok: boolean; toVersion: string };
    expect(binResult.ok).toBe(true);
    expect(binResult.toVersion).toBe("3.3.0");
    expect(await readFile(targetBin, "utf8")).toContain("sumi-3.3.0");

    // 3. sumi update worker directly via Cloudflare REST API
    const workerResult = JSON.parse(
      await captureLogs(() =>
        cmdUpdate(
          "worker",
          {
            "account-id": "acct_cli",
            "worker-name": "my-site",
            "cf-token": "cf_tok",
            "site-url": "https://my-site.example",
            json: true,
          },
          mockFetch,
          { publicKeySpkiB64 }
        )
      )
    ) as { ok: boolean; toVersion: string; healthWarmed: boolean };
    expect(workerResult.ok).toBe(true);
    expect(workerResult.toVersion).toBe("3.3.0");
    expect(workerResult.healthWarmed).toBe(true);
    expect(cfUploaded).toBe(true);
    expect(healthWarmed).toBe(true);
  });

  it("support/prepare-release.sh bumps versions and rolls upgrade notes cleanly", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "sumi-prepare-release-"));
    cleanupFns.push(() => rm(workDir, { recursive: true, force: true }));

    await mkdir(join(workDir, "support"), { recursive: true });
    await mkdir(join(workDir, "src"), { recursive: true });
    await mkdir(join(workDir, "docs", "upgrading"), { recursive: true });

    await copyFile(join(process.cwd(), "support", "prepare-release.sh"), join(workDir, "support", "prepare-release.sh"));
    await writeFile(join(workDir, "src", "env.ts"), 'export const SUMI_VERSION = "3.0.0-alpha.1";\n', "utf8");
    await writeFile(join(workDir, "package.json"), JSON.stringify({ name: "sumi", version: "3.0.0-alpha.1" }, null, 2) + "\n", "utf8");
    await writeFile(
      join(workDir, "package-lock.json"),
      JSON.stringify({ name: "sumi", version: "3.0.0-alpha.1", packages: { "": { name: "sumi", version: "3.0.0-alpha.1" } } }, null, 2) + "\n",
      "utf8"
    );
    await writeFile(
      join(workDir, "docs", "upgrading", "next.md"),
      "# Sumi 3.0.0\n\nFirst stable v3 release.\n",
      "utf8"
    );
    await writeFile(
      join(workDir, "docs", "upgrading", "index.md"),
      "# Upgrading\n\n## Versions\n\n<!-- newest-first -->\n- [Sumi 2.4.1](/upgrading/2.4.1/)\n",
      "utf8"
    );

    // 1. Prerelease updates versions without consuming docs/upgrading/next.md
    execFileSync("bash", [join(workDir, "support", "prepare-release.sh"), "3.0.0-beta.1"], { cwd: workDir });
    expect(await readFile(join(workDir, "src", "env.ts"), "utf8")).toContain('SUMI_VERSION = "3.0.0-beta.1"');
    expect(JSON.parse(await readFile(join(workDir, "package.json"), "utf8")).version).toBe("3.0.0-beta.1");
    expect(await readFile(join(workDir, "docs", "upgrading", "next.md"), "utf8")).toContain("First stable v3 release.");

    // 2. Stable release bumps versions, rolls next.md -> 3.0.0.md, resets next.md and updates index.md
    execFileSync("bash", [join(workDir, "support", "prepare-release.sh"), "3.0.0"], { cwd: workDir });
    expect(await readFile(join(workDir, "src", "env.ts"), "utf8")).toContain('SUMI_VERSION = "3.0.0"');
    expect(JSON.parse(await readFile(join(workDir, "package.json"), "utf8")).version).toBe("3.0.0");
    const lock = JSON.parse(await readFile(join(workDir, "package-lock.json"), "utf8")) as {
      version: string;
      packages: { "": { version: string } };
    };
    expect(lock.version).toBe("3.0.0");
    expect(lock.packages[""].version).toBe("3.0.0");
    expect(await readFile(join(workDir, "docs", "upgrading", "3.0.0.md"), "utf8")).toContain("# Sumi 3.0.0\n\nFirst stable v3 release.");
    expect(await readFile(join(workDir, "docs", "upgrading", "next.md"), "utf8")).toContain("Nothing yet.");
    const idx = await readFile(join(workDir, "docs", "upgrading", "index.md"), "utf8");
    expect(idx).toContain("<!-- newest-first -->\n- [Sumi 3.0.0](/upgrading/3.0.0/)\n- [Sumi 2.4.1](/upgrading/2.4.1/)");
  });
});

describe("Cloudflare Worker self-update", () => {
  it("uploads with the same compatibility settings as wrangler.jsonc", async () => {
    const { CLOUDFLARE_COMPATIBILITY_DATE } = await import("../src/updates/engine.js");
    const wrangler = await readFile(join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");
    expect(wrangler).toContain(`"compatibility_date": "${CLOUDFLARE_COMPATIBILITY_DATE}"`);
    expect(wrangler).toContain(`"compatibility_flags": ["nodejs_compat"]`);
  });
});

describe("sumi deploy", () => {
  it("deploys without R2 from a config Wrangler resolves like the original", async () => {
    const { writeDeployConfigWithoutR2 } = await import("../src/cli/deploy.js");
    const project = await mkdtemp(join(tmpdir(), "sumi-deploy-"));
    try {
      await copyFile(join(import.meta.dirname, "..", "wrangler.jsonc"), join(project, "wrangler.jsonc"));
      const configPath = await writeDeployConfigWithoutR2(project);
      const config = JSON.parse(await readFile(configPath, "utf8")) as { main: string; r2_buckets?: unknown };
      expect(config.r2_buckets).toBeUndefined();
      // Wrangler resolves `main` from the config file's folder, which must be the project
      expect(join(configPath, "..")).toBe(project);
      expect(config.main).toBe("src/index.ts");
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });
});
