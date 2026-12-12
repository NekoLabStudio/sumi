import { watch } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Liquid } from "liquidjs";
import { createStandaloneRuntime } from "../adapters/standalone/runtime.js";
import { runMigrations } from "../db/migrations.js";
import { updateSiteSettings, type SiteSettings } from "../db/site.js";
import { createPost } from "../db/posts.js";
import { saveCustomTheme, type ThemeManifest } from "../db/themes.js";
import {
  upsertCollection,
  upsertCollectionItem,
  type SaveCollectionInput,
  type SaveCollectionItemInput,
} from "../collections/db.js";
import { upsertWebmention } from "../webmentions/db.js";
import { createApp } from "../routes.js";
import { EDITORIAL_THEME } from "../themes/editorial/theme.js";
import { BUILTIN_THEME_IDS, getBuiltinTheme } from "../themes/registry.js";
import {
  encodeThemeBinary,
  isAllowedThemeFile,
  isBinaryThemeFile,
  MAX_THEME_FILE_BYTES,
  MAX_THEME_FILES,
} from "../themes/files.js";
import type { SumiRuntime } from "../ports/index.js";
import { openInBrowser, resolveSiteTarget, SumiRemoteClient } from "./config.js";

const BUILTIN_IDS = BUILTIN_THEME_IDS;

export interface LocalThemeBundle {
  id: string;
  name: string;
  manifest: ThemeManifest;
  files: Record<string, string>;
}

function sanitizeThemeId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "custom-theme";
}

export async function loadLocalThemeDir(dirPath: string): Promise<LocalThemeBundle> {
  const absDir = resolve(dirPath);
  let info;
  try {
    info = await stat(absDir);
  } catch {
    throw new Error(`Theme directory does not exist: ${absDir}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Not a directory: ${absDir}`);
  }

  const files: Record<string, string> = {};
  let rawManifest: Partial<ThemeManifest> = {};

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (
        (entry.name.startsWith(".") && entry.name !== ".well-known") ||
        entry.name === "node_modules" ||
        entry.name === "dist"
      ) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = relative(absDir, full).split(sep).join("/");
        if (!isAllowedThemeFile(rel)) continue;
        const st = await stat(full);
        if (st.size > MAX_THEME_FILE_BYTES) continue;
        if (Object.keys(files).length >= MAX_THEME_FILES) continue;
        if (isBinaryThemeFile(rel)) {
          const bytes = new Uint8Array(await readFile(full));
          files[rel] = encodeThemeBinary(bytes);
          continue;
        }
        const text = await readFile(full, "utf8");
        if (rel === "theme.json") {
          try {
            rawManifest = JSON.parse(text) as Partial<ThemeManifest>;
          } catch (err) {
            throw new Error(`Invalid JSON in theme.json: ${err instanceof Error ? err.message : String(err)}`);
          }
          continue;
        }
        files[rel] = text;
      }
    }
  }

  await walk(absDir);

  const hasTemplateOrCss = Object.keys(files).some(
    (k) => k.endsWith(".liquid") || k === "styles.css" || k === "style.css" || k.endsWith(".css")
  );
  if (!hasTemplateOrCss) {
    throw new Error(`No .liquid templates or .css stylesheets found in ${absDir}.`);
  }

  const folderName = basename(absDir);
  const name = rawManifest.name?.trim() || folderName || "Custom Theme";
  let id = sanitizeThemeId(rawManifest.id?.trim() || name);
  if (BUILTIN_IDS.has(id)) {
    id = `${id}-custom`;
  }

  const manifest: ThemeManifest = {
    id,
    name,
    description: rawManifest.description,
    author: rawManifest.author,
    version: rawManifest.version ?? "1.0.0",
    navigation: rawManifest.navigation ?? true,
    feedAccentColor: rawManifest.feedAccentColor,
    settings: rawManifest.settings ?? [],
    ...(rawManifest.collections ? { collections: rawManifest.collections } : {}),
  };

  return { id, name, manifest, files };
}

