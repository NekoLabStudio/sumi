// Rehearse a dated v2 build in isolation before optionally loading a fresh staging Worker.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createStandaloneRuntime } from "../dist/node/adapters/standalone/runtime.js";
import { createBearerToken } from "../dist/node/db/auth.js";
import { runMigrations } from "../dist/node/db/migrations.js";
import { createApp } from "../dist/node/routes.js";
import { parseFrontmatter } from "../dist/node/content/frontmatter.js";
import { isAllowedThemeFile } from "../dist/node/themes/files.js";
import { readMediaBody } from "../dist/node/media/body.js";
import { sweepAbandonedMedia } from "../dist/node/media/cleanup.js";
import { encryptBackupPayload, decryptBackupPayload } from "../dist/node/backups/crypto.js";
import { exportEncryptedSnapshotBytes, generateAndStoreBackupEncryptionKey, applyDecryptedSnapshot } from "../dist/node/backups/engine.js";

const { positionals: [root], values: { theme, target } } = parseArgs({
  allowPositionals: true, options: { theme: { type: "string" }, target: { type: "string" } },
});
assert(root && theme, "Usage: node scripts/migrate-v2.mjs SITE --theme LIQUID_DIR [--target https://STAGING.workers.dev]");
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const config = await json(join(root, "sumi.json"));
const live = new URL(config.site.url).origin;
const { id } = await json(join(theme, "theme.json"));
assert(/^[a-z0-9-]+$/.test(id));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function paths(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      for (const child of await paths(join(dir, entry.name))) result.push(entry.name + "/" + child);
    } else if (entry.isFile()) result.push(entry.name);
  }
  return result;
}

const content = [];
const media = [];
for (const path of await paths(join(root, "content"))) {
  if (path.startsWith("media/")) media.push(path);
  if (/^(posts|pages|collections|replies)\/.+\.md$/.test(path)) {
    content.push({ path: "content/" + path, content: await readFile(join(root, "content", path), "utf8") });
  }
}
const binary = (path, bytes) => ({ path, content: bytes.toString("base64"), encoding: "base64" });
const templates = [];
for (const path of await paths(theme)) {
  if (isAllowedThemeFile(path)) templates.push(binary("themes/" + id + "/" + path, await readFile(join(theme, path))));
}
const checkGallery = templates.some(file => file.path.endsWith(".liquid")
  && Buffer.from(file.content, "base64").includes('class="photo-grid-image"'));
const dist = join(root, "dist");
const pages = (await paths(dist)).filter(p => p.endsWith("index.html")).map(p => "/" + p.slice(0, -10));
const posts = pages.filter(p => /^\/\d{4}\/\d{2}\/\d{2}\//.test(p));
assert(posts.length, "Build the v2 site with dated permalinks first");
const postFiles = content.filter(file => file.path.startsWith("content/posts/"));
const pageFiles = content.filter(file => file.path.startsWith("content/pages/"));
const feedIds = (await json(join(dist, "feed.json"))).items.map(i => i.id);
const guids = xml => Array.from(xml.matchAll(/<guid\b[^>]*>([^<]+)<\/guid>/g), m => m[1]);
const rssIds = guids(await readFile(join(dist, "feed.xml"), "utf8"));
assert(feedIds.length && rssIds.length);

async function migrate(origin, send, token) {
  const request = async (path, init = {}) => {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin);
    return send(new Request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(60000) }));
  };
  async function get(path) {
    const res = await request(path);
    assert.equal(res.status, 200, path + " returned " + res.status);
    return res;
  }
  async function api(path, body, method = body ? "POST" : "GET") {
    const res = await request("/api/v1/" + path, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert(res.ok, path + " returned " + res.status);
    return res.json();
  }
  const site = await api("site");
  assert.equal(site.url, origin, "Use a staging site configured with its own URL");
  assert(!Object.values(site.features).some(Boolean), "Disable all integrations before import");
  for (const path of ["posts", "posts?kind=page", "posts?kind=reply", "collections"]) {
    assert.equal((await api(path)).total, 0, "Expected empty staging site: " + path);
  }
  assert(!(await api("themes")).items.some(t => t.id === id), "Theme already exists");
  // Never forward the source repository, CI or service configuration.
  const settings = {
    site: { ...config.site, url: origin, urlStyle: "dated" }, pagination: config.pagination,
    feeds: config.feeds, collections: config.collections, inkstead: { categories: config.inkstead?.categories },
  };
  const files = [{ path: "sumi.json", content: JSON.stringify(settings) }, ...content, ...templates];
  let uploaded = 0;
  for (const path of media) {
    const bytes = await readFile(join(root, "content", path));
    const existing = await request("/" + path);
    if (existing.status === 404) {
      const result = await api("import", { files: [binary("content/" + path, bytes)] });
      assert.equal(result.importedMedia, 1, path);
      uploaded++;
    } else {
      assert.equal(existing.status, 200, path);
      assert.equal(hash(Buffer.from(await existing.arrayBuffer())), hash(bytes), "Conflicting file " + path);
    }
  }
  const summary = await api("import", { files });
  summary.importedMedia += uploaded;
  assert(summary.siteUpdated && summary.importedThemes === 1 && !summary.skippedPosts);
  assert.equal(summary.importedPages, pageFiles.length);
  assert.equal(summary.importedPosts, postFiles.length + content.filter(f => f.path.startsWith("content/replies/")).length);
  assert.equal(summary.importedCollections, Object.keys(settings.collections ?? {}).length);
  assert.equal(summary.importedCollectionItems, content.filter(f => f.path.startsWith("content/collections/")).length);
  await api("site", { themeId: id }, "PATCH");
  const saved = await api("site");
  assert.equal(saved.themeId, id);
  assert.equal(saved.timezone, settings.site.timezone ?? "UTC");
  assert.equal(saved.postsPerPage, settings.pagination?.postsPerPage ?? 20);
  assert.equal(saved.avatar, settings.site.avatar ?? null);
  const imported = await api("posts?limit=500&status=published");
  assert.deepEqual(imported.items.map(p => p.urlPath).sort(), posts.sort());
  let checkedShares = 0;
  for (const file of postFiles) {
    const { meta } = parseFrontmatter(file.content);
    if (meta.draft || !meta.date || meta.status && meta.status !== "published") continue;
    const publishedAt = new Date(String(meta.date)).toISOString();
    const slug = file.path.split("/").at(-1).replace(/^\d{4}-\d{2}-\d{2}-/, "").replace(/\.md$/, "");
    const post = imported.items.find(p => p.publishedAt === publishedAt && p.urlPath.endsWith("/" + slug + "/"));
    assert(post, "Missing publication date or slug for " + file.path);
    const edited = meta.lastmod ?? meta.updated_at;
    if (edited) assert.equal(post.updatedAt, new Date(String(edited)).toISOString(), file.path);
    for (const [provider, entry] of Object.entries(meta.syndication ?? {})) {
      for (const field of ["id", "uri", "cid", "url"]) {
        if (entry[field]) assert.equal(post.syndication[provider]?.[field], String(entry[field]), file.path);
      }
      checkedShares++;
    }
  }
  for (const path of pages) {
    const html = await (await get(path)).text();
    if (posts.includes(path)) assert(html.includes(origin + path), "Missing canonical URL " + path);
    if (path === "/photos/" && checkGallery) assert(html.includes('class="photo-grid-image"'), "Empty photo gallery");
  }
  if (saved.avatar?.startsWith("/")) await (await get(saved.avatar)).arrayBuffer();
  for (const path of media) {
    const bytes = await (await get("/" + path)).arrayBuffer();
    assert.equal(hash(Buffer.from(bytes)), hash(await readFile(join(root, "content", path))), path);
  }
  const expected = ids => ids.map(url => origin + new URL(url).pathname);
  assert.deepEqual((await (await get("/feed.json")).json()).items.map(i => i.id), expected(feedIds));
  assert.deepEqual(guids(await (await get("/feed.xml")).text()), expected(rssIds));
  console.log(origin === live ? "Local rehearsal" : origin, summary, { checkedPages: pages.length, checkedShares, checkedMedia: media.length, feedIds: feedIds.length, rssIds: rssIds.length });
}

