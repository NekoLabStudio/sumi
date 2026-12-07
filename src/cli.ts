#!/usr/bin/env node
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { join, relative, resolve, sep } from "node:path";
import { SUMI_VERSION } from "./env.js";
import { createStandaloneRuntime } from "./adapters/standalone/runtime.js";
import { startStandaloneServer } from "./adapters/standalone/server.js";
import { runMigrations } from "./db/migrations.js";
import {
  clearAuthRateLimit,
  createBearerToken,
  createRecoveryToken,
  disableOwnerTotp,
  getOwnerAuth,
  hasAnyOwnerLoginMethod,
  listActiveTokens,
  setOwnerPassword,
} from "./db/auth.js";
import { hashPassword, validatePassword, validateUsername } from "./auth/password.js";
import { createInterface } from "node:readline/promises";
import { getSiteSettings } from "./db/site.js";
import { listPosts } from "./db/posts.js";
import { collectCustomThemeExportEntries } from "./db/themes.js";
import { listCollectionItems, listCollections } from "./collections/db.js";
import { buildExportBundle } from "./content/export.js";
import { buildZipArchive, type ZipEntryInput } from "./content/zip.js";
import { importV2Bundle, type ImportFileEntry } from "./content/import-v2.js";
import { cmdMcp } from "./cli/mcp.js";
import { cmdMigrate, cmdUpdate } from "./cli/update.js";
import { cmdThemeCheck, cmdThemeDev, cmdThemeInit, cmdThemeRemote } from "./cli/theme-dev.js";
import {
  cmdBackup,
  cmdJobs,
  cmdLists,
  cmdLogin,
  cmdLogout,
  cmdMedia,
  cmdPages,
  cmdPosts,
  cmdReplies,
  cmdSite,
  cmdSites,
} from "./cli/remote.js";