const SAMPLE_HERO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 720" width="1200" height="720">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#e8dcc8"/>
      <stop offset="55%" stop-color="#c9956b"/>
      <stop offset="100%" stop-color="#5d4236"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="720" fill="url(#g)"/>
  <circle cx="880" cy="210" r="95" fill="#fff7e6" opacity="0.85"/>
  <path d="M0 520 Q320 380 640 490 T1200 440 L1200 720 L0 720 Z" fill="#3b2c25" opacity="0.72"/>
  <path d="M0 610 Q420 510 790 590 T1200 540 L1200 720 L0 720 Z" fill="#231915" opacity="0.9"/>
</svg>`;

const SAMPLE_AVATAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <rect width="128" height="128" rx="64" fill="#9a3b26"/>
  <text x="64" y="80" text-anchor="middle" font-family="Georgia, serif" font-size="56" fill="#fffaf3">S</text>
</svg>`;

/**
 * Populates an ephemeral Sumi runtime with realistic dummy data covering every
 * template and route a theme can style: essays, microblog notes, photos,
 * replies, comments/webmentions, static pages, categories, pagination and lists.
 */
export async function seedThemeDevSite(runtime: SumiRuntime, origin: string): Promise<{
  essayPath: string;
  pagePath: string;
  categoryPath: string;
  listPath: string;
}> {
  await runMigrations(runtime.db);

  if (runtime.media) {
    await runtime.media.put("media/sample-landscape.svg", new TextEncoder().encode(SAMPLE_HERO_SVG), {
      contentType: "image/svg+xml",
    });
    await runtime.media.put("media/sample-avatar.svg", new TextEncoder().encode(SAMPLE_AVATAR_SVG), {
      contentType: "image/svg+xml",
    });
  }

  await updateSiteSettings(
    runtime.db,
    {
      title: "Studio Notebook",
      url: origin,
      author: "Clara Mendes",
      description: "Field notes on typography, photography and small websites.",
      avatar: "/media/sample-avatar.svg",
      lang: "en",
      postsPerPage: 4,
      urlStyle: "dated",
      categories: ["Essays", "Notes", "Photos", "Links"],
      navigation: [
        { name: "About", url: "/about/" },
        { name: "Now", url: "/now/" },
        { name: "Books", url: "/books/" },
      ],
      social: [
        { name: "GitHub", url: "https://github.com/example", relMe: true },
        { name: "Mastodon", url: "https://mastodon.social/@example", relMe: true },
      ],
      features: {
        webmentions: true,
        activitypub: false,
        atprotoPds: false,
        syndication: false,
        feedSync: false,
        githubBackups: false,
      },
    },
    origin
  );

  // Static pages
  const urlStyle = "dated" as const;
  const aboutPage = await createPost(runtime.db, {
    kind: "page",
    slug: "about",
    title: "About",
    status: "published",
    publishedAt: "2026-01-15T10:00:00.000Z",
    markdown: `Hello. This is a sample static page rendered by your Sumi theme preview.\n\nUse it to check long-form page margins, headings, links and lists.\n\n## What lives here\n\n- Essays about craft and tools\n- Short daily notes and photographs\n- Curated reading lists`,
  }, urlStyle);

  await createPost(runtime.db, {
    kind: "page",
    slug: "now",
    title: "Now",
    status: "published",
    publishedAt: "2026-11-20T09:00:00.000Z",
    markdown: `Working on a custom Sumi theme locally with \`sumi theme dev\`.\n\nReading *The Elements of Typographic Style* and drinking too much filter coffee.`,
  }, urlStyle);

  // Rich long-form essay
  const essay = await createPost(runtime.db, {
    kind: "post",
    slug: "small-websites-built-to-last",
    title: "Small websites built to last",
    status: "published",
    publishedAt: "2026-12-04T09:30:00.000Z",
    categories: ["Essays"],
    photos: [{ url: "/media/sample-landscape.svg", alt: "Warm sunset over coastal hills" }],
    markdown: `A personal website should feel calm, legible and yours ten years from now.\n\n![Warm sunset over coastal hills](/media/sample-landscape.svg)\n\n## Typography comes first\n\nGood reading rhythm comes from line length, generous spacing and restraint with colour. As Robert Bringhurst wrote:\n\n> Typography exists to honour content.\n\n### Checking code and inline elements\n\nInline code like \`sumi theme dev\` and links to [the About page](/about/) should sit comfortably beside body copy:\n\n\`\`\`liquid\n{% for post in posts %}\n  <article>{{ post.title }}</article>\n{% endfor %}\n\`\`\`\n\n1. Start with plain semantic HTML\n2. Layer typography and colour tokens\n3. Verify dark mode and narrow viewports`,
  }, urlStyle);

  // Photo post
  await createPost(runtime.db, {
    kind: "post",
    slug: "evening-light",
    title: "Evening light from the studio window",
    status: "published",
    publishedAt: "2026-12-02T18:15:00.000Z",
    categories: ["Photos"],
    photos: [{ url: "/media/sample-landscape.svg", alt: "Evening hills" }],
    markdown: `Caught the last ten minutes of warm light before the rain rolled in.\n\n![Evening hills](/media/sample-landscape.svg)`,
  }, urlStyle);

  // Short untitled microblog notes (and enough posts to trigger pagination on /page/2/)
  const notes = [
    {
      slug: "morning-coffee",
      date: "2026-12-01T08:10:00.000Z",
      categories: ["Notes"],
      markdown: "A short untitled note to test how your theme renders status-style entries without a heading.",
    },
    {
      slug: "link-typography",
      date: "2026-11-28T14:20:00.000Z",
      categories: ["Links"],
      markdown: "Bookmarking [Butterick's Practical Typography](https://practicaltypography.com/) again. Still the clearest primer on web type.",
    },
    {
      slug: "autumn-walk",
      date: "2026-11-24T16:40:00.000Z",
      categories: ["Notes"],
      markdown: "Crisp afternoon walk along the river. This fifth post ensures pagination renders a link to page 2.",
    },
    {
      slug: "first-entry",
      date: "2026-11-18T11:00:00.000Z",
      categories: ["Essays"],
      title: "Setting up the notebook",
      markdown: "Every notebook starts with an opening entry on page two.",
    },
  ];
  for (const n of notes) {
    await createPost(runtime.db, {
      kind: "post",
      slug: n.slug,
      title: n.title ?? null,
      status: "published",
      publishedAt: n.date,
      categories: n.categories,
      markdown: n.markdown,
    }, urlStyle);
  }

  // Incoming approved comments/webmentions on the essay
  const essayUrlPath = essay.urlPath;
  await upsertWebmention(runtime.db, {
    postId: essay.id,
    targetUrl: `${origin}${essayUrlPath}`,
    sourceUrl: "https://example.org/replies/1",
    kind: "reply",
    authorName: "Mateo Silva",
    authorUrl: "https://example.org",
    contentText: "Completely agree on starting with semantic HTML. The typography here looks great.",
    publishedAt: "2026-12-04T12:15:00.000Z",
    status: "approved",
  });
  await upsertWebmention(runtime.db, {
    postId: essay.id,
    targetUrl: `${origin}${essayUrlPath}`,
    sourceUrl: "https://example.net/notes/small-web",
    kind: "mention",
    authorName: "Nadia Park",
    authorUrl: "https://example.net",
    contentText: "Linked to this essay in my weekly reading notes.",
    publishedAt: "2026-12-04T15:40:00.000Z",
    status: "approved",
  });

  // Curated List / Collection
  await upsertCollection(runtime.db, {
    name: "books",
    title: "Books",
    description: "Favourite books on design, craft and computing.",
    path: "/books/",
    visibility: "public",
    navigation: true,
    layout: "list",
    groupBy: "status",
    fields: [
      { key: "author", label: "Author", type: "text" },
      { key: "status", label: "Shelf", type: "select", options: ["Reading", "Finished"] },
    ],
  });
  await upsertCollectionItem(runtime.db, "books", {
    slug: "elements-of-typographic-style",
    title: "The Elements of Typographic Style",
    status: "published",
    fields: { author: "Robert Bringhurst", status: "Reading" },
    markdown: "A classic reference on spacing, proportion and page grids.",
  });
  await upsertCollectionItem(runtime.db, "books", {
    slug: "design-of-everyday-things",
    title: "The Design of Everyday Things",
    status: "published",
    fields: { author: "Don Norman", status: "Finished" },
    markdown: "Clear thinking about affordances and calm interfaces.",
  });

  return {
    essayPath: essayUrlPath,
    pagePath: `/${aboutPage.slug}/`,
    categoryPath: "/categories/essays/",
    listPath: "/books/",
  };
}

