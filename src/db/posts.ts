import type { Database } from "../ports/index.js";
import { randomId } from "../auth/crypto.js";
import { renderMarkdown } from "../content/markdown.js";
import { safeHttpUrl } from "../content/safe-html.js";
import { buildUrlPath, categorySlug, generatePostSlug, slugify, type UrlStyle } from "../content/slug.js";

export type PostKind = "post" | "page" | "reply";
export type PostStatus = "draft" | "scheduled" | "published" | "deleted";

export interface ReplyTargetMeta {
  url?: string;
  title?: string;
  author?: string;
  id?: string;
  uri?: string;
  cid?: string;
  rootUri?: string;
  rootCid?: string;
}

export interface PostPhoto {
  url: string;
  alt?: string;
  width?: number;
  height?: number;
}

export interface PostVideo {
  url: string;
  poster?: string;
  alt?: string;
  contentType?: string;
  sizeBytes?: number;
}

export interface SyndicationEntry {
  awaitingDelivery?: boolean;
  status: string;
  id?: string;
  uri?: string;
  cid?: string;
  url?: string;
  publishedAt?: string;
  error?: string;
}

/** Share links come from other servers (or imports); only web addresses are ever linked to. */
function withWebSyndicationUrls(entries: Record<string, SyndicationEntry>): Record<string, SyndicationEntry> {
  const out: Record<string, SyndicationEntry> = {};
  for (const [target, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== "object") continue;
    const { url, ...rest } = entry;
    const safeUrl = safeHttpUrl(url);
    out[target] = safeUrl ? { ...rest, url: safeUrl } : rest;
  }
  return out;
}

export interface PostRecord {
  id: string;
  kind: PostKind;
  slug: string;
  urlPath: string;
  title: string | null;
  markdown: string;
  html: string;
  excerptHtml: string | null;
  hasMore: boolean;
  status: PostStatus;
  publishedAt: string | null;
  updatedAt: string;
  categories: string[];
  photos: PostPhoto[];
  videos: PostVideo[];
  poster: string | null;
  inReplyTo: string | null;
  replyTarget: ReplyTargetMeta | null;
  syndication: Record<string, SyndicationEntry>;
  meta: Record<string, unknown>;
}

interface PostRow {
  id: string;
  kind: string;
  slug: string;
  url_path: string;
  title: string | null;
  markdown: string;
  html: string;
  excerpt_html: string | null;
  has_more: number;
  status: string;
  published_at: string | null;
  updated_at: string;
  categories_json: string;
  photos_json: string;
  videos_json?: string;
  poster?: string | null;
  syndication_json: string;
  meta_json: string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToPost(row: PostRow): PostRecord {
  const meta = parseJson<Record<string, unknown>>(row.meta_json, {});
  const replyTarget =
    meta.replyTarget && typeof meta.replyTarget === "object"
      ? (meta.replyTarget as ReplyTargetMeta)
      : null;
  const inReplyTo =
    httpUrlOrNull(typeof meta.inReplyTo === "string" ? meta.inReplyTo : null) ||
    httpUrlOrNull(replyTarget?.url) ||
    httpUrlOrNull(replyTarget?.uri);
  const kind: PostKind =
    row.kind === "page" ? "page" : row.kind === "reply" ? "reply" : "post";

  return {
    id: row.id,
    kind,
    slug: row.slug,
    urlPath: row.url_path,
    title: row.title,
    markdown: row.markdown,
    html: row.html,
    excerptHtml: row.excerpt_html,
    hasMore: row.has_more === 1,
    status: (row.status as PostStatus) || "published",
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
    categories: parseJson<string[]>(row.categories_json, []),
    photos: parseJson<PostPhoto[]>(row.photos_json, []),
    videos: parseJson<PostVideo[]>(row.videos_json, []),
    poster: row.poster ?? null,
    inReplyTo,
    replyTarget,
    syndication: withWebSyndicationUrls(parseJson<Record<string, SyndicationEntry>>(row.syndication_json, {})),
    meta,
  };
}

export interface CreatePostInput {
  kind?: PostKind;
  slug?: string;
  urlPath?: string;
  title?: string | null;
  markdown: string;
  status?: PostStatus;
  publishedAt?: string | null;
  categories?: string[];
  photos?: PostPhoto[];
  videos?: PostVideo[];
  poster?: string | null;
  inReplyTo?: string | null;
  replyTarget?: ReplyTargetMeta | null;
  syndicateTo?: string[];
  privateReply?: boolean;
  syndication?: Record<string, SyndicationEntry>;
  meta?: Record<string, unknown>;
}

export interface UpdatePostInput {
  syndicateTo?: string[];
  slug?: string;
  title?: string | null;
  markdown?: string;
  status?: PostStatus;
  publishedAt?: string | null;
  categories?: string[];
  photos?: PostPhoto[];
  videos?: PostVideo[];
  poster?: string | null;
  syndication?: Record<string, SyndicationEntry>;
  meta?: Record<string, unknown>;
}

function isSafePhotoUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    trimmed.startsWith("/") ||
    /^https?:\/\//i.test(trimmed)
  );
}