const dir = await mkdtemp(join(tmpdir(), "sumi-v2-"));
async function local(name) {
  const handle = await createStandaloneRuntime({
    dataDir: join(dir, name), siteUrl: live, enableAlarmTimers: false, enableImageProcessing: false,
    fetch: async () => { throw new Error("Offline rehearsal"); },
  });
  await runMigrations(handle.runtime.db);
  return handle;
}
const source = await local("source");
try {
  const { runtime } = source;
  const { token } = await createBearerToken(runtime.db, { name: "Rehearsal", scopes: ["admin"] });
  const app = createApp(runtime);
  await migrate(live, req => app.fetch(req), token);
  assert.equal(await sweepAbandonedMedia(runtime, new Date(Date.now() + 172800000).toISOString()), 0, "Unreferenced uploads");
  const { recoveryKey, publicKeyJwk } = await generateAndStoreBackupEncryptionKey(runtime.db);
  const { bytes } = await exportEncryptedSnapshotBytes(runtime);
  const restored = await local("restored");
  try {
    const snapshot = JSON.parse(new TextDecoder().decode(await decryptBackupPayload(bytes, recoveryKey)));
    await applyDecryptedSnapshot(restored.runtime, snapshot, async key => {
      const original = await readMediaBody((await runtime.media.get(key)).body);
      return decryptBackupPayload(await encryptBackupPayload(original, publicKeyJwk), recoveryKey);
    });
    for (const { key } of snapshot.mediaMeta) {
      const original = await readMediaBody((await runtime.media.get(key)).body);
      const copy = await readMediaBody((await restored.runtime.media.get(key)).body);
      assert.equal(hash(copy), hash(original), key);
    }
    assert.equal(snapshot.mediaMeta.filter(m => m.key.startsWith("media/")).length, media.length);
    assert.equal(snapshot.mediaMeta.filter(m => m.key.startsWith("themes/")).length,
      snapshot.tables.theme_files.filter(f => f.storage_key).length);
    for (const table of ["posts", "media", "site_settings"]) {
      const sql = "SELECT * FROM " + table + " ORDER BY id";
      assert.deepEqual(await restored.runtime.db.query(sql), await runtime.db.query(sql));
    }
    console.log("Encrypted restore verified for database and", snapshot.mediaMeta.length, "files");
  } finally {
    await restored.close();
  }
} finally {
  await source.close();
  await rm(dir, { recursive: true, force: true });
}
if (target !== undefined) {
  assert(/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(target) && target !== live, "Use a separate staging Worker origin");
  assert(process.env.SUMI_STAGING_TOKEN, "Set SUMI_STAGING_TOKEN");
  await migrate(target, fetch, process.env.SUMI_STAGING_TOKEN);
}
