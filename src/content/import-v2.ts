import type { SumiRuntime } from "../ports/index.js";
import { createPost, listPosts, type PostPhoto, type PostVideo, type SyndicationEntry } from "../db/posts.js";
import { getSiteSettings, updateSiteSettings } from "../db/site.js";
import { inferMimeType, isAllowedMediaMime, isBlockedMediaFilename, looksLikeActiveMarkup } from "../media/dimensions.js";
import { randomId, sha256Hex } from "../auth/crypto.js";
import { saveCustomTheme, type ThemeManifest } from "../db/themes.js";
import { isBuiltinThemeId } from "../themes/registry.js";
import { encodeThemeBinaryFromBase64, isAllowedThemeFile, isBinaryThemeFile } from "../themes/files.js";
import { slugify } from "./slug.js";
import {
  getCollection,
  normalizeCollectionName,
  parseRevealDateInput,
  upsertCollection,
  upsertCollectionItem,
  type CollectionField,
  type CollectionFieldValue,
} from "../collections/db.js";

export interface ImportFileEntry {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
  contentType?: string;
}

export interface ImportV2Payload {
  files: ImportFileEntry[];
}

export interface ImportV2Summary {
  siteUpdated: boolean;
  importedPosts: number;
  importedPages: number;
  skippedPosts: number;
  importedMedia: number;
  importedCollections: number;
  importedCollectionItems: number;
  importedThemes: number;
}

interface ParsedFrontmatter {
  meta: Record<string, unknown>;
  body: string;
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null" || trimmed === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => unquoteYaml(part));
  }
  return unquoteYaml(trimmed);
}

export function parseMarkdownFrontmatter(source: string): ParsedFrontmatter {
  const normalized = source.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: normalized };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { meta: {}, body: normalized };
  }

  const fmBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, "");
  const meta: Record<string, unknown> = {};

  const lines = fmBlock.split("\n");
  let currentListKey: string | null = null;
  let currentMapKey: string | null = null;
  let currentSubMapKey: string | null = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;

    // Nested 4-space key under a 2-space submap (e.g. syndication -> target -> url)
    const indent4 = /^    ([^:\s][^:]*):\s*(.*)$/.exec(line);
    if (indent4 && currentMapKey && currentSubMapKey) {
      const parent = meta[currentMapKey] as Record<string, Record<string, unknown>>;
      if (parent && parent[currentSubMapKey]) {
        parent[currentSubMapKey]![unquoteYaml(indent4[1]!)] = parseYamlScalar(indent4[2]!);
      }
      continue;
    }

    // 2-space list item
    const listMatch = /^  -\s+(.*)$/.exec(line);
    if (listMatch && currentListKey) {
      const arr = (meta[currentListKey] as unknown[]) ?? [];
      arr.push(parseYamlScalar(listMatch[1]!));
      meta[currentListKey] = arr;
      continue;
    }

    // 2-space map entry
    const indent2 = /^  ([^:\s][^:]*):\s*(.*)$/.exec(line);
    if (indent2 && currentMapKey) {
      const parent = (meta[currentMapKey] as Record<string, unknown>) ?? {};
      const key = unquoteYaml(indent2[1]!);
      const val = indent2[2]!.trim();
      if (val === "") {
        parent[key] = {};
        currentSubMapKey = key;
      } else {
        parent[key] = parseYamlScalar(val);
        currentSubMapKey = null;
      }
      meta[currentMapKey] = parent;
      continue;
    }

    // Top-level key: value
    const topMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!topMatch) continue;
    const key = topMatch[1]!;
    const rawVal = topMatch[2]!.trim();
    currentListKey = null;
    currentMapKey = null;
    currentSubMapKey = null;

    if (rawVal === "") {
      if (key === "syndication" || key === "in_reply_to") {
        meta[key] = {};
        currentMapKey = key;
      } else {
        meta[key] = [];
        currentListKey = key;
      }
    } else {
      meta[key] = parseYamlScalar(rawVal);
    }
  }

  return { meta, body };
}

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function normalizeStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.map((item) => String(item).trim()).filter(Boolean);
}