function positiveDimension(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 100_000) : undefined;
}

function httpUrlOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return /^https?:\/\//i.test(trimmed) || trimmed.startsWith("at://") ? trimmed : null;
}

function safeMediaUrlOrNull(url: string | null | undefined): string | null {
  const trimmed = url?.trim();
  return trimmed && isSafePhotoUrl(trimmed) ? trimmed : null;
}

function escapeMarkdownAlt(alt: string): string {
  return alt.trim().replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

function unescapeMarkdownAlt(alt: string): string {
  return alt.replace(/\\\[/g, "[").replace(/\\\]/g, "]").trim();
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractInlinePhotosFromMarkdown(markdown: string): PostPhoto[] {
  const results: PostPhoto[] = [];
  const seen = new Set<string>();
  const pattern = /!\[((?:\\.|[^\]\\])*)\]\((<[^>\r\n]+>|[^)\s]+)(?:\s+"[^"]*")?\)|<img\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown)) !== null) {
    if (match[2] !== undefined) {
      let url = match[2].trim();
      if (url.startsWith("<") && url.endsWith(">")) {
        url = url.slice(1, -1).trim();
      }
      if (!url || !isSafePhotoUrl(url) || seen.has(url)) continue;
      seen.add(url);
      const alt = unescapeMarkdownAlt(match[1] ?? "");
      results.push(alt ? { url, alt } : { url });
    } else if (match[3] !== undefined) {
      const attrs = match[3];
      const srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs);
      const url = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "").trim();
      if (!url || !isSafePhotoUrl(url) || seen.has(url)) continue;
      seen.add(url);
      const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const alt = (altMatch?.[1] ?? altMatch?.[2] ?? "").trim();
      results.push(alt ? { url, alt } : { url });
    }
  }
  return results;
}