function parseFlags(args: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = args[i + 1];
        if (next && !next.startsWith("--")) {
          flags[arg.slice(2)] = next;
          i++;
        } else {
          flags[arg.slice(2)] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string, envKey?: string): string | undefined {
  const val = flags[key];
  if (typeof val === "string" && val.length > 0) return val;
  if (envKey && process.env[envKey]) return process.env[envKey];
  return undefined;
}

function buildS3ConfigFromEnv() {
  const endpoint = process.env.SUMI_S3_ENDPOINT;
  const bucket = process.env.SUMI_S3_BUCKET;
  const accessKeyId = process.env.SUMI_S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.SUMI_S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return undefined;
  return {
    endpoint,
    bucket,
    region: process.env.SUMI_S3_REGION || "auto",
    accessKeyId,
    secretAccessKey,
  };
}

function runSubprocess(cmd: string, args: string[]): Promise<number> {
  return new Promise((resolveCode) => {
    const child = spawn(cmd, args, { stdio: "inherit" });
    child.on("close", (code) => resolveCode(code ?? 1));
    child.on("error", () => resolveCode(1));
  });
}

function printHelp(): void {
  console.log(`Sumi ${SUMI_VERSION}

Server & local administration:
  sumi serve [--port 3000] [--host 127.0.0.1] [--data-dir ./data] [--site-url https://...]
  sumi deploy [--bucket sumi-media] [--no-r2]
  sumi update [binary|worker] [--check] [--data-dir ./data] [--site <alias>] [--account-id ... --worker-name ... --cf-token ...]
  sumi migrate [--data-dir ./data]
  sumi import <v2-site-dir> [--data-dir ./data]
  sumi export <backup.zip> [--data-dir ./data]
  sumi token create [--name "Inkstead"] [--data-dir ./data]
  sumi auth recover [--data-dir ./data] [--site-url https://...]
  sumi auth reset-password [--username owner] [--password ...] [--clear-2fa] [--data-dir ./data]

Theme development & AI agents:
  sumi theme init [dir] [--from <theme>] [--name "..."]
  sumi theme dev [dir] [--port 3000] [--open]
  sumi theme check [dir] [--json]
  sumi theme push [dir] [--activate] [--site <alias-or-url>]
  sumi theme list | install <owner/repo> | sync <id> | remove <id>
  sumi mcp [--print-config]

Remote site management (pass --site <alias-or-url> or set active site):
  sumi login <url> [--alias <name>] [--token <token>]
  sumi logout [alias]
  sumi sites
  sumi site info | set [--title ...] [--theme ...] [--accent ...] | use <alias>
  sumi posts list | get <id-or-slug> | new [--title ...] [--body ...] [--file ...] [--edit] | edit <id> | delete <id>
  sumi pages list | get <id-or-slug> | new | edit <id> | delete <id>
  sumi lists list | items <name> | add-item <name> --title "..." | delete <name>
  sumi media upload <file>
  sumi replies list | approve <id> | reject <id> | delete <id>
  sumi backup status | run <s3|gdrive> | snapshots <s3|gdrive> | restore <s3|gdrive> <id> --key <key> | download [zip]
  sumi jobs run

General:
  sumi version
  sumi help`);
}

async function cmdServe(flags: Record<string, string | boolean>): Promise<void> {
  const host = getStringFlag(flags, "host", "SUMI_HOST") ?? "127.0.0.1";
  const port = Number(getStringFlag(flags, "port", "SUMI_PORT") ?? 3000);
  const dataDir = resolve(getStringFlag(flags, "data-dir", "SUMI_DATA_DIR") ?? "./data");
  const siteUrl = getStringFlag(flags, "site-url", "SITE_URL");
  const bootstrapToken = getStringFlag(flags, "bootstrap-token", "BOOTSTRAP_TOKEN");

  const handle = await createStandaloneRuntime({
    dataDir,
    siteUrl,
    bootstrapToken,
    s3: buildS3ConfigFromEnv(),
    secrets: process.env as Record<string, string | undefined>,
  });

  await runMigrations(handle.runtime.db);

  // On a brand new site with no tokens or login methods yet, mint an initial admin token once and display it.
  const [tokens, hasLoginMethod] = await Promise.all([
    listActiveTokens(handle.runtime.db),
    hasAnyOwnerLoginMethod(handle.runtime.db),
  ]);
  if (tokens.length === 0 && !hasLoginMethod && !bootstrapToken) {
    const initial = await createBearerToken(handle.runtime.db, {
      name: "Initial admin token",
      scopes: ["admin", "create", "update", "delete", "media"],
    });
    console.log("First run detected. Use this token to sign in at /admin/login and choose a passkey or password:");
    console.log(`  ${initial.token}`);
  }

  const server = await startStandaloneServer(handle, { host, port });
  console.log(`Sumi ${SUMI_VERSION} listening on ${server.url} (data: ${dataDir})`);

  // Run scheduled tasks (scheduled posts, backups, token refresh, theme auto-updates) every 5 minutes,
  // matching Cloudflare Workers' */5 cron trigger.
  const cronTimer = setInterval(() => {
    void handle.runScheduled().catch(() => {});
  }, 5 * 60 * 1000);
  if (typeof cronTimer === "object" && cronTimer && "unref" in cronTimer) {
    (cronTimer as { unref?: () => void }).unref?.();
  }

  const shutdown = async () => {
    clearInterval(cronTimer);
    await server.close();
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function runSubprocessCapture(cmd: string, args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("close", (code) => resolvePromise({ code: code ?? 1, output }));
    child.on("error", (err) => resolvePromise({ code: 1, output: err.message }));
  });
}

async function cmdDeploy(flags: Record<string, string | boolean>): Promise<void> {
  const bucket = getStringFlag(flags, "bucket") ?? "sumi-media";
  const skipR2 = Boolean(flags["no-r2"]);
  console.log("Checking Cloudflare authentication...");
  const whoami = await runSubprocess("npx", ["wrangler", "whoami"]);
  if (whoami !== 0) {
    console.log("Please sign in to Cloudflare first:");
    const login = await runSubprocess("npx", ["wrangler", "login"]);
    if (login !== 0) process.exit(login);
  }

  let r2Available = !skipR2;
  if (r2Available) {
    console.log(`Ensuring R2 bucket '${bucket}' exists...`);
    const r2Res = await runSubprocessCapture("npx", ["wrangler", "r2", "bucket", "create", bucket]);
    if (r2Res.code !== 0 && !/already exists/i.test(r2Res.output)) {
      r2Available = false;
      console.log("\nCloudflare R2 is not enabled on this account yet (10 GB/month free, requires activating R2 once in the Cloudflare Dashboard).");
      console.log("Deploying without R2 media storage for now; text posts, feeds and federation work right away.");
    }
  }

  console.log("Deploying Sumi to Cloudflare Workers...");
  let deployCode: number;
  if (r2Available) {
    deployCode = await runSubprocess("npx", ["wrangler", "deploy"]);
  } else {
    const rawConfig = await readFile(resolve(process.cwd(), "wrangler.jsonc"), "utf8");
    const parsed = JSON.parse(rawConfig.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
    delete parsed.r2_buckets;
    const tmpConfig = join(tmpdir(), `sumi-wrangler-${Date.now()}.json`);
    await writeFile(tmpConfig, JSON.stringify(parsed, null, 2), "utf8");
    try {
      deployCode = await runSubprocess("npx", ["wrangler", "deploy", "--config", tmpConfig]);
    } finally {
      await unlink(tmpConfig).catch(() => {});
    }
  }
  if (deployCode !== 0) process.exit(deployCode);

  console.log("\nDeployed. If this is a new site, set an initial bootstrap token:");
  console.log("  npx wrangler secret put BOOTSTRAP_TOKEN");
  if (!r2Available) {
    console.log("\nTo enable photo and video uploads later:");
    console.log("  1. Activate R2 once at https://dash.cloudflare.com/?to=/:account/r2/overview");
    console.log("  2. Re-run `sumi deploy` to create the bucket and attach the MEDIA binding.");
  }
}

async function walkFiles(dir: string, root: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(full, root)));
    } else if (entry.isFile()) {
      files.push(relative(root, full).split(sep).join("/"));
    }
  }
  return files;
}