export async function scaffoldLocalTheme(
  dirPath: string,
  options: { from?: string; name?: string } = {}
): Promise<{ dir: string; id: string; name: string; fileCount: number }> {
  const from = (options.from ?? "editorial").toLowerCase();
  const baseTheme = getBuiltinTheme(from) ?? EDITORIAL_THEME;
  const targetDir = resolve(dirPath);
  const folderName = basename(targetDir);
  const themeName = options.name?.trim() ? options.name.trim() : folderName;
  let themeId = sanitizeThemeId(themeName);
  if (BUILTIN_IDS.has(themeId)) themeId = `${themeId}-custom`;

  await mkdir(targetDir, { recursive: true });

  const manifest: ThemeManifest = {
    id: themeId,
    name: themeName,
    description: `Custom Sumi theme based on ${baseTheme.name}.`,
    version: "1.0.0",
    navigation: true,
    settings: baseTheme.manifest.settings ?? [],
  };

  await writeFile(join(targetDir, "theme.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  for (const [relPath, content] of Object.entries(baseTheme.files)) {
    const dest = join(targetDir, relPath);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, "utf8");
  }

  return {
    dir: targetDir,
    id: themeId,
    name: themeName,
    fileCount: Object.keys(baseTheme.files).length + 1,
  };
}