export function appendMissingPhotosToMarkdown(markdown: string, photos: PostPhoto[]): string {
  const existingUrls = new Set(extractInlinePhotosFromMarkdown(markdown).map((p) => p.url));
  const missingLines: string[] = [];
  for (const photo of photos) {
    const url = (photo.url || "").trim();
    if (!url || !isSafePhotoUrl(url) || existingUrls.has(url) || markdown.includes(url)) continue;
    existingUrls.add(url);
    missingLines.push(`![${escapeMarkdownAlt(photo.alt ?? "")}](${url})`);
  }
  if (missingLines.length === 0) return markdown;
  const trimmed = markdown.trim();
  const block = missingLines.join("\n\n");
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

function removeStandalonePhotosFromMarkdown(markdown: string, removedUrls: Set<string>): string {
  if (removedUrls.size === 0) return markdown;
  let next = markdown;
  for (const url of removedUrls) {
    const escaped = escapeRegExpLiteral(url);
    const lineRe = new RegExp(
      `(?:^|\\r?\\n)[ \\t]*!\\[(?:\\\\.|[^\\]\\\\])*\\]\\(<?${escaped}>?(?:\\s+"[^"]*")?\\)[ \\t]*(?=\\r?\\n|$)`,
      "g"
    );
    next = next.replace(lineRe, "");
  }
  return next.replace(/\n{3,}/g, "\n\n").trim();
}

export function reconcileMarkdownAndPhotos(
  markdown: string,
  explicitPhotos: PostPhoto[] | undefined,
  metadataFallback: PostPhoto[] = []
): { markdown: string; photos: PostPhoto[] } {
  const metaByUrl = new Map<string, PostPhoto>();
  for (const photo of metadataFallback) {
    if (photo.url) metaByUrl.set(photo.url, photo);
  }
  for (const photo of explicitPhotos ?? []) {
    if (photo.url) {
      const prev = metaByUrl.get(photo.url);
      metaByUrl.set(photo.url, {
        ...(prev ?? {}),
        ...photo,
        url: photo.url,
        ...(photo.width === undefined && prev?.width !== undefined ? { width: prev.width } : {}),
        ...(photo.height === undefined && prev?.height !== undefined ? { height: prev.height } : {}),
      });
    }
  }

  const finalMarkdown =
    explicitPhotos && explicitPhotos.length > 0
      ? appendMissingPhotosToMarkdown(markdown, explicitPhotos)
      : markdown;

  const inline = extractInlinePhotosFromMarkdown(finalMarkdown);
  const reconciled: PostPhoto[] = [];
  const seen = new Set<string>();
  for (const entry of inline) {
    if (seen.has(entry.url)) continue;
    seen.add(entry.url);
    const meta = metaByUrl.get(entry.url);
    const alt = entry.alt || meta?.alt;
    const width = positiveDimension(meta?.width);
    const height = positiveDimension(meta?.height);
    reconciled.push({
      url: entry.url,
      ...(alt ? { alt } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    });
  }
  return { markdown: finalMarkdown, photos: reconciled };
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function extractInlineVideosFromMarkdown(markdown: string): PostVideo[] {
  const results: PostVideo[] = [];
  const seen = new Set<string>();
  const pattern = /<video\b([^>]*)>([\s\S]*?)<\/video>|<video\b([^>]*)\/?>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown)) !== null) {
    const attrs = match[1] ?? match[3] ?? "";
    const inner = match[2] ?? "";
    let srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs);
    if (!srcMatch && inner) {
      srcMatch = /<source\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(inner);
    }
    const url = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "").trim();
    if (!url || !isSafePhotoUrl(url) || seen.has(url)) continue;
    seen.add(url);
    const posterMatch = /\bposter\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
    const poster = (posterMatch?.[1] ?? posterMatch?.[2] ?? "").trim();
    const altMatch = /\b(?:aria-label|title)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const alt = (altMatch?.[1] ?? altMatch?.[2] ?? "").trim();
    results.push({
      url,
      ...(poster && isSafePhotoUrl(poster) ? { poster } : {}),
      ...(alt ? { alt } : {}),
    });
  }
  return results;
}