async function cmdImport(sourceDir: string, flags: Record<string, string | boolean>): Promise<void> {
  const dataDir = resolve(getStringFlag(flags, "data-dir", "SUMI_DATA_DIR") ?? "./data");
  const root = resolve(sourceDir);
  const relPaths = await walkFiles(root, root);
  const files: ImportFileEntry[] = [];

  for (const rel of relPaths) {
    if (
      rel === "sumi.json" ||
      ((rel.startsWith("content/posts/") ||
        rel.startsWith("content/pages/") ||
        rel.startsWith("content/collections/")) &&
        rel.endsWith(".md"))
    ) {
      files.push({
        path: rel,
        content: await readFile(join(root, rel), "utf8"),
        encoding: "utf8",
      });
    } else if (
      rel.startsWith("content/media/") ||
      rel.startsWith("static/media/") ||
      rel.startsWith("media/")
    ) {
      const buf = await readFile(join(root, rel));
      files.push({
        path: rel,
        content: buf.toString("base64"),
        encoding: "base64",
      });
    } else if (rel.startsWith("themes/")) {
      const buf = await readFile(join(root, rel));
      files.push({
        path: rel,
        content: buf.toString("base64"),
        encoding: "base64",
      });
    }
  }

  const handle = await createStandaloneRuntime({
    dataDir,
    s3: buildS3ConfigFromEnv(),
    enableAlarmTimers: false,
  });
  try {
    await runMigrations(handle.runtime.db);
    const summary = await importV2Bundle(handle.runtime, { files }, "http://localhost:3000");
    console.log(
      `Imported ${summary.importedPosts} posts, ${summary.importedPages} pages, ${summary.importedCollections} lists (${summary.importedCollectionItems} items), ${summary.importedMedia} media files, ${summary.importedThemes} custom themes (${summary.skippedPosts} skipped).`
    );
  } finally {
    await handle.close();
  }
}

