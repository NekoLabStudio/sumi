import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import {
  deriveSiteAlias,
  loadCliConfig,
  normalizeSiteUrl,
  resolveSiteTarget,
  runIndieAuthLoopbackLogin,
  saveCliConfig,
  SumiRemoteClient,
} from "./config.js";

type Flags = Record<string, string | boolean>;

function strFlag(flags: Flags, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function parseCsvFlag(flags: Flags, key: string): string[] | undefined {
  const raw = strFlag(flags, key);
  if (raw === undefined) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

interface ParsedMarkdownDoc {
  title?: string;
  slug?: string;
  status?: string;
  date?: string;
  categories?: string[];
  markdown: string;
}

function parseSimpleFrontmatter(raw: string): ParsedMarkdownDoc {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { markdown: normalized.trim() };
  }
  const end = normalized.indexOf("\n---\n", 4);
  if (end === -1) {
    return { markdown: normalized.trim() };
  }
  const fmBlock = normalized.slice(4, end);
  const body = normalized.slice(end + 5).trim();
  const doc: ParsedMarkdownDoc = { markdown: body };
  const cats: string[] = [];
  let inCats = false;

  for (const rawLine of fmBlock.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (inCats && trimmed.startsWith("- ")) {
      cats.push(trimmed.slice(2).trim().replace(/^["']|["']$/g, ""));
      continue;
    }
    inCats = false;
    const colon = rawLine.indexOf(":");
    if (colon === -1) continue;
    const key = rawLine.slice(0, colon).trim().toLowerCase();
    const val = rawLine.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
    if (key === "title" && val) doc.title = val;
    else if (key === "slug" && val) doc.slug = val;
    else if (key === "status" && val) doc.status = val;
    else if (key === "date" && val) doc.date = val;
    else if (key === "categories") {
      if (val) {
        const inline = val.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        cats.push(...inline);
      } else {
        inCats = true;
      }
    }
  }
  if (cats.length > 0) doc.categories = cats;
  return doc;
}

function serializeMarkdownDoc(doc: {
  title?: string | null;
  slug?: string | null;
  status?: string | null;
  date?: string | null;
  categories?: string[];
  markdown: string;
}): string {
  const lines = ["---"];
  if (doc.title) lines.push(`title: ${JSON.stringify(doc.title)}`);
  if (doc.slug) lines.push(`slug: ${doc.slug}`);
  if (doc.status) lines.push(`status: ${doc.status}`);
  if (doc.date) lines.push(`date: ${doc.date}`);
  if (doc.categories && doc.categories.length > 0) {
    lines.push("categories:");
    for (const c of doc.categories) lines.push(`  - ${JSON.stringify(c)}`);
  }
  lines.push("---", "", doc.markdown.trimEnd(), "");
  return lines.join("\n");
}

async function editTextInExternalEditor(initialText: string, filename = "entry.md"): Promise<string> {
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  const dir = await mkdtemp(join(tmpdir(), "sumi-edit-"));
  const safeName = basename(filename).replace(/[^A-Za-z0-9._-]/g, "_") || "entry.md";
  const filePath = join(dir, safeName);
  try {
    await writeFile(filePath, initialText, "utf8");
    const parts = editor.split(/\s+/).filter(Boolean);
    const cmd = parts[0]!;
    const args = [...parts.slice(1), filePath];
    const res = spawnSync(cmd, args, { stdio: "inherit" });
    if (res.status !== 0) {
      throw new Error(`Editor '${editor}' exited with status ${res.status ?? 1}.`);
    }
    return await readFile(filePath, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface RemotePostItem {
  id: string;
  kind: string;
  slug: string;
  title: string | null;
  markdown: string;
  status: string;
  publishedAt: string | null;
  updatedAt: string;
  categories: string[];
  urlPath?: string;
}

async function resolveRemoteEntry(
  client: SumiRemoteClient,
  idOrSlug: string,
  kind: "post" | "page"
): Promise<RemotePostItem> {
  // Try direct GET /api/v1/posts/:id first
  try {
    const direct = await client.json<RemotePostItem>(`/api/v1/posts/${encodeURIComponent(idOrSlug)}`);
    if (direct && direct.id) return direct;
  } catch {
    // Fall back to slug lookup
  }

  const list = await client.json<{ items: RemotePostItem[] }>(
    `/api/v1/posts?kind=${encodeURIComponent(kind)}&status=all&limit=200`
  );
  const needle = idOrSlug.toLowerCase();
  const hit = list.items.find(
    (p) => p.id === idOrSlug || p.slug.toLowerCase() === needle
  );
  if (!hit) {
    throw new Error(`${kind === "page" ? "Page" : "Post"} '${idOrSlug}' not found.`);
  }
  return hit;
}

// --- Auth & Site Profiles ---

export async function cmdLogin(urlArg: string | undefined, flags: Flags): Promise<void> {
  const rawUrl = urlArg ?? strFlag(flags, "site");
  if (!rawUrl) {
    throw new Error("Usage: sumi login <url> [--alias name] [--token token]");
  }
  const siteUrl = normalizeSiteUrl(rawUrl);
  let token = strFlag(flags, "token");

  if (!token) {
    const result = await runIndieAuthLoopbackLogin(siteUrl);
    token = result.token;
  }

  const client = new SumiRemoteClient({
    alias: strFlag(flags, "alias") ?? deriveSiteAlias(siteUrl),
    url: siteUrl,
    token,
  });

  const status = await client.json<{
    site?: { title?: string; url?: string };
    engineVersion?: string;
  }>("/api/v1/status");

  let resolvedUrl = siteUrl;
  if (status.site?.url) {
    try {
      const candidate = normalizeSiteUrl(status.site.url);
      const origParsed = new URL(siteUrl);
      const candParsed = new URL(candidate);
      const sameOrigin = candParsed.origin === origParsed.origin;
      const safeUpgrade =
        origParsed.protocol === "http:" &&
        candParsed.protocol === "https:" &&
        candParsed.host.toLowerCase() === origParsed.host.toLowerCase();
      if (sameOrigin || safeUpgrade) {
        resolvedUrl = candidate;
      }
    } catch {
      // Keep user-supplied siteUrl
    }
  }
  const alias = strFlag(flags, "alias") ?? deriveSiteAlias(resolvedUrl);
  const config = await loadCliConfig();
  config.sites[alias] = {
    alias,
    url: resolvedUrl,
    token,
    title: status.site?.title,
    addedAt: new Date().toISOString(),
  };
  config.active = alias;
  await saveCliConfig(config);

  console.log(`Connected to ${status.site?.title ?? resolvedUrl} (${resolvedUrl}) as '${alias}'.`);
}

export async function cmdLogout(aliasArg: string | undefined): Promise<void> {
  const config = await loadCliConfig();
  const alias = aliasArg ?? config.active;
  if (!alias || !config.sites[alias]) {
    console.log("No matching connected site found.");
    return;
  }
  delete config.sites[alias];
  if (config.active === alias) {
    config.active = Object.keys(config.sites)[0];
  }
  await saveCliConfig(config);
  console.log(`Disconnected '${alias}'.`);
}

export async function cmdSites(flags: Flags): Promise<void> {
  const config = await loadCliConfig();
  const entries = Object.values(config.sites);
  if (flags.json) {
    console.log(
      JSON.stringify(
        entries.map((s) => ({ alias: s.alias, url: s.url, title: s.title, active: s.alias === config.active })),
        null,
        2
      )
    );
    return;
  }
  if (entries.length === 0) {
    console.log("No connected sites. Run 'sumi login <url>' to connect one.");
    return;
  }
  for (const s of entries) {
    const marker = s.alias === config.active ? "*" : " ";
    console.log(`${marker} ${s.alias}\t${s.url}${s.title ? `\t${s.title}` : ""}`);
  }
}

export async function cmdSite(sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  if (sub === "use") {
    const alias = rest[0];
    if (!alias) throw new Error("Usage: sumi site use <alias>");
    const config = await loadCliConfig();
    if (!config.sites[alias]) {
      throw new Error(`Unknown site alias '${alias}'. Run 'sumi sites' to list saved sites.`);
    }
    config.active = alias;
    await saveCliConfig(config);
    console.log(`Active site set to '${alias}' (${config.sites[alias]!.url}).`);
    return;
  }

  const target = await resolveSiteTarget(flags);
  const client = new SumiRemoteClient(target);

  if (!sub || sub === "info") {
    const status = await client.json<{
      engineVersion?: string;
      runtime?: string;
      mediaEnabled?: boolean;
      site: {
        title: string;
        url: string;
        author: string;
        description?: string | null;
        themeId: string;
        urlStyle: string;
        categories?: string[];
      };
      counts?: { posts?: number; pages?: number; drafts?: number };
    }>("/api/v1/status");
    if (flags.json) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(`Name:       ${status.site.title}`);
    console.log(`URL:        ${status.site.url}`);
    if (status.site.author) console.log(`Author:     ${status.site.author}`);
    if (status.site.description) console.log(`About:      ${status.site.description}`);
    console.log(`Theme:      ${status.site.themeId}`);
    console.log(`URL style:  ${status.site.urlStyle}`);
    console.log(`Runtime:    ${status.runtime ?? "unknown"} (Sumi ${status.engineVersion ?? ""})`);
    if (status.site.categories?.length) {
      console.log(`Categories: ${status.site.categories.join(", ")}`);
    }
    return;
  }

  if (sub === "set") {
    const patch: Record<string, unknown> = {};
    if (strFlag(flags, "title") !== undefined) patch.title = strFlag(flags, "title");
    if (strFlag(flags, "author") !== undefined) patch.author = strFlag(flags, "author");
    if (strFlag(flags, "description") !== undefined) patch.description = strFlag(flags, "description");
    else if (strFlag(flags, "about") !== undefined) patch.description = strFlag(flags, "about");
    if (strFlag(flags, "url") !== undefined) patch.url = strFlag(flags, "url");
    if (strFlag(flags, "theme") !== undefined) patch.themeId = strFlag(flags, "theme");
    if (strFlag(flags, "lang") !== undefined) patch.lang = strFlag(flags, "lang");
    if (strFlag(flags, "url-style") !== undefined) patch.urlStyle = strFlag(flags, "url-style");
    if (strFlag(flags, "per-page") !== undefined) patch.postsPerPage = Number(strFlag(flags, "per-page"));
    if (strFlag(flags, "accent") !== undefined) {
      patch.themeSettings = { accentColor: strFlag(flags, "accent") };
    }
    const categories = parseCsvFlag(flags, "categories");
    if (categories !== undefined) patch.categories = categories;

    if (Object.keys(patch).length === 0) {
      throw new Error("Provide at least one flag (e.g. --title, --author, --description, --theme, --accent, --categories).");
    }

    const updated = await client.json("/api/v1/site", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    if (flags.json) {
      console.log(JSON.stringify(updated, null, 2));
      return;
    }
    console.log(`Updated site settings on ${target.url}.`);
    return;
  }

  throw new Error(`Unknown site subcommand '${sub}'. Expected: info, set, use.`);
}

// --- Posts & Pages ---

async function cmdEntries(
  kind: "post" | "page",
  sub: string | undefined,
  rest: string[],
  flags: Flags
): Promise<void> {
  const target = await resolveSiteTarget(flags);
  const client = new SumiRemoteClient(target);
  const label = kind === "page" ? "page" : "post";

  if (!sub || sub === "list") {
    const status = strFlag(flags, "status") ?? "all";
    const limit = Number(strFlag(flags, "limit") ?? 25);
    const data = await client.json<{ items: RemotePostItem[] }>(
      `/api/v1/posts?kind=${encodeURIComponent(kind)}&status=${encodeURIComponent(status)}&limit=${limit}`
    );
    if (flags.json) {
      console.log(JSON.stringify(data.items, null, 2));
      return;
    }
    if (data.items.length === 0) {
      console.log(`No ${label}s found.`);
      return;
    }
    for (const p of data.items) {
      const datePart = (p.publishedAt ?? p.updatedAt).slice(0, 10);
      const title = p.title || p.markdown.split("\n")[0]?.slice(0, 60) || p.slug;
      console.log(`${p.id}\t${p.status}\t${datePart}\t${p.slug}\t${title}`);
    }
    return;
  }

  if (sub === "get") {
    const idOrSlug = rest[0];
    if (!idOrSlug) throw new Error(`Usage: sumi ${label}s get <id-or-slug> [--raw] [--json]`);
    const entry = await resolveRemoteEntry(client, idOrSlug, kind);
    if (flags.json) {
      console.log(JSON.stringify(entry, null, 2));
      return;
    }
    if (flags.raw) {
      process.stdout.write(
        serializeMarkdownDoc({
          title: entry.title,
          slug: entry.slug,
          status: entry.status,
          date: entry.publishedAt,
          categories: entry.categories,
          markdown: entry.markdown,
        })
      );
      return;
    }
    console.log(`ID:       ${entry.id}`);
    if (entry.title) console.log(`Title:    ${entry.title}`);
    console.log(`Slug:     ${entry.slug}`);
    console.log(`Status:   ${entry.status}`);
    if (entry.publishedAt) console.log(`Date:     ${entry.publishedAt}`);
    if (entry.categories.length > 0) console.log(`Categories: ${entry.categories.join(", ")}`);
    console.log("");
    console.log(entry.markdown);
    return;
  }

  if (sub === "new" || sub === "create") {
    let parsedDoc: ParsedMarkdownDoc = { markdown: "" };
    const filePath = strFlag(flags, "file");
    if (filePath) {
      const raw = await readFile(resolve(filePath), "utf8");
      parsedDoc = parseSimpleFrontmatter(raw);
    }

    let title = strFlag(flags, "title") ?? parsedDoc.title;
    let slug = strFlag(flags, "slug") ?? parsedDoc.slug;
    let status = strFlag(flags, "status") ?? parsedDoc.status ?? "published";
    let publishedAt = strFlag(flags, "date") ?? parsedDoc.date;
    let categories = parseCsvFlag(flags, "categories") ?? parsedDoc.categories ?? [];
    let markdown = strFlag(flags, "body") ?? parsedDoc.markdown;

    if (flags.edit || (!markdown && !filePath && !strFlag(flags, "body"))) {
      const template = serializeMarkdownDoc({
        title: title ?? "",
        slug: slug ?? undefined,
        status,
        date: publishedAt ?? undefined,
        categories,
        markdown: markdown || "Write here...",
      });
      const edited = await editTextInExternalEditor(template, `${label}.md`);
      const after = parseSimpleFrontmatter(edited);
      title = after.title ?? title;
      slug = after.slug ?? slug;
      status = after.status ?? status;
      publishedAt = after.date ?? publishedAt;
      categories = after.categories ?? categories;
      markdown = after.markdown;
    }

    if (!markdown.trim()) {
      throw new Error(`Cannot create an empty ${label}. Pass --body, --file or --edit.`);
    }

    const created = await client.json<RemotePostItem>("/api/v1/posts", {
      method: "POST",
      body: JSON.stringify({
        kind,
        title: title || null,
        slug: slug || undefined,
        status,
        publishedAt: publishedAt || undefined,
        categories,
        markdown,
      }),
    });
    if (flags.json) {
      console.log(JSON.stringify(created, null, 2));
      return;
    }
    console.log(`Created ${label} ${created.id} (${created.status}): ${target.url}${created.urlPath ?? `/${created.slug}/`}`);
    return;
  }

  if (sub === "edit") {
    const idOrSlug = rest[0];
    if (!idOrSlug) throw new Error(`Usage: sumi ${label}s edit <id-or-slug> [--title ...] [--body ...] [--status ...]`);
    const entry = await resolveRemoteEntry(client, idOrSlug, kind);
    const patch: Record<string, unknown> = {};

    const hasInlinePatch =
      strFlag(flags, "title") !== undefined ||
      strFlag(flags, "body") !== undefined ||
      strFlag(flags, "status") !== undefined ||
      strFlag(flags, "date") !== undefined ||
      strFlag(flags, "file") !== undefined ||
      parseCsvFlag(flags, "categories") !== undefined;

    if (strFlag(flags, "file")) {
      const raw = await readFile(resolve(strFlag(flags, "file")!), "utf8");
      const parsed = parseSimpleFrontmatter(raw);
      if (parsed.title !== undefined) patch.title = parsed.title;
      if (parsed.status !== undefined) patch.status = parsed.status;
      if (parsed.date !== undefined) patch.publishedAt = parsed.date;
      if (parsed.categories !== undefined) patch.categories = parsed.categories;
      patch.markdown = parsed.markdown;
    } else if (!hasInlinePatch || flags.edit) {
      const initial = serializeMarkdownDoc({
        title: entry.title,
        slug: entry.slug,
        status: entry.status,
        date: entry.publishedAt,
        categories: entry.categories,
        markdown: entry.markdown,
      });
      const edited = await editTextInExternalEditor(initial, `${entry.slug}.md`);
      if (edited === initial) {
        console.log("No changes made.");
        return;
      }
      const parsed = parseSimpleFrontmatter(edited);
      patch.title = parsed.title ?? null;
      if (parsed.slug) patch.slug = parsed.slug;
      if (parsed.status) patch.status = parsed.status;
      if (parsed.date) patch.publishedAt = parsed.date;
      patch.categories = parsed.categories ?? [];
      patch.markdown = parsed.markdown;
    }

    if (strFlag(flags, "title") !== undefined) patch.title = strFlag(flags, "title");
    if (strFlag(flags, "body") !== undefined) patch.markdown = strFlag(flags, "body");
    if (strFlag(flags, "status") !== undefined) patch.status = strFlag(flags, "status");
    if (strFlag(flags, "date") !== undefined) patch.publishedAt = strFlag(flags, "date");
    const cats = parseCsvFlag(flags, "categories");
    if (cats !== undefined) patch.categories = cats;

    const updated = await client.json<RemotePostItem>(`/api/v1/posts/${encodeURIComponent(entry.id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    if (flags.json) {
      console.log(JSON.stringify(updated, null, 2));
      return;
    }
    console.log(`Updated ${label} ${updated.id} (${updated.status}).`);
    return;
  }

  if (sub === "delete" || sub === "rm") {
    const idOrSlug = rest[0];
    if (!idOrSlug) throw new Error(`Usage: sumi ${label}s delete <id-or-slug>`);
    const entry = await resolveRemoteEntry(client, idOrSlug, kind);
    await client.json(`/api/v1/posts/${encodeURIComponent(entry.id)}`, { method: "DELETE" });
    console.log(`Deleted ${label} ${entry.id} (${entry.slug}).`);
    return;
  }

  throw new Error(`Unknown ${label}s subcommand '${sub}'. Expected: list, get, new, edit, delete.`);
}

export function cmdPosts(sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  return cmdEntries("post", sub, rest, flags);
}

export function cmdPages(sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  return cmdEntries("page", sub, rest, flags);
}

// --- Lists (Collections) ---

export async function cmdLists(sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  const target = await resolveSiteTarget(flags);
  const client = new SumiRemoteClient(target);

  if (!sub || sub === "list") {
    const data = await client.json<{ items: Array<{ name: string; title: string; path: string; visibility: string }> }>(
      "/api/v1/collections"
    );
    if (flags.json) {
      console.log(JSON.stringify(data.items, null, 2));
      return;
    }
    if (data.items.length === 0) {
      console.log("No lists found.");
      return;
    }
    for (const c of data.items) {
      console.log(`${c.name}\t${c.path}\t${c.visibility}\t${c.title}`);
    }
    return;
  }

  if (sub === "items") {
    const name = rest[0];
    if (!name) throw new Error("Usage: sumi lists items <list-name>");
    const data = await client.json<{ items: Array<{ slug: string; title: string; status: string }> }>(
      `/api/v1/collections/${encodeURIComponent(name)}/items`
    );
    if (flags.json) {
      console.log(JSON.stringify(data.items, null, 2));
      return;
    }
    if (data.items.length === 0) {
      console.log(`No items in '${name}'.`);
      return;
    }
    for (const item of data.items) {
      console.log(`${item.slug}\t${item.status}\t${item.title}`);
    }
    return;
  }

  if (sub === "add-item") {
    const name = rest[0];
    const title = strFlag(flags, "title") ?? rest[1];
    if (!name || !title) {
      throw new Error("Usage: sumi lists add-item <list-name> --title \"...\" [--body \"...\"] [--url \"...\"]");
    }
    const fields: Record<string, unknown> = {};
    if (strFlag(flags, "url")) fields.url = strFlag(flags, "url");
    if (strFlag(flags, "price")) fields.price = strFlag(flags, "price");
    const created = await client.json<{ slug: string; title: string }>(
      `/api/v1/collections/${encodeURIComponent(name)}/items`,
      {
        method: "POST",
        body: JSON.stringify({
          title,
          markdown: strFlag(flags, "body") ?? "",
          fields,
          status: strFlag(flags, "status") ?? "published",
        }),
      }
    );
    if (flags.json) {
      console.log(JSON.stringify(created, null, 2));
      return;
    }
    console.log(`Added "${created.title}" (${created.slug}) to list '${name}'.`);
    return;
  }

  if (sub === "delete" || sub === "rm") {
    const name = rest[0];
    if (!name) throw new Error("Usage: sumi lists delete <list-name>");
    await client.json(`/api/v1/collections/${encodeURIComponent(name)}`, { method: "DELETE" });
    console.log(`Deleted list '${name}'.`);
    return;
  }

  throw new Error(`Unknown lists subcommand '${sub}'. Expected: list, items, add-item, delete.`);
}

// --- Media Upload ---

function guessMimeType(filename: string): string {
  switch (extname(filename).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".mp4":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".webm":
      return "video/webm";
    default:
      return "application/octet-stream";
  }
}

export async function cmdMedia(sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  if (sub !== "upload" || !rest[0]) {
    throw new Error("Usage: sumi media upload <file> [--alt \"...\"]");
  }
  const target = await resolveSiteTarget(flags);
  const client = new SumiRemoteClient(target);
  const abs = resolve(rest[0]);
  const bytes = await readFile(abs);
  const filename = basename(abs);
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: guessMimeType(filename) }), filename);
  if (strFlag(flags, "alt")) form.append("alt", strFlag(flags, "alt")!);

  const res = await client.request("/media", { method: "POST", body: form });
  const data = (await res.json().catch(() => ({}))) as { url?: string; path?: string; message?: string };
  if (!res.ok) {
    throw new Error(data.message || `Media upload failed (HTTP ${res.status}).`);
  }
  if (flags.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  console.log(data.url ?? `${target.url}${data.path ?? ""}`);
}

// --- Replies / Webmentions Moderation ---

export async function cmdReplies(sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  const target = await resolveSiteTarget(flags);
  const client = new SumiRemoteClient(target);

  if (!sub || sub === "list") {
    const status = strFlag(flags, "status") ?? "all";
    const query = status === "all" ? "" : `?status=${encodeURIComponent(status)}`;
    const data = await client.json<{
      items: Array<{ id: string; status: string; kind: string; authorName?: string | null; contentText?: string | null; publishedAt?: string | null }>;
    }>(`/api/v1/webmentions${query}`);
    if (flags.json) {
      console.log(JSON.stringify(data.items, null, 2));
      return;
    }
    if (data.items.length === 0) {
      console.log("No replies found.");
      return;
    }
    for (const r of data.items) {
      const text = (r.contentText ?? "").replace(/\s+/g, " ").slice(0, 70);
      console.log(`${r.id}\t${r.status}\t${r.authorName ?? "Anonymous"}\t${text}`);
    }
    return;
  }

  if (sub === "approve" || sub === "reject") {
    const id = rest[0];
    if (!id) throw new Error(`Usage: sumi replies ${sub} <id>`);
    const nextStatus = sub === "approve" ? "approved" : "rejected";
    await client.json(`/api/v1/webmentions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: nextStatus }),
    });
    console.log(`Marked reply ${id} as ${nextStatus}.`);
    return;
  }

  if (sub === "delete" || sub === "rm") {
    const id = rest[0];
    if (!id) throw new Error("Usage: sumi replies delete <id>");
    await client.json(`/api/v1/webmentions/${encodeURIComponent(id)}`, { method: "DELETE" });
    console.log(`Deleted reply ${id}.`);
    return;
  }

  throw new Error(`Unknown replies subcommand '${sub}'. Expected: list, approve, reject, delete.`);
}

// --- Backups & Jobs ---

export async function cmdBackup(sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  const target = await resolveSiteTarget(flags);
  const client = new SumiRemoteClient(target);

  if (!sub || sub === "status") {
    const data = await client.json<{
      encryption: { configured: boolean; keyFingerprint?: string | null };
      targets: {
        s3: { configured: boolean; enabled: boolean; cadence: string; retentionMode: string; retentionValue: number; lastBackupAt?: string | null; lastError?: string | null };
        gdrive: { configured: boolean; enabled: boolean; cadence: string; retentionMode: string; retentionValue: number; lastBackupAt?: string | null; lastError?: string | null };
      };
    }>("/api/v1/backups");
    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(
      `Recovery key: ${data.encryption.configured ? `active (${data.encryption.keyFingerprint})` : "not generated"}`
    );
    for (const [name, t] of [
      ["S3", data.targets.s3],
      ["Google Drive", data.targets.gdrive],
    ] as const) {
      const state = !t.configured
        ? "not configured"
        : `${t.enabled ? "scheduled" : "paused"} (${t.cadence}, retention ${t.retentionMode}${t.retentionMode === "forever" ? "" : `=${t.retentionValue}`})`;
      console.log(`${name}: ${state}${t.lastBackupAt ? ` · last ${t.lastBackupAt.slice(0, 16)}` : ""}`);
      if (t.lastError) console.log(`  Error: ${t.lastError}`);
    }
    return;
  }

  if (sub === "run") {
    const provider = rest[0] ?? "s3";
    const res = await client.json<{ snapshotId: string; uploadedMedia: number; prunedSnapshots: number }>(
      `/api/v1/backups/targets/${encodeURIComponent(provider)}/run`,
      { method: "POST" }
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `Backup complete (${provider}): snapshot ${res.snapshotId} (${res.uploadedMedia} media uploaded, ${res.prunedSnapshots} pruned).`
    );
    return;
  }

  if (sub === "snapshots") {
    const provider = rest[0] ?? "s3";
    const data = await client.json<{
      items: Array<{ snapshotId: string; createdAt: string; mediaCount: number; tableCounts?: Record<string, number> }>;
    }>(`/api/v1/backups/targets/${encodeURIComponent(provider)}/snapshots`);
    if (flags.json) {
      console.log(JSON.stringify(data.items, null, 2));
      return;
    }
    if (data.items.length === 0) {
      console.log(`No snapshots found in ${provider}.`);
      return;
    }
    for (const s of data.items) {
      console.log(`${s.snapshotId}\t${s.createdAt}\t${s.tableCounts?.posts ?? 0} posts\t${s.mediaCount} media`);
    }
    return;
  }

  if (sub === "restore") {
    const provider = rest[0];
    const snapshotId = rest[1];
    const recoveryKey = strFlag(flags, "key") ?? process.env.SUMI_BACKUP_KEY?.trim();
    if (!provider || !snapshotId || !recoveryKey) {
      throw new Error(
        "Usage: sumi backup restore <s3|gdrive> <snapshot-id> --key <sumi-bk-...> (or set SUMI_BACKUP_KEY)"
      );
    }
    const res = await client.json<{ snapshotId: string; restoredTables: number; restoredRows: number; restoredMedia: number }>(
      `/api/v1/backups/targets/${encodeURIComponent(provider)}/restore`,
      {
        method: "POST",
        body: JSON.stringify({ snapshotId, recoveryKey }),
      }
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Restored ${res.snapshotId} (${res.restoredRows} rows, ${res.restoredMedia} media files).`);
    return;
  }

  if (sub === "download") {
    const outPath = resolve(rest[0] ?? `sumi-backup-${new Date().toISOString().slice(0, 10)}.zip`);
    const res = await client.request("/api/v1/export.zip");
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    await writeFile(outPath, bytes);
    console.log(`Saved backup archive to ${outPath} (${bytes.byteLength} bytes).`);
    return;
  }

  throw new Error(`Unknown backup subcommand '${sub}'. Expected: status, run, snapshots, restore, download.`);
}

export async function cmdJobs(sub: string | undefined, flags: Flags): Promise<void> {
  if (sub !== "run") {
    throw new Error("Usage: sumi jobs run");
  }
  const target = await resolveSiteTarget(flags);
  const client = new SumiRemoteClient(target);
  const summary = await client.json("/api/v1/jobs/run", { method: "POST" });
  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`Triggered scheduled jobs on ${target.url}.`);
}