function toPhotoItems(val: unknown): PostPhoto[] {
  if (!Array.isArray(val)) return [];
  return val
    .map((entry): PostPhoto | null => {
      if (typeof entry === "string" && entry.trim()) {
        return { url: entry.trim() };
      }
      if (entry && typeof entry === "object" && "url" in entry) {
        const obj = entry as { url?: unknown; alt?: unknown };
        if (typeof obj.url === "string" && obj.url.trim()) {
          return {
            url: obj.url.trim(),
            alt: typeof obj.alt === "string" ? obj.alt : undefined,
          };
        }
      }
      return null;
    })
    .filter((item): item is PostPhoto => item !== null);
}

function toVideoItems(val: unknown): PostVideo[] {
  if (!Array.isArray(val)) return [];
  return val
    .map((entry): PostVideo | null => {
      if (typeof entry === "string" && entry.trim()) {
        return { url: entry.trim() };
      }
      if (entry && typeof entry === "object" && "url" in entry) {
        const obj = entry as { url?: unknown; alt?: unknown; poster?: unknown };
        if (typeof obj.url === "string" && obj.url.trim()) {
          return {
            url: obj.url.trim(),
            alt: typeof obj.alt === "string" ? obj.alt : undefined,
            poster: typeof obj.poster === "string" ? obj.poster : undefined,
          };
        }
      }
      return null;
    })
    .filter((item): item is PostVideo => item !== null);
}

function parseSyndicationMap(val: unknown): Record<string, SyndicationEntry> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return {};
  const result: Record<string, SyndicationEntry> = {};
  for (const [key, entry] of Object.entries(val as Record<string, unknown>)) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      const statusRaw = String(obj.status ?? "published");
      const status =
        statusRaw === "failed" || statusRaw === "skipped" || statusRaw === "pending"
          ? statusRaw
          : "published";
      result[key] = {
        status,
        url: typeof obj.url === "string" ? obj.url : undefined,
        error: typeof obj.error === "string" ? obj.error : undefined,
        publishedAt:
          typeof obj.publishedAt === "string"
            ? obj.publishedAt
            : typeof obj.at === "string"
              ? obj.at
              : undefined,
      };
    }
  }
  return result;
}