async function cmdExport(outPath: string, flags: Record<string, string | boolean>): Promise<void> {
  const dataDir = resolve(getStringFlag(flags, "data-dir", "SUMI_DATA_DIR") ?? "./data");
  const handle = await createStandaloneRuntime({
    dataDir,
    s3: buildS3ConfigFromEnv(),
    enableAlarmTimers: false,
  });
  try {
    await runMigrations(handle.runtime.db);
    const [site, postsRes, pagesRes, repliesRes, collections] = await Promise.all([
      getSiteSettings(handle.runtime.db, "http://localhost:3000"),
      listPosts(handle.runtime.db, { kind: "post", status: "all", limit: 2000 }),
      listPosts(handle.runtime.db, { kind: "page", status: "all", limit: 2000 }),
      listPosts(handle.runtime.db, { kind: "reply", status: "all", limit: 2000 }),
      listCollections(handle.runtime.db),
    ]);
    const collectionsWithItems = await Promise.all(
      collections.map(async (collection) => ({
        collection,
        items: await listCollectionItems(handle.runtime.db, collection.name, { includeDrafts: true }),
      }))
    );

    const bundle = buildExportBundle(site, postsRes.items, pagesRes.items, repliesRes.items, collectionsWithItems);
    const entries: ZipEntryInput[] = bundle.files.map((f) => ({ path: f.path, data: f.content }));

    if (handle.runtime.media?.list) {
      for (const obj of await handle.runtime.media.list("media/")) {
        const loaded = await handle.runtime.media.get(obj.key);
        if (!loaded) continue;
        const data =
          loaded.body instanceof Uint8Array
            ? loaded.body
            : new Uint8Array(await new Response(loaded.body).arrayBuffer());
        const zipPath = obj.key.startsWith("media/") ? `content/${obj.key}` : `content/media/${obj.key}`;
        entries.push({ path: zipPath, data });
      }
    }

    const themeEntries = await collectCustomThemeExportEntries(handle.runtime.db, handle.runtime.media);
    for (const entry of themeEntries) {
      entries.push(entry);
    }

    const zipBytes = buildZipArchive(entries);
    await writeFile(resolve(outPath), zipBytes);
    console.log(`Exported ${entries.length} files to ${resolve(outPath)}.`);
  } finally {
    await handle.close();
  }
}

async function cmdTokenCreate(flags: Record<string, string | boolean>): Promise<void> {
  const dataDir = resolve(getStringFlag(flags, "data-dir", "SUMI_DATA_DIR") ?? "./data");
  const name = getStringFlag(flags, "name") ?? "CLI token";
  const handle = await createStandaloneRuntime({
    dataDir,
    enableAlarmTimers: false,
  });
  try {
    await runMigrations(handle.runtime.db);
    const created = await createBearerToken(handle.runtime.db, {
      name,
      scopes: ["admin", "create", "update", "delete", "media"],
    });
    console.log(created.token);
  } finally {
    await handle.close();
  }
}

async function cmdAuthRecover(flags: Record<string, string | boolean>): Promise<void> {
  const dataDir = resolve(getStringFlag(flags, "data-dir", "SUMI_DATA_DIR") ?? "./data");
  const siteUrlFlag = getStringFlag(flags, "site-url", "SITE_URL");
  const handle = await createStandaloneRuntime({
    dataDir,
    siteUrl: siteUrlFlag,
    enableAlarmTimers: false,
  });
  try {
    await runMigrations(handle.runtime.db);
    const [site, recovery] = await Promise.all([
      getSiteSettings(handle.runtime.db, siteUrlFlag ?? "http://127.0.0.1:3000"),
      createRecoveryToken(handle.runtime.db, { source: "cli", ttlMinutes: 15 }),
    ]);
    await Promise.all([
      clearAuthRateLimit(handle.runtime.db, "login:owner"),
      clearAuthRateLimit(handle.runtime.db, "totp:owner"),
    ]);
    const base = (siteUrlFlag ?? site.url ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
    console.log("One-time admin recovery link (valid for 15 minutes):");
    console.log(`  ${base}/admin/recover?token=${encodeURIComponent(recovery.token)}`);
    console.log("\nOr paste this recovery token on /admin/recover:");
    console.log(`  ${recovery.token}`);
  } finally {
    await handle.close();
  }
}

async function promptHiddenLine(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(prompt);
    } finally {
      rl.close();
    }
  }
  process.stdout.write(prompt);
  return new Promise<string>((resolvePromise, rejectPromise) => {
    let value = "";
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    const onData = (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      for (const ch of str) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolvePromise(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          rejectPromise(new Error("Aborted."));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };
    stdin.on("data", onData);
  });
}