export function appendMissingVideosToMarkdown(
  markdown: string,
  videos: PostVideo[],
  fallbackPoster?: string | null
): string {
  const existingUrls = new Set(extractInlineVideosFromMarkdown(markdown).map((v) => v.url));
  const missingLines: string[] = [];
  for (const video of videos) {
    const url = (video.url || "").trim();
    if (!url || !isSafePhotoUrl(url) || existingUrls.has(url) || markdown.includes(url)) continue;
    existingUrls.add(url);
    const poster = (video.poster || fallbackPoster || "").trim();
    const posterAttr = poster && isSafePhotoUrl(poster) ? ` poster="${escapeHtmlAttr(poster)}"` : "";
    const alt = (video.alt || "").trim();
    const labelAttr = alt ? ` aria-label="${escapeHtmlAttr(alt)}"` : "";
    missingLines.push(`<video controls playsinline${posterAttr}${labelAttr} src="${escapeHtmlAttr(url)}"></video>`);
  }
  if (missingLines.length === 0) return markdown;
  const trimmed = markdown.trim();
  const block = missingLines.join("\n\n");
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

function removeStandaloneVideosFromMarkdown(markdown: string, removedUrls: Set<string>): string {
  if (removedUrls.size === 0) return markdown;
  let next = markdown;
  for (const url of removedUrls) {
    const escaped = escapeRegExpLiteral(url);
    const lineRe = new RegExp(
      `(?:^|\\r?\\n)[ \\t]*<video\\b[^>]*\\bsrc=["']${escaped}["'][^>]*>(?:[\\s\\S]*?<\\/video>)?[ \\t]*(?=\\r?\\n|$)`,
      "gi"
    );
    next = next.replace(lineRe, "");
  }
  return next.replace(/\n{3,}/g, "\n\n").trim();
}

export function reconcileMarkdownAndVideos(
  markdown: string,
  explicitVideos: PostVideo[] | undefined,
  metadataFallback: PostVideo[] = [],
  fallbackPoster?: string | null
): { markdown: string; videos: PostVideo[] } {
  const metaByUrl = new Map<string, PostVideo>();
  for (const video of metadataFallback) {
    if (video.url) metaByUrl.set(video.url, video);
  }
  for (const video of explicitVideos ?? []) {
    if (video.url) {
      const prev = metaByUrl.get(video.url);
      metaByUrl.set(video.url, {
        ...(prev ?? {}),
        ...video,
        url: video.url,
        ...(video.poster === undefined && prev?.poster !== undefined ? { poster: prev.poster } : {}),
        ...(video.alt === undefined && prev?.alt !== undefined ? { alt: prev.alt } : {}),
        ...(video.contentType === undefined && prev?.contentType !== undefined ? { contentType: prev.contentType } : {}),
        ...(video.sizeBytes === undefined && prev?.sizeBytes !== undefined ? { sizeBytes: prev.sizeBytes } : {}),
      });
    }
  }

  const finalMarkdown =
    explicitVideos && explicitVideos.length > 0
      ? appendMissingVideosToMarkdown(markdown, explicitVideos, fallbackPoster)
      : markdown;

  const inline = extractInlineVideosFromMarkdown(finalMarkdown);
  const reconciled: PostVideo[] = [];
  const seen = new Set<string>();
  for (const entry of inline) {
    if (seen.has(entry.url)) continue;
    seen.add(entry.url);
    const meta = metaByUrl.get(entry.url);
    const poster = safeMediaUrlOrNull(entry.poster || meta?.poster);
    const alt = entry.alt || meta?.alt;
    reconciled.push({
      url: entry.url,
      ...(poster ? { poster } : {}),
      ...(alt ? { alt } : {}),
      ...(meta?.contentType ? { contentType: meta.contentType } : {}),
      ...(meta?.sizeBytes !== undefined ? { sizeBytes: meta.sizeBytes } : {}),
    });
  }
  return { markdown: finalMarkdown, videos: reconciled };
}

function normalizeCategories(categories?: string[]): string[] {
  if (!categories) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of categories) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

async function resolveUniqueUrlPath(
  db: Database,
  kind: PostKind,
  baseSlug: string,
  publishedAt: string,
  urlStyle: UrlStyle,
  timezone: string,
  excludeId?: string
): Promise<{ slug: string; urlPath: string }> {
  let attempt = 0;
  while (attempt < 100) {
    const candidateSlug = attempt === 0 ? baseSlug : `${baseSlug}-${attempt + 1}`;
    const candidatePath = buildUrlPath(kind, candidateSlug, publishedAt, urlStyle, timezone);
    const existing = excludeId
      ? await db.first<{ id: string }>("SELECT id FROM posts WHERE url_path = ? AND id != ?", [candidatePath, excludeId])
      : await db.first<{ id: string }>("SELECT id FROM posts WHERE url_path = ?", [candidatePath]);
    if (!existing) {
      return { slug: candidateSlug, urlPath: candidatePath };
    }
    attempt += 1;
  }
  const fallbackSlug = `${baseSlug}-${Date.now().toString(36)}`;
  return {
    slug: fallbackSlug,
    urlPath: buildUrlPath(kind, fallbackSlug, publishedAt, urlStyle, timezone),
  };
}

export async function createPost(
  db: Database,
  input: CreatePostInput,
  urlStyle: UrlStyle,
  timezone = "UTC",
  importedUpdatedAt?: string
): Promise<PostRecord> {
  const now = new Date();
  const nowIso = now.toISOString();
  const kind: PostKind = input.kind ?? "post";
  const parsedPublished = input.publishedAt ? Date.parse(input.publishedAt) : NaN;
  const publishedAt = Number.isFinite(parsedPublished) ? new Date(parsedPublished).toISOString() : nowIso;

  let status: PostStatus = input.status ?? "published";
  if (status === "scheduled" && !Number.isFinite(parsedPublished)) status = "draft";
  if (status === "published" && new Date(publishedAt).getTime() > now.getTime() + 1000) {
    status = "scheduled";
  }

  const baseSlug = input.slug?.trim()
    ? slugify(input.slug)
    : generatePostSlug(input.title, input.markdown, publishedAt);

  let slug = baseSlug;
  let urlPath: string;
  if (input.urlPath?.trim()) {
    const normalized = input.urlPath.trim();
    urlPath = normalized.endsWith("/") ? normalized : `${normalized}/`;
    if (!urlPath.startsWith("/")) urlPath = `/${urlPath}`;
  } else {
    const resolved = await resolveUniqueUrlPath(db, kind, baseSlug, publishedAt, urlStyle, timezone);
    slug = resolved.slug;
    urlPath = resolved.urlPath;
  }

  const reconciledPhotos = reconcileMarkdownAndPhotos(input.markdown, input.photos);
  const reconciledVideos = reconcileMarkdownAndVideos(
    reconciledPhotos.markdown,
    input.videos,
    [],
    input.poster?.trim() || null
  );
  const finalMarkdown = reconciledVideos.markdown;
  const photos = reconciledPhotos.photos;
  const videos = reconciledVideos.videos;

  const rendered = renderMarkdown(finalMarkdown);
  const id = randomId();
  const categories = normalizeCategories(input.categories);
  const poster = safeMediaUrlOrNull(input.poster) || videos[0]?.poster || null;
  const syndication = input.syndication ?? {};
  const meta: Record<string, unknown> = { ...(input.meta ?? {}) };
  const replyTarget = input.replyTarget ?? null;
  const inReplyTo =
    httpUrlOrNull(input.inReplyTo) || httpUrlOrNull(replyTarget?.url) || httpUrlOrNull(replyTarget?.uri);
  if (inReplyTo) meta.inReplyTo = inReplyTo;
  if (replyTarget) meta.replyTarget = replyTarget;
  if (Array.isArray(input.syndicateTo)) {
    meta.syndicateTo = input.syndicateTo;
  }
  if (input.privateReply) {
    meta.privateReply = true;
  }

  await db.execute(
    `INSERT INTO posts (
      id, kind, slug, url_path, title, markdown, html, excerpt_html, has_more,
      status, published_at, updated_at, categories_json, photos_json, videos_json, poster,
      syndication_json, meta_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      kind,
      slug,
      urlPath,
      input.title?.trim() || null,
      finalMarkdown,
      rendered.html,
      rendered.excerptHtml,
      rendered.hasMore ? 1 : 0,
      status,
      publishedAt,
      importedUpdatedAt ?? nowIso,
      JSON.stringify(categories),
      JSON.stringify(photos),
      JSON.stringify(videos),
      poster,
      JSON.stringify(syndication),
      JSON.stringify(meta),
    ]
  );

  return {
    id,
    kind,
    slug,
    urlPath,
    title: input.title?.trim() || null,
    markdown: finalMarkdown,
    html: rendered.html,
    excerptHtml: rendered.excerptHtml,
    hasMore: rendered.hasMore,
    status,
    publishedAt,
    updatedAt: nowIso,
    categories,
    photos,
    videos,
    poster,
    inReplyTo,
    replyTarget,
    syndication,
    meta,
  };
}

/**
 * Sets cross-post entries in one statement, so concurrent jobs never overwrite each other's
 * targets. Returns false when the post is gone or deleted (nothing is written).
 */
export async function mergePostSyndication(
  db: Database,
  id: string,
  patch: Record<string, SyndicationEntry>
): Promise<boolean> {
  const entries = Object.entries(patch);
  if (entries.length === 0) return false;
  let expr = "COALESCE(syndication_json, '{}')";
  const params: unknown[] = [];
  for (const [target, entry] of entries) {
    expr = `json_set(${expr}, ?, json(?))`;
    params.push(`$.${JSON.stringify(target)}`, JSON.stringify(entry));
  }
  const res = await db.execute(
    `UPDATE posts SET syndication_json = ${expr}, updated_at = ? WHERE id = ? AND status != 'deleted'`,
    [...params, new Date().toISOString(), id]
  );
  return res.changes > 0;
}

export async function updatePost(
  db: Database,
  id: string,
  input: UpdatePostInput,
  urlStyle: UrlStyle,
  timezone = "UTC"
): Promise<PostRecord | null> {
  const current = await getPostById(db, id);
  if (!current) return null;

  const now = new Date();
  const nowIso = now.toISOString();
  const title = input.title !== undefined ? input.title?.trim() || null : current.title;

  let markdown = current.markdown;
  let photos = current.photos;
  let videos = current.videos;
  let markdownChanged = false;
  if (input.markdown !== undefined && input.photos !== undefined) {
    const rec = reconcileMarkdownAndPhotos(input.markdown, input.photos, current.photos);
    markdown = rec.markdown;
    photos = rec.photos;
    markdownChanged = true;
  } else if (input.markdown !== undefined) {
    const rec = reconcileMarkdownAndPhotos(input.markdown, undefined, current.photos);
    markdown = rec.markdown;
    photos = rec.photos;
    markdownChanged = true;
  } else if (input.photos !== undefined) {
    const nextUrls = new Set(input.photos.map((p) => p.url));
    const removedUrls = new Set(current.photos.map((p) => p.url).filter((u) => !nextUrls.has(u)));
    const stripped = removeStandalonePhotosFromMarkdown(current.markdown, removedUrls);
    const rec = reconcileMarkdownAndPhotos(stripped, input.photos, current.photos);
    markdown = rec.markdown;
    photos = rec.photos;
    markdownChanged = markdown !== current.markdown;
  }

  const effectivePoster = input.poster !== undefined ? safeMediaUrlOrNull(input.poster) : current.poster;
  if (input.markdown !== undefined && input.videos !== undefined) {
    const recV = reconcileMarkdownAndVideos(markdown, input.videos, current.videos, effectivePoster);
    markdown = recV.markdown;
    videos = recV.videos;
    markdownChanged = true;
  } else if (input.markdown !== undefined) {
    const recV = reconcileMarkdownAndVideos(markdown, undefined, current.videos, effectivePoster);
    markdown = recV.markdown;
    videos = recV.videos;
    markdownChanged = true;
  } else if (input.videos !== undefined) {
    const nextUrls = new Set(input.videos.map((v) => v.url));
    const removedUrls = new Set(current.videos.map((v) => v.url).filter((u) => !nextUrls.has(u)));
    const stripped = removeStandaloneVideosFromMarkdown(markdown, removedUrls);
    const recV = reconcileMarkdownAndVideos(stripped, input.videos, current.videos, effectivePoster);
    markdown = recV.markdown;
    videos = recV.videos;
    markdownChanged = markdownChanged || markdown !== current.markdown;
  }

  const rendered = markdownChanged
    ? renderMarkdown(markdown)
    : { html: current.html, excerptHtml: current.excerptHtml, hasMore: current.hasMore };

  let publishedAt = current.publishedAt;
  if (input.publishedAt !== undefined) {
    if (!input.publishedAt) {
      publishedAt = null;
    } else {
      const parsedMs = Date.parse(input.publishedAt);
      if (Number.isFinite(parsedMs)) {
        publishedAt = new Date(parsedMs).toISOString();
      }
    }
  }

  let status: PostStatus = input.status ?? current.status;
  if (status === "scheduled" && (!publishedAt || (input.publishedAt && !Number.isFinite(Date.parse(input.publishedAt))))) {
    status = "draft";
    publishedAt = null;
  }
  if (status === "published" && publishedAt && new Date(publishedAt).getTime() > now.getTime() + 1000) {
    status = "scheduled";
  }

  let slug = current.slug;
  let urlPath = current.urlPath;
  if (input.slug !== undefined && slugify(input.slug) !== current.slug) {
    const resolved = await resolveUniqueUrlPath(
      db,
      current.kind,
      slugify(input.slug) || current.slug,
      publishedAt ?? nowIso,
      urlStyle,
      timezone,
      current.id
    );
    slug = resolved.slug;
    urlPath = resolved.urlPath;
  }

  const categories = input.categories !== undefined ? normalizeCategories(input.categories) : current.categories;
  const poster = effectivePoster || videos[0]?.poster || null;
  const meta = { ...current.meta, ...input.meta };
  if (Array.isArray(input.syndicateTo)) meta.syndicateTo = input.syndicateTo;

  // A share job may have saved its result since we read the post.
  const row = await db.first<PostRow>(
    `UPDATE posts SET
      slug = ?, url_path = ?, title = ?, markdown = ?, html = ?, excerpt_html = ?,
      has_more = ?, status = ?, published_at = ?, updated_at = ?,
      categories_json = ?, photos_json = ?, videos_json = ?, poster = ?,
      syndication_json = COALESCE(?, syndication_json), meta_json = ?
    WHERE id = ? RETURNING *`,
    [
      slug,
      urlPath,
      title,
      markdown,
      rendered.html,
      rendered.excerptHtml,
      rendered.hasMore ? 1 : 0,
      status,
      publishedAt,
      nowIso,
      JSON.stringify(categories),
      JSON.stringify(photos),
      JSON.stringify(videos),
      poster,
      input.syndication === undefined ? null : JSON.stringify(input.syndication),
      JSON.stringify(meta),
      id,
    ]
  );

  return row ? rowToPost(row) : null;
}

/**
 * Soft-deletes a post and returns it for the delete hooks: the status it had before, with the
 * cross-posts saved right up to the delete. Null when it doesn't exist or was already deleted.
 */
export async function deletePost(db: Database, id: string): Promise<PostRecord | null> {
  const previous = await getPostById(db, id);
  if (!previous || previous.status === "deleted") return null;
  const row = await db.first<PostRow>(
    "UPDATE posts SET status = 'deleted', updated_at = ? WHERE id = ? AND status != 'deleted' RETURNING *",
    [new Date().toISOString(), id]
  );
  return row ? { ...rowToPost(row), status: previous.status } : null;
}

export async function getPostById(db: Database, id: string): Promise<PostRecord | null> {
  const row = await db.first<PostRow>("SELECT * FROM posts WHERE id = ?", [id]);
  return row ? rowToPost(row) : null;
}

export async function getPostByUrlPath(
  db: Database,
  urlPath: string,
  includeNonPublished = false
): Promise<PostRecord | null> {
  const normalized = urlPath.endsWith("/") ? urlPath : `${urlPath}/`;
  const row = includeNonPublished
    ? await db.first<PostRow>("SELECT * FROM posts WHERE url_path = ?", [normalized])
    : await db.first<PostRow>("SELECT * FROM posts WHERE url_path = ? AND status = 'published'", [normalized]);
  return row ? rowToPost(row) : null;
}

export async function getAdjacentPosts(
  db: Database,
  post: PostRecord
): Promise<{ previous: PostRecord | null; next: PostRecord | null }> {
  const pivot = post.publishedAt ?? post.updatedAt;
  const [olderRow, newerRow] = await Promise.all([
    db.first<PostRow>(
      `SELECT * FROM posts
       WHERE kind = 'post' AND status = 'published' AND id != ?
         AND COALESCE(published_at, updated_at) <= ?
       ORDER BY COALESCE(published_at, updated_at) DESC, id DESC
       LIMIT 1`,
      [post.id, pivot]
    ),
    db.first<PostRow>(
      `SELECT * FROM posts
       WHERE kind = 'post' AND status = 'published' AND id != ?
         AND COALESCE(published_at, updated_at) >= ?
       ORDER BY COALESCE(published_at, updated_at) ASC, id ASC
       LIMIT 1`,
      [post.id, pivot]
    ),
  ]);
  return {
    previous: olderRow ? rowToPost(olderRow) : null,
    next: newerRow ? rowToPost(newerRow) : null,
  };
}

export interface ListPostsOptions {
  kind?: PostKind;
  status?: PostStatus | "all";
  limit?: number;
  offset?: number;
  category?: string;
  titledOnly?: boolean;
}

export interface PostListResult {
  items: PostRecord[];
  total: number;
}

function postListFilter(options: Pick<ListPostsOptions, "kind" | "status" | "titledOnly">): {
  where: string;
  params: unknown[];
} {
  const kind = options.kind ?? "post";
  const status = options.status ?? "published";
  const conditions: string[] = ["kind = ?"];
  const params: unknown[] = [kind];

  if (status === "all") {
    conditions.push("status != 'deleted'");
  } else {
    conditions.push("status = ?");
    params.push(status);
  }

  if (options.titledOnly) {
    conditions.push("title IS NOT NULL AND TRIM(title) != ''");
  }

  return { where: conditions.join(" AND "), params };
}

/** One page of entries (at most 500), newest first. Use `listAllPosts` when every entry is needed. */
export async function listPosts(db: Database, options: ListPostsOptions = {}): Promise<PostListResult> {
  const limit = Math.max(1, Math.min(500, options.limit ?? 20));
  const offset = Math.max(0, options.offset ?? 0);
  const { where, params } = postListFilter(options);

  if (options.category) {
    const targetSlug = categorySlug(options.category);
    const allRows = await db.query<PostRow>(
      `SELECT * FROM posts WHERE ${where} ORDER BY published_at DESC, updated_at DESC`,
      params
    );
    const filtered = allRows
      .map(rowToPost)
      .filter((post) => post.categories.some((cat) => categorySlug(cat) === targetSlug));
    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  }

  const countRow = await db.first<{ count: number }>(
    `SELECT COUNT(*) AS count FROM posts WHERE ${where}`,
    params
  );

  const rows = await db.query<PostRow>(
    `SELECT * FROM posts WHERE ${where} ORDER BY published_at DESC, updated_at DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return {
    items: rows.map(rowToPost),
    total: Number(countRow?.count ?? 0),
  };
}

/** Every matching entry, newest first, for exports, sitemaps and other whole-site work. */
export async function listAllPosts(
  db: Database,
  options: Pick<ListPostsOptions, "kind" | "status" | "titledOnly"> = {}
): Promise<PostRecord[]> {
  const { where, params } = postListFilter(options);
  const rows = await db.query<PostRow>(
    `SELECT * FROM posts WHERE ${where} ORDER BY published_at DESC, updated_at DESC`,
    params
  );
  return rows.map(rowToPost);
}

/** The live (not deleted) entry of `kind` with this slug, if any. */
export async function findPostBySlug(db: Database, kind: PostKind, slug: string): Promise<PostRecord | null> {
  const row = await db.first<PostRow>(
    "SELECT * FROM posts WHERE kind = ? AND slug = ? AND status != 'deleted' ORDER BY published_at DESC LIMIT 1",
    [kind, slug]
  );
  return row ? rowToPost(row) : null;
}

export interface CategorySummary {
  name: string;
  slug: string;
  urlPath: string;
  count: number;
}

export async function listCategories(db: Database): Promise<CategorySummary[]> {
  const rows = await db.query<{ categories_json: string }>(
    "SELECT categories_json FROM posts WHERE kind = 'post' AND status = 'published'"
  );

  const map = new Map<string, CategorySummary>();
  for (const row of rows) {
    const cats = parseJson<string[]>(row.categories_json, []);
    for (const name of cats) {
      const slug = categorySlug(name);
      const existing = map.get(slug);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(slug, {
          name,
          slug,
          urlPath: `/categories/${slug}/`,
          count: 1,
        });
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export async function publishDueScheduledPosts(db: Database, nowIso = new Date().toISOString()): Promise<PostRecord[]> {
  const due = await db.query<PostRow>(
    `SELECT * FROM posts
     WHERE status = 'scheduled' AND published_at IS NOT NULL AND published_at <= ?`,
    [nowIso]
  );
  if (due.length === 0) return [];
  await db.execute(
    `UPDATE posts
     SET status = 'published', updated_at = ?
     WHERE status = 'scheduled' AND published_at IS NOT NULL AND published_at <= ?`,
    [nowIso, nowIso]
  );
  return due.map((row) => rowToPost({ ...row, status: "published", updated_at: nowIso }));
}

export async function nextScheduledPostTime(db: Database): Promise<number | null> {
  const row = await db.first<{ published_at: string }>(
    `SELECT published_at FROM posts
     WHERE status = 'scheduled' AND published_at IS NOT NULL
     ORDER BY published_at ASC LIMIT 1`
  );
  if (!row?.published_at) return null;
  const ms = Date.parse(row.published_at);
  return Number.isFinite(ms) ? ms : null;
}
