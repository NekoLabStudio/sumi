import type { SumiRuntime } from "../ports/index.js";
import { createPost, type PostPhoto, type PostVideo, type SyndicationEntry } from "../db/posts.js";
import { getSiteSettings, updateSiteSettings } from "../db/site.js";
import { inferMimeType, isAllowedMediaMime, isBlockedMediaFilename, looksLikeActiveMarkup } from "../media/dimensions.js";
import { randomId, sha256Hex } from "../auth/crypto.js";
import { saveCustomTheme, type ThemeManifest } from "../db/themes.js";
import { isBuiltinThemeId } from "../themes/registry.js";
import { encodeThemeBinaryFromBase64, isAllowedThemeFile, isBinaryThemeFile } from "../themes/files.js";
import { safeHttpUrl, sanitizeReturnTo } from "./safe-html.js";
import { buildUrlPath, slugify } from "./slug.js";
import { frontmatterString, parseFrontmatter, RESERVED_COLLECTION_ITEM_KEYS } from "./frontmatter.js";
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

export class InvalidSiteExport extends Error {}

export interface SiteImportPayload {
  files: ImportFileEntry[];
}

export interface SiteImportSummary {
  siteUpdated: boolean;
  importedPosts: number;
  importedPages: number;
  skippedPosts: number;
  importedMedia: number;
  importedCollections: number;
  importedCollectionItems: number;
  importedThemes: number;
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
        id: frontmatterString(obj.id) ?? undefined,
        uri: typeof obj.uri === "string" && obj.uri.startsWith("at://") ? obj.uri : undefined,
        cid: frontmatterString(obj.cid) ?? undefined,
        url: safeHttpUrl(frontmatterString(obj.url)) ?? undefined,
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

function importMediaKey(path: string): string | null {
  const match = /^content\/media\/(.+)$/.exec(path.replace(/^\/+/, ""));
  const name = match?.[1];
  if (!name || /[\\\0?#]/.test(name) || name.includes("..") || isBlockedMediaFilename(name)) return null;
  if (name.split("/").some(part => !part || part === ".")) return null;
  return `media/${name}`;
}

async function storeImportedMedia(
  runtime: SumiRuntime,
  key: string,
  bytes: Uint8Array,
  contentType?: string
): Promise<"stored" | "unchanged" | "conflict" | "invalid"> {
  const mime = inferMimeType(key, contentType);
  if (!runtime.media || !isAllowedMediaMime(mime) || looksLikeActiveMarkup(bytes)) return "invalid";
  const hash = await sha256Hex(bytes);
  const existing = await runtime.db.first<{ sha256: string }>("SELECT sha256 FROM media WHERE r2_key = ?", [key]);
  if (existing) {
    if (existing.sha256 !== hash) return "conflict";
    // A previous attempt may have completed the database write but lost its response.
    const object = await runtime.media.get(key, { start: 0, end: 0 });
    if (object?.body instanceof ReadableStream) await object.body.cancel();
    if (object) return "unchanged";
  }
  await runtime.media.put(key, bytes, { contentType: mime });
  await runtime.db.execute(
    `INSERT INTO media (id, r2_key, filename, content_type, size_bytes, sha256, created_at, imported)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(r2_key) DO NOTHING`,
    [randomId(), key, key.split("/").pop()!, mime, bytes.byteLength, hash, new Date().toISOString()]
  );
  return "stored";
}

function importDate(value: unknown): string | null {
  const raw = frontmatterString(value);
  if (!raw) return null;
  // Treat timestamps without an offset as UTC on every host.
  const iso = raw.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const date = new Date(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(iso) ? iso + "Z" : iso);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export async function importSiteBundle(
  runtime: SumiRuntime,
  payload: SiteImportPayload,
  fallbackOrigin: string
): Promise<SiteImportSummary> {
  let siteUpdated = false;
  let importedPosts = 0;
  let importedPages = 0;
  let skippedPosts = 0;
  let importedMedia = 0;
  let importedCollections = 0;
  let importedCollectionItems = 0;

  // A partial API bundle can omit settings. Validate any supplied settings before writing files.
  const configFile = payload.files.find((f) => f.path.replace(/^\/+/, "") === "sumi.json");
  let rawCollectionsConfig: Record<string, unknown> = {};
  if (configFile) {
    let siteBlock: Record<string, unknown>;
    try {
      siteBlock = JSON.parse(configFile.content);
    } catch {
      throw new InvalidSiteExport("Invalid JSON in sumi.json.");
    }
    if (!siteBlock || typeof siteBlock !== "object" || Array.isArray(siteBlock) || "site" in siteBlock) {
      throw new InvalidSiteExport("Expected a Sumi v3 export.");
    }
    if (siteBlock.collections && typeof siteBlock.collections === "object" && !Array.isArray(siteBlock.collections)) {
      rawCollectionsConfig = siteBlock.collections as Record<string, unknown>;
    }
    const { postsPerPage, feedLimit, categories } = siteBlock;
    const avatar = frontmatterString(siteBlock.avatar);
    await updateSiteSettings(
      runtime.db,
      {
        title: typeof siteBlock.title === "string" ? siteBlock.title : undefined,
        url: typeof siteBlock.url === "string" ? siteBlock.url : undefined,
        author: typeof siteBlock.author === "string" ? siteBlock.author : undefined,
        description: typeof siteBlock.description === "string" ? siteBlock.description : undefined,
        lang: typeof siteBlock.lang === "string" ? siteBlock.lang : undefined,
        timezone: typeof siteBlock.timezone === "string" ? siteBlock.timezone : undefined,
        avatar: avatar ? safeHttpUrl(avatar) ?? (sanitizeReturnTo(avatar, "") || undefined) : undefined,
        postsPerPage: typeof postsPerPage === "number" && Number.isInteger(postsPerPage) ? postsPerPage : undefined,
        feedLimit: typeof feedLimit === "number" ? feedLimit : undefined,
        categories: Array.isArray(categories) ? normalizeStringArray(categories) : undefined,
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
  }

  // Media in an unzipped site export lives under content/media/.
  if (runtime.media) {
    for (const file of payload.files) {
      const path = importMediaKey(file.path);
      if (!path) continue;
      const bytes = file.encoding === "base64" ? decodeBase64(file.content) : new TextEncoder().encode(file.content);
      const result = await storeImportedMedia(runtime, path, bytes, file.contentType);
      if (result === "stored") importedMedia++;
    }
  }

  const site = await getSiteSettings(runtime.db, fallbackOrigin);

  // Import Markdown posts, pages and replies
  for (const file of payload.files) {
    const clean = file.path.replace(/^\/+/, "");
    const isPost = clean.startsWith("content/posts/") && clean.endsWith(".md");
    const isPage = clean.startsWith("content/pages/") && clean.endsWith(".md");
    const isReply = clean.startsWith("content/replies/") && clean.endsWith(".md");
    if (!isPost && !isPage && !isReply) continue;

    const { meta, body } = parseFrontmatter(file.content);
    const filename = clean.split("/").pop()!.replace(/\.md$/i, "");
    const datePrefixMatch = /^(\d{4}-\d{2}-\d{2})-(.+)$/.exec(filename);

    const slug =
      frontmatterString(meta.slug) ??
      (datePrefixMatch
          ? datePrefixMatch[2]!
          : filename);

    const kind = isPage ? "page" : isReply ? "reply" : "post";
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

    const title = frontmatterString(meta.title);
    const rawDate =
      frontmatterString(meta.date) ??
      (datePrefixMatch
          ? `${datePrefixMatch[1]}T12:00:00.000Z`
          : new Date().toISOString());
    const publishedAt = importDate(rawDate) ?? new Date().toISOString();

    // A slug can recur on different days. Include drafts and tombstones in the check.
    const urlPath = buildUrlPath(kind, slug, publishedAt, site.urlStyle, site.timezone);
    if (await runtime.db.first("SELECT id FROM posts WHERE url_path = ?", [urlPath])) {
      skippedPosts++;
      continue;
    }
    const updated = importDate(meta.lastmod) ?? publishedAt;

    const status =
      meta.status === "draft"
        ? "draft"
        : meta.status === "scheduled"
          ? "scheduled"
          : "published";

    await createPost(
      runtime.db,
      {
        kind,
        title,
        slug,
        urlPath,
        markdown: body,
        status,
        publishedAt,
        categories: normalizeStringArray(meta.categories),
        photos: toPhotoItems(meta.photos),
        videos: toVideoItems(meta.videos),
        poster: typeof meta.poster === "string" ? meta.poster : null,
        inReplyTo,
        replyTarget: replyTarget ?? undefined,
        syndication: parseSyndicationMap(meta.syndication),
      },
      site.urlStyle,
      site.timezone,
      updated
    );

    if (kind === "page") importedPages++;
    else importedPosts++;
  }

  // Import Collections (Lists) from sumi.json and content/collections/<name>/*.md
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

    const { meta, body } = parseFrontmatter(file.content);
    const title = frontmatterString(meta.title) ?? fileSlug;
    const status = meta.status === "draft" ? "draft" : "published";
    const fields: Record<string, CollectionFieldValue> = {};
    for (const [k, v] of Object.entries(meta)) {
      if (RESERVED_COLLECTION_ITEM_KEYS.has(k)) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        fields[k] = v;
      } else if (Array.isArray(v)) {
        fields[k] = v.map((entry) => String(entry)).join(", ");
      }
    }

    await upsertCollectionItem(runtime.db, colName, {
      slug: frontmatterString(meta.slug) ?? fileSlug,
      title,
      fields,
      markdown: body,
      status,
    });
    importedCollectionItems++;
  }

  let importedThemes = 0;

  // Import custom themes under themes/<id>/... when media storage is configured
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
        feedAccentColor: bundle.manifest.feedAccentColor,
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