async function cmdAuthResetPassword(flags: Record<string, string | boolean>): Promise<void> {
  const dataDir = resolve(getStringFlag(flags, "data-dir", "SUMI_DATA_DIR") ?? "./data");
  const handle = await createStandaloneRuntime({
    dataDir,
    enableAlarmTimers: false,
  });
  try {
    await runMigrations(handle.runtime.db);
    const existing = await getOwnerAuth(handle.runtime.db);
    let username = getStringFlag(flags, "username") ?? existing.username ?? "";
    let password = getStringFlag(flags, "password") ?? "";

    if (!username) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const entered = await rl.question("Username [owner]: ");
        username = entered.trim() || "owner";
      } finally {
        rl.close();
      }
    }
    if (!password) {
      password = await promptHiddenLine("New password (at least 10 characters): ");
    }

    const validUser = validateUsername(username);
    if (!validUser) {
      console.error("Invalid username.");
      process.exit(1);
    }
    const pwErr = validatePassword(password);
    if (pwErr) {
      console.error(pwErr);
      process.exit(1);
    }

    const passwordHash = await hashPassword(password);
    await setOwnerPassword(handle.runtime.db, { username: validUser, passwordHash });
    if (flags["clear-2fa"]) {
      await disableOwnerTotp(handle.runtime.db);
    }
    await Promise.all([
      clearAuthRateLimit(handle.runtime.db, "login:owner"),
      clearAuthRateLimit(handle.runtime.db, "totp:owner"),
    ]);
    console.log(
      `Password updated for "${validUser}".${flags["clear-2fa"] ? " Two-factor authentication was disabled." : ""}`
    );
  } finally {
    await handle.close();
  }
}

async function main(): Promise<void> {
  const { positionals, flags } = parseFlags(process.argv.slice(2));
  const [command, sub, ...rest] = positionals;

  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }
  if (command === "version" || flags.version) {
    console.log(SUMI_VERSION);
    return;
  }
  if (command === "serve") {
    await cmdServe(flags);
    return;
  }
  if (command === "deploy") {
    await cmdDeploy(flags);
    return;
  }
  if (command === "update") {
    await cmdUpdate(sub, flags);
    return;
  }
  if (command === "migrate") {
    await cmdMigrate(flags);
    return;
  }
  if (command === "import") {
    if (!sub) {
      console.error("Usage: sumi import <v2-site-dir> [--data-dir ./data]");
      process.exit(1);
    }
    await cmdImport(sub, flags);
    return;
  }
  if (command === "export") {
    if (!sub) {
      console.error("Usage: sumi export <backup.zip> [--data-dir ./data]");
      process.exit(1);
    }
    await cmdExport(sub, flags);
    return;
  }
  if (command === "token" && sub === "create") {
    await cmdTokenCreate(flags);
    return;
  }
  if (command === "auth" && sub === "recover") {
    await cmdAuthRecover(flags);
    return;
  }
  if (command === "auth" && sub === "reset-password") {
    await cmdAuthResetPassword(flags);
    return;
  }
  if (command === "mcp") {
    await cmdMcp(flags);
    return;
  }
  if (command === "theme") {
    if (!sub || sub === "help") {
      console.log("Usage: sumi theme <init|dev|check|push|list|install|sync|remove>");
      return;
    }
    if (sub === "init") {
      await cmdThemeInit(rest[0], flags);
      return;
    }
    if (sub === "dev") {
      await cmdThemeDev(rest[0], flags);
      return;
    }
    if (sub === "check") {
      await cmdThemeCheck(rest[0], flags);
      return;
    }
    await cmdThemeRemote(sub, rest, flags);
    return;
  }
  if (command === "login") {
    await cmdLogin(sub, flags);
    return;
  }
  if (command === "logout") {
    await cmdLogout(sub);
    return;
  }
  if (command === "sites") {
    await cmdSites(flags);
    return;
  }
  if (command === "site") {
    await cmdSite(sub, rest, flags);
    return;
  }
  if (command === "posts" || command === "post") {
    await cmdPosts(sub, rest, flags);
    return;
  }
  if (command === "pages" || command === "page") {
    await cmdPages(sub, rest, flags);
    return;
  }
  if (command === "lists" || command === "list") {
    await cmdLists(sub, rest, flags);
    return;
  }
  if (command === "media") {
    await cmdMedia(sub, rest, flags);
    return;
  }
  if (command === "replies" || command === "reply") {
    await cmdReplies(sub, rest, flags);
    return;
  }
  if (command === "backup" || command === "backups") {
    await cmdBackup(sub, rest, flags);
    return;
  }
  if (command === "jobs") {
    await cmdJobs(sub, flags);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