export async function cmdThemeInit(dirArg: string | undefined, flags: Record<string, string | boolean>): Promise<void> {
  const from = typeof flags.from === "string" ? flags.from.toLowerCase() : "editorial";
  const name = typeof flags.name === "string" ? flags.name : undefined;
  const result = await scaffoldLocalTheme(dirArg ?? "./my-theme", { from, name });

  console.log(`Created theme "${result.name}" (${result.fileCount} files) in ${result.dir}`);
  console.log(`\nNext steps:`);
  console.log(`  sumi theme dev ${dirArg ?? "./my-theme"}`);
  console.log(`  sumi theme check ${dirArg ?? "./my-theme"}`);
}

export interface ThemeCheckResult {
  ok: boolean;
  themeId: string;
  fileCount: number;
  routesChecked: number;
  errors: string[];
}

export async function checkLocalTheme(dirPath: string): Promise<ThemeCheckResult> {
  const errors: string[] = [];
  let bundle: LocalThemeBundle;
  try {
    bundle = await loadLocalThemeDir(dirPath);
  } catch (err) {
    return {
      ok: false,
      themeId: "",
      fileCount: 0,
      routesChecked: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  // 1. Parse every .liquid template with LiquidJS
  const liquid = new Liquid({ strictFilters: false, strictVariables: false });
  for (const [relPath, content] of Object.entries(bundle.files)) {
    if (!relPath.endsWith(".liquid")) continue;
    try {
      liquid.parse(content, relPath);
    } catch (err) {
      errors.push(`${relPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (errors.length > 0) {
    return {
      ok: false,
      themeId: bundle.id,
      fileCount: Object.keys(bundle.files).length,
      routesChecked: 0,
      errors,
    };
  }

  // 2. Render every major route against an ephemeral seeded dummy site
  const tempRoot = await mkdtemp(join(tmpdir(), "sumi-theme-check-"));
  const handle = await createStandaloneRuntime({
    dataDir: tempRoot,
    siteUrl: "http://127.0.0.1:3000",
    enableAlarmTimers: false,
    enableImageProcessing: false,
  });

  let routesChecked = 0;
  try {
    const sample = await seedThemeDevSite(handle.runtime, "http://127.0.0.1:3000");
    await saveCustomTheme(handle.runtime.db, handle.runtime.media, {
      id: bundle.id,
      name: bundle.name,
      source: "custom",
      manifest: bundle.manifest,
      files: bundle.files,
    });
    await updateSiteSettings(handle.runtime.db, { themeId: bundle.id });

    const app = createApp(handle.runtime);
    const routes: Array<{ path: string; expectedStatus: number }> = [
      { path: "/", expectedStatus: 200 },
      { path: "/page/2/", expectedStatus: 200 },
      { path: sample.essayPath, expectedStatus: 200 },
      { path: sample.pagePath, expectedStatus: 200 },
      { path: sample.categoryPath, expectedStatus: 200 },
      { path: sample.listPath, expectedStatus: 200 },
      { path: "/does-not-exist/", expectedStatus: 404 },
      { path: "/feed.xml", expectedStatus: 200 },
      { path: "/feed.json", expectedStatus: 200 },
    ];

    for (const relPath of Object.keys(bundle.files)) {
      if (!relPath.startsWith("public/")) continue;
      const sub = relPath.slice("public/".length);
      if (sub.endsWith("/index.liquid")) {
        routes.push({ path: `/${sub.slice(0, -"/index.liquid".length)}/`, expectedStatus: 200 });
      } else if (sub.endsWith(".liquid")) {
        routes.push({ path: `/${sub.slice(0, -".liquid".length)}/`, expectedStatus: 200 });
      } else if (sub.endsWith("/index.html")) {
        routes.push({ path: `/${sub.slice(0, -"/index.html".length)}/`, expectedStatus: 200 });
      }
    }

    for (const r of routes) {
      routesChecked += 1;
      try {
        const res = await app.fetch(new Request(`http://127.0.0.1:3000${r.path}`));
        if (res.status !== r.expectedStatus) {
          errors.push(`Route ${r.path} returned HTTP ${res.status} (expected ${r.expectedStatus}).`);
        }
      } catch (err) {
        errors.push(`Route ${r.path} failed to render: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await handle.close();
    await rm(tempRoot, { recursive: true, force: true });
  }

  return {
    ok: errors.length === 0,
    themeId: bundle.id,
    fileCount: Object.keys(bundle.files).length,
    routesChecked,
    errors,
  };
}

export async function cmdThemeCheck(dirArg: string | undefined, flags: Record<string, string | boolean>): Promise<void> {
  const dir = dirArg ?? ".";
  const result = await checkLocalTheme(dir);
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exit(1);
    return;
  }
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`Error: ${err}`);
    }
    process.exit(1);
  }
  console.log(`Theme "${result.themeId}" passed (${result.fileCount} files, ${result.routesChecked} routes rendered cleanly).`);
}

const LIVE_RELOAD_SNIPPET = `<script>(function(){if(!window.EventSource)return;var es=new EventSource('/_sumi/dev-reload');es.onmessage=function(){window.location.reload();};})();</script>`;

function buildDevRequest(req: IncomingMessage, origin: string): Request {
  const url = `${origin}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (v !== undefined) {
      headers.set(k, v);
    }
  }
  return new Request(url, { method: req.method ?? "GET", headers });
}

interface ThemePreviewSeed {
  site?: Partial<SiteSettings>;
  media?: Record<string, string>;
  collections?: Array<SaveCollectionInput & { items?: SaveCollectionItemInput[] }>;
}

async function applyThemePreviewSeed(
  runtime: SumiRuntime,
  origin: string,
  themeDir: string
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(join(themeDir, ".sumi-preview.json"), "utf8");
  } catch {
    return false;
  }
  const seed = JSON.parse(raw) as ThemePreviewSeed;
  if (seed.media && typeof seed.media === "object" && runtime.media) {
    for (const [key, body] of Object.entries(seed.media)) {
      if (typeof body !== "string" || !key.startsWith("media/")) continue;
      const contentType = key.endsWith(".svg") ? "image/svg+xml" : "text/plain; charset=utf-8";
      await runtime.media.put(key, new TextEncoder().encode(body), { contentType });
    }
  }
  if (seed.site && typeof seed.site === "object") {
    await updateSiteSettings(runtime.db, { ...seed.site, url: origin }, origin);
  }
  if (Array.isArray(seed.collections)) {
    for (const col of seed.collections) {
      if (!col || typeof col !== "object" || !col.title) continue;
      const { items, ...colInput } = col;
      const saved = await upsertCollection(runtime.db, colInput);
      if (Array.isArray(items)) {
        for (const item of items) {
          if (!item || typeof item !== "object" || !item.title) continue;
          await upsertCollectionItem(runtime.db, saved.name, item);
        }
      }
    }
  }
  return true;
}

export async function cmdThemeDev(dirArg: string | undefined, flags: Record<string, string | boolean>): Promise<void> {
  const themeDir = resolve(dirArg ?? ".");
  const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
  const port = Number(typeof flags.port === "string" ? flags.port : 3000);
  const origin = `http://${host}:${port}`;

  let initial = await loadLocalThemeDir(themeDir);

  const tempRoot = await mkdtemp(join(tmpdir(), "sumi-theme-dev-"));
  const handle = await createStandaloneRuntime({
    dataDir: tempRoot,
    siteUrl: origin,
    enableAlarmTimers: false,
    enableImageProcessing: false,
  });

  await seedThemeDevSite(handle.runtime, origin);
  await applyThemePreviewSeed(handle.runtime, origin, themeDir);

  let reloadSeq = 0;
  const applyThemeBundle = async (bundle: LocalThemeBundle): Promise<void> => {
    reloadSeq += 1;
    await saveCustomTheme(handle.runtime.db, handle.runtime.media, {
      id: bundle.id,
      name: bundle.name,
      source: "custom",
      manifest: {
        ...bundle.manifest,
        version: `${bundle.manifest.version ?? "1.0.0"}-dev.${reloadSeq}`,
      },
      files: bundle.files,
    });
    await updateSiteSettings(handle.runtime.db, { themeId: bundle.id });
  };

  await applyThemeBundle(initial);
  const app = createApp(handle.runtime);

  const sseClients = new Set<ServerResponse>();
  const broadcastReload = () => {
    for (const client of sseClients) {
      try {
        client.write(`data: reload-${reloadSeq}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const server = createServer(async (req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    if (reqPath === "/_sumi/dev-reload") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    try {
      const response = await app.fetch(buildDevRequest(req, origin));
      const contentType = response.headers.get("content-type") ?? "";
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === "content-length") return;
        res.setHeader(key, value);
      });
      res.setHeader("cache-control", "no-store");

      if (contentType.includes("text/html")) {
        const html = await response.text();
        const injected = html.includes("</body>")
          ? html.replace("</body>", `${LIVE_RELOAD_SNIPPET}</body>`)
          : `${html}${LIVE_RELOAD_SNIPPET}`;
        res.end(injected);
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        res.end(buf);
      }
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(err instanceof Error ? err.message : String(err));
    }
  });

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const watcher = watch(themeDir, { recursive: true }, (_event, filename) => {
    const isPreviewFile = filename === ".sumi-preview.json";
    if (filename && !isPreviewFile && (filename.startsWith(".") || filename.includes("node_modules"))) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      try {
        if (isPreviewFile) {
          await applyThemePreviewSeed(handle.runtime, origin, themeDir);
        }
        const next = await loadLocalThemeDir(themeDir);
        await applyThemeBundle(next);
        console.log(`Reloaded theme "${next.name}" (${Object.keys(next.files).length} files)`);
        broadcastReload();
      } catch (err) {
        console.error(`Theme reload error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, 120);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => resolveListen());
  });

  console.log(`Theme dev preview for "${initial.name}" running at ${origin}`);
  console.log(`Watching ${themeDir} for changes (Ctrl+C to stop).`);
  if (flags.open) {
    openInBrowser(origin);
  }

  const shutdown = async () => {
    watcher.close();
    if (debounceTimer) clearTimeout(debounceTimer);
    for (const client of sseClients) client.end();
    await new Promise<void>((r) => server.close(() => r()));
    await handle.close();
    await rm(tempRoot, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

export async function cmdThemeRemote(
  sub: string,
  rest: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const target = await resolveSiteTarget(flags);
  const client = new SumiRemoteClient(target);

  if (sub === "list") {
    const data = await client.json<{
      items: Array<{
        id: string;
        name: string;
        source: string;
        githubRepo?: string | null;
        githubBranch?: string | null;
        githubAutoUpdate?: boolean;
      }>;
    }>("/api/v1/themes");
    if (flags.json) {
      console.log(JSON.stringify(data.items, null, 2));
      return;
    }
    for (const t of data.items) {
      const extra = t.githubRepo
        ? ` (${t.githubRepo}${t.githubBranch ? `@${t.githubBranch}` : ""}${t.githubAutoUpdate ? ", auto-update" : ""})`
        : "";
      console.log(`${t.id}\t${t.source}\t${t.name}${extra}`);
    }
    return;
  }

  if (sub === "push") {
    const dir = rest[0] ?? ".";
    const bundle = await loadLocalThemeDir(dir);
    await client.json(`/api/v1/themes/${encodeURIComponent(bundle.id)}`, {
      method: "PUT",
      body: JSON.stringify({
        name: bundle.name,
        manifest: bundle.manifest,
        files: bundle.files,
      }),
    });
    if (flags.activate) {
      await client.json("/api/v1/site", {
        method: "PATCH",
        body: JSON.stringify({ themeId: bundle.id }),
      });
    }
    console.log(
      `Pushed theme "${bundle.name}" (${bundle.id}) to ${target.url}${flags.activate ? " and activated it" : ""}.`
    );
    return;
  }

  if (sub === "install") {
    const repo = rest[0];
    if (!repo) {
      throw new Error("Usage: sumi theme install <owner/repo> [--branch main] [--path subfolder] [--auto-update] [--activate]");
    }
    const installed = await client.json<{ id: string; name: string; githubCommitSha?: string }>("/api/v1/themes/github", {
      method: "POST",
      body: JSON.stringify({
        repo,
        branch: typeof flags.branch === "string" ? flags.branch : undefined,
        path: typeof flags.path === "string" ? flags.path : undefined,
        autoUpdate: Boolean(flags["auto-update"]),
        activate: Boolean(flags.activate),
      }),
    });
    if (flags.json) {
      console.log(JSON.stringify(installed, null, 2));
      return;
    }
    console.log(`Installed GitHub theme "${installed.name}" (${installed.id}) on ${target.url}.`);
    return;
  }

  if (sub === "sync") {
    const id = rest[0];
    if (!id) throw new Error("Usage: sumi theme sync <theme-id> [--force]");
    const res = await client.json<{ updated: boolean; commitSha: string }>(`/api/v1/themes/${encodeURIComponent(id)}/sync`, {
      method: "POST",
      body: JSON.stringify({ force: Boolean(flags.force) }),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(res.updated ? `Updated theme "${id}" to ${res.commitSha.slice(0, 7)}.` : `Theme "${id}" is already up to date.`);
    return;
  }

  if (sub === "remove" || sub === "delete") {
    const id = rest[0];
    if (!id) throw new Error("Usage: sumi theme remove <theme-id>");
    await client.json(`/api/v1/themes/${encodeURIComponent(id)}`, { method: "DELETE" });
    console.log(`Removed theme "${id}" from ${target.url}.`);
    return;
  }

  throw new Error(
    `Unknown theme subcommand '${sub}'. Expected: init, dev, check, push, list, install, sync, remove.`
  );
}