export async function importV2Bundle(
  runtime: SumiRuntime,
  payload: ImportV2Payload,
  fallbackOrigin: string
): Promise<ImportV2Summary> {
  let siteUpdated = false;
  let importedPosts = 0;
  let importedPages = 0;
  let skippedPosts = 0;
  let importedMedia = 0;
  let importedCollections = 0;
  let importedCollectionItems = 0;

  // 1. Apply sumi.json first if present (handles both v2 and v3 shapes)
  const configFile = payload.files.find((f) => f.path.replace(/^\/+/, "") === "sumi.json");
  let rawCollectionsConfig: Record<string, unknown> = {};
  if (configFile) {
    try {
      const raw = JSON.parse(configFile.content) as Record<string, unknown>;
      if (raw.collections && typeof raw.collections === "object" && !Array.isArray(raw.collections)) {
        rawCollectionsConfig = raw.collections as Record<string, unknown>;
      }
      const siteBlock = (raw.site && typeof raw.site === "object" ? raw.site : raw) as Record<string, unknown>;
      await updateSiteSettings(
        runtime.db,
        {
          title: typeof siteBlock.title === "string" ? siteBlock.title : undefined,
          url: typeof siteBlock.url === "string" ? siteBlock.url : undefined,
          author: typeof siteBlock.author === "string" ? siteBlock.author : undefined,
          description:
            typeof siteBlock.description === "string"
              ? siteBlock.description
              : typeof siteBlock.bio === "string"
                ? siteBlock.bio
                : undefined,
          lang: typeof siteBlock.lang === "string" ? siteBlock.lang : undefined,
          urlStyle:
            siteBlock.urlStyle === "slug" || siteBlock.urlStyle === "dated"
              ? siteBlock.urlStyle
              : undefined,
          navigation: Array.isArray(siteBlock.navigation)
            ? (siteBlock.navigation as { name: string; url: string }[])
            : undefined,
          social: Array.isArray(siteBlock.social)
            ? (siteBlock.social as { name: string; url: string; relMe?: boolean }[])
            : undefined,
        },
        fallbackOrigin
      );
      siteUpdated = true;
    } catch {
      // ignore malformed sumi.json
    }
  }

  // 2. Import media files under content/media/ or media/
  if (runtime.media) {
    for (const file of payload.files) {
      const clean = file.path.replace(/^\/+/, "");
      const mediaMatch = /^(?:content\/)?media\/(.+)$/.exec(clean);
      if (!mediaMatch) continue;
      const subKey = mediaMatch[1]!;
      const segments = subKey.split("/");
      if (
        subKey.includes("\\") ||
        subKey.includes("\0") ||
        segments.some((s) => !s || s === "." || s === "..")
      ) {
        continue;
      }
      if (isBlockedMediaFilename(subKey)) continue;
      const key = `media/${subKey}`;
      const bytes =
        file.encoding === "base64"
          ? decodeBase64(file.content)
          : new TextEncoder().encode(file.content);
      const mimeType = inferMimeType(subKey, file.contentType);
      if (!isAllowedMediaMime(mimeType) || looksLikeActiveMarkup(bytes)) continue;
      const hash = await sha256Hex(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      );
      await runtime.media.put(key, bytes, { contentType: mimeType });
      await runtime.db.execute(
        `INSERT OR REPLACE INTO media (id, r2_key, filename, content_type, size_bytes, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          randomId(),
          key,
          subKey.split("/").pop() ?? subKey,
          mimeType,
          bytes.byteLength,
          hash,
          new Date().toISOString(),
        ]
      );
      importedMedia++;
    }
  }

  // Track existing slugs so re-importing is idempotent
  const site = await getSiteSettings(runtime.db, fallbackOrigin);
  const [existingPosts, existingPages] = await Promise.all([
    listPosts(runtime.db, { kind: "post", status: "all", limit: 2000 }),
    listPosts(runtime.db, { kind: "page", status: "all", limit: 2000 }),
  ]);
  const existingKeys = new Set(
    [...existingPosts.items, ...existingPages.items].map((p) => `${p.kind}:${p.slug}`)
  );

  // 3. Import Markdown posts, pages and replies
  for (const file of payload.files) {
    const clean = file.path.replace(/^\/+/, "");
    const isPost = clean.startsWith("content/posts/") && clean.endsWith(".md");
    const isPage = clean.startsWith("content/pages/") && clean.endsWith(".md");
    const isReply = clean.startsWith("content/replies/") && clean.endsWith(".md");
    if (!isPost && !isPage && !isReply) continue;

    const { meta, body } = parseMarkdownFrontmatter(file.content);
    const filename = clean.split("/").pop()!.replace(/\.md$/i, "");
    const datePrefixMatch = /^(\d{4}-\d{2}-\d{2})-(.+)$/.exec(filename);

    const slug =
      typeof meta.slug === "string" && meta.slug.trim()
        ? meta.slug.trim()
        : datePrefixMatch
          ? datePrefixMatch[2]!
          : filename;

    const kind = isPage ? "page" : isReply ? "reply" : "post";
    if (existingKeys.has(`${kind}:${slug}`)) {
      skippedPosts++;
      continue;
    }

    const rawInReplyTo = meta.in_reply_to;
    let inReplyTo: string | null = null;
    let replyTarget: Record<string, string> | null = null;
    if (typeof rawInReplyTo === "string" && rawInReplyTo.trim()) {
      inReplyTo = rawInReplyTo.trim();
    } else if (rawInReplyTo && typeof rawInReplyTo === "object" && !Array.isArray(rawInReplyTo)) {
      const obj = rawInReplyTo as Record<string, unknown>;
      replyTarget = {};
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "string" && v.trim()) replyTarget[k] = v.trim();
      }
      inReplyTo = replyTarget.url ?? replyTarget.uri ?? null;
    }

    const title = typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : null;
    const rawDate =
      typeof meta.date === "string"
        ? meta.date
        : datePrefixMatch
          ? `${datePrefixMatch[1]}T12:00:00.000Z`
          : new Date().toISOString();
    const publishedAt = !Number.isNaN(Date.parse(rawDate))
      ? new Date(rawDate).toISOString()
      : new Date().toISOString();

    const status =
      meta.draft === true || meta.status === "draft"
        ? "draft"
        : meta.status === "scheduled"
          ? "scheduled"
          : "published";

    const categories = [
      ...normalizeStringArray(meta.categories),
      ...normalizeStringArray(meta.tags),
    ];
    const uniqueCategories = Array.from(new Set(categories));

    await createPost(
      runtime.db,
      {
        kind,
        title,
        slug,
        markdown: body,
        status,
        publishedAt,
        categories: uniqueCategories,
        photos: toPhotoItems(meta.photos),
        videos: toVideoItems(meta.videos),
        poster: typeof meta.poster === "string" ? meta.poster : null,
        inReplyTo,
        replyTarget: replyTarget ?? undefined,
        syndication: parseSyndicationMap(meta.syndication),
      },
      site.urlStyle
    );

    existingKeys.add(`${kind}:${slug}`);
    if (kind === "page") importedPages++;
    else importedPosts++;
  }

  // 4. Import Collections (Lists) from sumi.json and content/collections/<name>/*.md
  const knownCollections = new Set<string>();
  for (const [rawName, rawCfg] of Object.entries(rawCollectionsConfig)) {
    if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
    const cfg = rawCfg as Record<string, unknown>;
    const name = normalizeCollectionName(rawName);
    if (!name) continue;
    const existing = await getCollection(runtime.db, name);
    if (!existing) {
      const fields: CollectionField[] = Array.isArray(cfg.fields)
        ? cfg.fields
            .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
            .map((f) => {
              const key = String(f.key ?? f.name ?? "").trim();
              const label = String(f.label ?? key).trim();
              const rawType = String(f.type ?? "text");
              const type = (
                ["text", "textarea", "url", "image", "number", "date", "select", "rating", "boolean"].includes(rawType)
                  ? rawType
                  : "text"
              ) as CollectionField["type"];
              return {
                key,
                label: label || key,
                type,
                ...(Array.isArray(f.options) ? { options: f.options.map(String) } : {}),
                ...(typeof f.showInList === "boolean" ? { showInList: f.showInList } : {}),
              };
            })
            .filter((f) => f.key.length > 0)
        : [];
      const resObj =
        cfg.reservations && typeof cfg.reservations === "object" && !Array.isArray(cfg.reservations)
          ? (cfg.reservations as Record<string, unknown>)
          : null;
      await upsertCollection(runtime.db, {
        name,
        title: typeof cfg.title === "string" && cfg.title.trim() ? cfg.title.trim() : name,
        description: typeof cfg.description === "string" ? cfg.description : null,
        path: typeof cfg.path === "string" ? cfg.path : null,
        visibility: cfg.visibility === "unlisted" ? "unlisted" : "public",
        navigation: cfg.navigation === false ? false : true,
        layout: cfg.layout === "grid" ? "grid" : "list",
        groupBy: typeof cfg.groupBy === "string" ? cfg.groupBy : null,
        sortBy: typeof cfg.sortBy === "string" ? cfg.sortBy : null,
        sortOrder: cfg.sortOrder === "desc" ? "desc" : "asc",
        fields,
        reservations: resObj
          ? {
              enabled: Boolean(resObj.enabled),
              defaultRevealDate:
                typeof resObj.defaultRevealDate === "string"
                  ? (parseRevealDateInput(resObj.defaultRevealDate) ?? null)
                  : null,
            }
          : null,
      });
      importedCollections++;
    }
    knownCollections.add(name);
  }

  for (const file of payload.files) {
    const clean = file.path.replace(/^\/+/, "");
    const match = /^content\/collections\/([^/]+)\/([^/]+)\.md$/i.exec(clean);
    if (!match) continue;
    const colName = normalizeCollectionName(match[1]!);
    const fileSlug = match[2]!.trim();
    if (!colName || !fileSlug) continue;

    if (!knownCollections.has(colName)) {
      const existing = await getCollection(runtime.db, colName);
      if (!existing) {
        await upsertCollection(runtime.db, {
          name: colName,
          title: colName.charAt(0).toUpperCase() + colName.slice(1),
        });
        importedCollections++;
      }
      knownCollections.add(colName);
    }

    const { meta, body } = parseMarkdownFrontmatter(file.content);
    const title =
      typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : fileSlug;
    const status = meta.draft === true || meta.status === "draft" ? "draft" : "published";
    const fields: Record<string, CollectionFieldValue> = {};
    for (const [k, v] of Object.entries(meta)) {
      if (k === "title" || k === "slug" || k === "draft" || k === "status") continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        fields[k] = v;
      } else if (Array.isArray(v)) {
        fields[k] = v.map((entry) => String(entry)).join(", ");
      }
    }

    await upsertCollectionItem(runtime.db, colName, {
      slug: typeof meta.slug === "string" && meta.slug.trim() ? meta.slug.trim() : fileSlug,
      title,
      fields,
      markdown: body,
      status,
    });
    importedCollectionItems++;
  }

  let importedThemes = 0;

  // 5. Import custom themes under themes/<id>/... when media storage is configured
  if (runtime.media) {
    const groupedThemes = new Map<string, { manifest: Partial<ThemeManifest>; files: Record<string, string> }>();
    for (const file of payload.files) {
      const clean = file.path.replace(/^\/+/, "");
      const themeMatch = /^themes\/([^/]+)\/(.+)$/.exec(clean);
      if (!themeMatch) continue;
      const themeId = slugify(themeMatch[1]!);
      const relPath = themeMatch[2]!.replace(/^\/+/, "");
      if (!themeId || isBuiltinThemeId(themeId) || !relPath) continue;

      const bucket = groupedThemes.get(themeId) ?? { manifest: {}, files: {} };
      if (relPath === "theme.json") {
        try {
          const text =
            file.encoding === "base64"
              ? new TextDecoder().decode(decodeBase64(file.content))
              : file.content;
          bucket.manifest = JSON.parse(text) as Partial<ThemeManifest>;
        } catch {
          // Ignore malformed theme.json
        }
      } else if (isAllowedThemeFile(relPath)) {
        if (isBinaryThemeFile(relPath)) {
          bucket.files[relPath] =
            file.encoding === "base64"
              ? encodeThemeBinaryFromBase64(file.content)
              : file.content;
        } else {
          bucket.files[relPath] =
            file.encoding === "base64"
              ? new TextDecoder().decode(decodeBase64(file.content))
              : file.content;
        }
      }
      groupedThemes.set(themeId, bucket);
    }

    for (const [themeId, bundle] of groupedThemes.entries()) {
      if (Object.keys(bundle.files).length === 0) continue;
      const name = bundle.manifest.name?.trim() || themeId;
      const manifest: ThemeManifest = {
        id: themeId,
        name,
        description: bundle.manifest.description,
        author: bundle.manifest.author,
        version: bundle.manifest.version ?? "1.0.0",
        navigation: bundle.manifest.navigation ?? true,
        settings: bundle.manifest.settings ?? [],
      };
      await saveCustomTheme(runtime.db, runtime.media, {
        id: themeId,
        name,
        source: "custom",
        manifest,
        files: bundle.files,
      });
      importedThemes++;
    }
  }

  return {
    siteUpdated,
    importedPosts,
    importedPages,
    skippedPosts,
    importedMedia,
    importedCollections,
    importedCollectionItems,
    importedThemes,
  };
}
