import { postExcerpt } from "./excerpt.js";
import { Liquid, type FS, type Template } from "liquidjs";
import type { PostRecord } from "../db/posts.js";
import { effectiveSiteAuthor, type SiteSettings } from "../db/site.js";
import type { ResolvedTheme } from "../themes/registry.js";
import { isEncodedThemeBinary } from "../themes/files.js";
import { categorySlug } from "../content/slug.js";
import { stripHtml } from "../content/markdown.js";
import { escapeHtml, normalizeIsoDate, safeHttpUrl } from "../content/safe-html.js";
import {
  buildResponsiveSrcset,
  DEFAULT_RESPONSIVE_SIZES,
  enrichHtmlWithResponsiveImages,
  extractMediaKeyFromUrl,
  type MediaVariantInfo,
} from "../media/variants.js";
import type { WebmentionRecord } from "../webmentions/db.js";
import { extractBlueskyAtUri, extractFlickrPhotoId } from "../syndication/replies-sync.js";
import { buildThemeOverridesStyle, resolveThemeDisplay } from "../themes/accent.js";

interface CachedEngine {
  liquid: Liquid;
  parsed: Map<string, Template[]>;
}

const engineCache = new Map<string, CachedEngine>();

function createMemoryFs(files: Record<string, string>): FS {
  const normalize = (filepath: string): string => filepath.replace(/^\/+/, "");
  const lookup = (filepath: string): string | undefined => {
    const clean = normalize(filepath);
    if (Object.hasOwn(files, clean) && !isEncodedThemeBinary(files[clean]!)) return files[clean];
    const withExt = `${clean}.liquid`;
    if (Object.hasOwn(files, withExt) && !isEncodedThemeBinary(files[withExt]!)) {
      return files[withExt];
    }
    return undefined;
  };

  return {
    sep: "/",
    existsSync: (filepath: string) => lookup(filepath) !== undefined,
    exists: async (filepath: string) => lookup(filepath) !== undefined,
    readFileSync: (filepath: string) => {
      const content = lookup(filepath);
      if (content === undefined) {
        throw new Error(`Template not found: ${filepath}`);
      }
      return content;
    },
    readFile: async (filepath: string) => {
      const content = lookup(filepath);
      if (content === undefined) {
        throw new Error(`Template not found: ${filepath}`);
      }
      return content;
    },
    resolve: (_dir: string, file: string, ext: string) => {
      const clean = normalize(file);
      if (clean.endsWith(ext) || Object.hasOwn(files, clean)) return clean;
      return `${clean}${ext}`;
    },
    dirname: (filepath: string) => {
      const idx = filepath.lastIndexOf("/");
      return idx === -1 ? "" : filepath.slice(0, idx);
    },
  };
}

function getEngine(theme: ResolvedTheme): CachedEngine {
  const cacheKey = `${theme.id}:${theme.cacheKey}`;
  const existing = engineCache.get(cacheKey);
  if (existing) return existing;

  if (engineCache.size >= 4) {
    const oldest = engineCache.keys().next().value;
    if (oldest) engineCache.delete(oldest);
  }

  const liquid = new Liquid({
    fs: createMemoryFs(theme.files),
    extname: ".liquid",
    strictFilters: false,
    strictVariables: false,
    parseLimit: 500_000,
    renderLimit: 200_000,
    memoryLimit: 10_000_000,
  });

  liquid.registerFilter("post_excerpt", postExcerpt);

  const created: CachedEngine = {
    liquid,
    parsed: new Map(),
  };
  engineCache.set(cacheKey, created);
  return created;
}

export function formatPostDate(iso: string | null, timezone = "UTC", lang = "en"): string {
  if (!iso) return "";
  try {
    return new Intl.DateTimeFormat(lang, {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: timezone,
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString().slice(0, 10);
  }
}

export interface SerializedPhoto {
  url: string;
  alt?: string;
  width?: number;
  height?: number;
  srcset?: string;
  sizes?: string;
  variants?: Record<string, string>;
}

export interface ReplyChannel {
  kind: "fediverse" | "microblog" | "bluesky" | "pixelfed" | "flickr";
  label: string;
  url: string;
  handle?: string;
}

export interface SerializedPost {
  id: string;
  kind: PostRecord["kind"];
  slug: string;
  urlPath: string;
  canonicalUrl: string;
  title: string | null;
  displayTitle: string;
  markdown: string;
  html: string;
  excerptHtml: string | null;
  hasMore: boolean;
  dateIso: string;
  lastmodIso: string;
  dateDisplay: string;
  categories: string[];
  categoryLinks: { name: string; slug: string; url: string }[];
  photos: SerializedPhoto[];
  attachedPhotos: SerializedPhoto[];
  excerptPhotos: SerializedPhoto[];
  firstImage: string | null;
  firstImageAlt: string;
  videos: PostRecord["videos"];
  attachedVideos: PostRecord["videos"];
  excerptVideos: PostRecord["videos"];
  poster: string | null;
  inReplyTo: string | null;
  replyTarget: PostRecord["replyTarget"];
  syndicationLinks: { label: string; url: string }[];
  syndicationUrls: string[];
  replyChannels: ReplyChannel[];
  syndicationCommentsJson: string;
  previous?: { urlPath: string; displayTitle: string } | null;
  next?: { urlPath: string; displayTitle: string } | null;
}

function extractFirstHtmlImage(html: string): { src: string; alt: string } | null {
  const match = /<img\b[^>]*>/i.exec(html);
  if (!match) return null;
  const tag = match[0];
  const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/i.exec(tag);
  const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "").trim();
  if (!src) return null;
  const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  const alt = (altMatch?.[1] ?? altMatch?.[2] ?? "").trim();
  return { src, alt };
}

export interface SerializePostOptions {
  pdsPost?: { uri: string; url: string } | null;
  flickrCommentsEndpoint?: string | null;
  fediverseHandle?: string | null;
}

export interface SerializedWebmention extends WebmentionRecord {
  dateIso: string;
  dateDisplay: string;
  network: string;
  depth: number;
  tone: number;
  isRootSeparated: boolean;
}

function normalizeUrlForCompare(raw: string | null | undefined): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}${parsed.hash}`;
  } catch {
    return raw.trim().replace(/\/+$/, "").toLowerCase();
  }
}

function atUriRkey(uri: string | null | undefined): string {
  if (!uri || !uri.startsWith("at://")) return "";
  const parts = uri.split("/");
  return parts.length >= 5 ? parts[4] ?? "" : "";
}

function buildSyndicationCommentsJson(
  post: PostRecord,
  canonicalUrl: string,
  options?: SerializePostOptions
): string {
  const out: Record<string, Record<string, unknown>> = {};
  const syndication = post.syndication;

  for (const key of ["mastodon", "pixelfed"] as const) {
    const entry = syndication[key];
    if (!entry || entry.status !== "published" || !entry.url) continue;
    try {
      const parsed = new URL(entry.url);
      out[key] = {
        url: entry.url,
        instance: parsed.origin,
        label: key === "mastodon" ? "Mastodon" : "Pixelfed",
        ...(entry.id ? { id: String(entry.id) } : {}),
      };
    } catch {
      // ignore invalid URL
    }
  }

  // Bluesky / embedded ATProto PDS (Atmosphere) — preserve BOTH migrated PDS
  // and original syndicated Bluesky URIs so replies before & after migration
  // are never lost.
  const bskyEntry = syndication.bluesky?.status === "published" ? syndication.bluesky : undefined;
  const syndicatedBskyUri =
    extractBlueskyAtUri((bskyEntry as { uri?: string } | undefined)?.uri ?? bskyEntry?.id) ??
    extractBlueskyAtUri(bskyEntry?.url);
  const pdsUri = options?.pdsPost?.uri?.trim() || "";
  const pdsUrl = options?.pdsPost?.url?.trim() || "";

  const bskyUris: string[] = [];
  if (pdsUri) bskyUris.push(pdsUri);
  if (syndicatedBskyUri) {
    const sameAsPds =
      Boolean(pdsUri) &&
      (syndicatedBskyUri === pdsUri ||
        (atUriRkey(syndicatedBskyUri) !== "" &&
          atUriRkey(syndicatedBskyUri) === atUriRkey(pdsUri) &&
          normalizeUrlForCompare(bskyEntry?.url) === normalizeUrlForCompare(pdsUrl)));
    if (!sameAsPds && !bskyUris.includes(syndicatedBskyUri)) {
      bskyUris.push(syndicatedBskyUri);
    }
  }

  const primaryBskyUrl = pdsUrl || bskyEntry?.url || "";
  if (primaryBskyUrl || bskyUris.length > 0) {
    out.bluesky = {
      ...(primaryBskyUrl ? { url: primaryBskyUrl } : {}),
      ...(bskyUris[0] ? { uri: bskyUris[0] } : {}),
      ...(bskyUris.length > 0 ? { uris: bskyUris } : {}),
      label: pdsUri ? "Atmosphere" : "Bluesky",
    };
  }

  // Flickr (cached server-side endpoint + public reply link)
  const flickrEntry = syndication.flickr?.status === "published" ? syndication.flickr : undefined;
  if (flickrEntry && (flickrEntry.url || flickrEntry.id)) {
    const photoId = extractFlickrPhotoId(flickrEntry.id || flickrEntry.url);
    const flickrUrl =
      flickrEntry.url || (photoId ? `https://www.flickr.com/photo.gne?id=${encodeURIComponent(photoId)}` : "");
    if (flickrUrl || options?.flickrCommentsEndpoint) {
      out.flickr = {
        ...(flickrUrl ? { url: flickrUrl } : {}),
        ...(photoId ? { id: photoId } : {}),
        ...(options?.flickrCommentsEndpoint ? { endpoint: options.flickrCommentsEndpoint } : {}),
        label: "Flickr",
      };
    }
  }

  // Native ActivityPub (Fediverse)
  if (options?.fediverseHandle) {
    out.fediverse = {
      handle: options.fediverseHandle,
      url: canonicalUrl,
      label: "Fediverse",
    };
  }

  return Object.keys(out).length > 0 ? JSON.stringify(out) : "";
}

export function inferWebmentionNetwork(
  wm: WebmentionRecord,
  site: SiteSettings,
  post?: PostRecord,
  hasPdsPost?: boolean
): string {
  if (wm.sourceProvider === "bluesky") return hasPdsPost ? "Atmosphere" : "Bluesky";
  if (wm.sourceProvider === "mastodon") return "Mastodon";
  if (wm.sourceProvider === "pixelfed") return "Pixelfed";
  if (wm.sourceProvider === "flickr") return "Flickr";
  if (wm.sourceProvider === "activitypub") return "Fediverse";
  const raw = (wm.sourceUrl || "").trim();
  if (raw.startsWith("at://")) {
    return hasPdsPost ? "Atmosphere" : "Bluesky";
  }
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host === "flickr.com" || host === "www.flickr.com" || host === "m.flickr.com" || host === "flic.kr") {
      return "Flickr";
    }
    if (host === "bsky.app" || host === "www.bsky.app" || host === "main.bsky.dev") {
      return hasPdsPost ? "Atmosphere" : "Bluesky";
    }
    if (post?.syndication.pixelfed?.url) {
      try {
        if (new URL(post.syndication.pixelfed.url).hostname.toLowerCase() === host) {
          return "Pixelfed";
        }
      } catch {
        // ignore
      }
    }
    if (post?.syndication.mastodon?.url) {
      try {
        if (new URL(post.syndication.mastodon.url).hostname.toLowerCase() === host) {
          return "Mastodon";
        }
      } catch {
        // ignore
      }
    }
    if (
      /^\/@[^/]+\/\d+/.test(parsed.pathname) ||
      /^\/(?:ap\/)?users\/[^/]+\/statuses\//.test(parsed.pathname) ||
      /^\/notes\//.test(parsed.pathname) ||
      /^\/objects\//.test(parsed.pathname) ||
      /^\/p\/[^/]+\/\d+/.test(parsed.pathname)
    ) {
      if (parsed.pathname.startsWith("/p/")) return "Pixelfed";
      return site.features.activitypub ? "Fediverse" : "Mastodon";
    }
  } catch {
    // ignore malformed URL
  }
  return "Webmention";
}

export function serializeWebmention(
  wm: WebmentionRecord,
  site: SiteSettings,
  post?: PostRecord,
  hasPdsPost?: boolean
): SerializedWebmention {
  const safePublished = normalizeIsoDate(wm.publishedAt);
  const safeCreated = normalizeIsoDate(wm.createdAt) ?? new Date().toISOString();
  const dateIso = safePublished ?? safeCreated;
  const safeSource = safeHttpUrl(wm.sourceUrl) ?? "";
  return {
    ...wm,
    sourceUrl: safeSource,
    parentSourceUrl: safeHttpUrl(wm.parentSourceUrl),
    authorUrl: safeHttpUrl(wm.authorUrl),
    authorPhoto: safeHttpUrl(wm.authorPhoto),
    publishedAt: safePublished,
    createdAt: safeCreated,
    dateIso,
    dateDisplay: formatPostDate(dateIso, site.timezone, site.lang),
    network: inferWebmentionNetwork(wm, site, post, hasPdsPost),
    depth: 0,
    tone: 0,
    isRootSeparated: false,
  };
}

/**
 * Organises flat webmention/reply rows into chronological parent-child threads
 * using `parentSourceUrl`, setting `depth`, `tone` and `isRootSeparated` so
 * server-rendered HTML displays full conversation threads even without JS or
 * when upstream social networks are unavailable.
 */
export function orderThreadedWebmentions(items: SerializedWebmention[], newestActivityFirst = false): SerializedWebmention[] {
  if (items.length === 0) return [];

  interface Node {
    item: SerializedWebmention;
    normUrl: string;
    normParent: string;
    children: Node[];
  }

  const nodes: Node[] = items.map((item) => ({
    item,
    normUrl: normalizeUrlForCompare(item.sourceUrl),
    normParent: normalizeUrlForCompare(item.parentSourceUrl),
    children: [],
  }));

  const byUrl = new Map<string, Node>();
  for (const node of nodes) {
    if (node.normUrl && !byUrl.has(node.normUrl)) {
      byUrl.set(node.normUrl, node);
    }
  }

  const createsCycle = (child: Node, candidateParent: Node): boolean => {
    let cur: Node | undefined = candidateParent;
    const seen = new Set<Node>([child]);
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = cur.normParent ? byUrl.get(cur.normParent) : undefined;
    }
    return false;
  };

  const roots: Node[] = [];
  for (const node of nodes) {
    const parent = node.normParent ? byUrl.get(node.normParent) : undefined;
    if (parent && parent !== node && !createsCycle(node, parent)) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortChronologically = (list: Node[]) => {
    list.sort((a, b) => a.item.dateIso.localeCompare(b.item.dateIso));
    for (const node of list) {
      if (node.children.length > 0) sortChronologically(node.children);
    }
  };
  sortChronologically(roots);
  if (newestActivityFirst) {
    const latest = (node: Node): string =>
      node.children.reduce((date, child) => {
        const childDate = latest(child);
        return childDate > date ? childDate : date;
      }, node.item.dateIso);
    const activity = new Map(roots.map((root) => [root, latest(root)]));
    roots.sort((a, b) => activity.get(b)!.localeCompare(activity.get(a)!));
  }

  const out: SerializedWebmention[] = [];
  const flatten = (node: Node, rawDepth: number, rootIndex: number) => {
    const depth = Math.min(rawDepth, 5);
    const tone = depth > 0 ? ((depth - 1) % 4) + 1 : 0;
    out.push({
      ...node.item,
      depth,
      tone,
      isRootSeparated: rawDepth === 0 && rootIndex > 0,
    });
    for (const child of node.children) {
      flatten(child, rawDepth + 1, rootIndex);
    }
  };

  roots.forEach((root, idx) => flatten(root, 0, idx));
  return out;
}

export function serializePost(
  post: PostRecord,
  site: SiteSettings,
  mediaVariants?: Map<string, MediaVariantInfo>,
  options?: SerializePostOptions
): SerializedPost {
  const dateIso = post.publishedAt ?? post.updatedAt;
  const plainText = stripHtml(post.html);
  const displayTitle =
    post.title ?? (plainText.length > 72 ? `${plainText.slice(0, 72).trimEnd()}…` : plainText || post.slug);

  const pdsUrl = options?.pdsPost?.url?.trim() || "";
  const pdsUri = options?.pdsPost?.uri?.trim() || "";
  const activeTargets = new Set((site.syndicationConfig?.targets ?? []).map((t) => t.toLowerCase()));
  const hideMastodonInAlsoOn = Boolean(site.features.activitypub) && !activeTargets.has("mastodon");
  const hideBlueskyInAlsoOn = Boolean(site.features.atprotoPds) && !activeTargets.has("bluesky");

  const syndicationLinks: { label: string; url: string }[] = [];
  const syndicationUrls: string[] = [];
  const seenLinkUrls = new Set<string>();
  const seenAllUrls = new Set<string>();

  // Emit the live Atmosphere PDS URL first in both `syndicationUrls` and
  // `syndicationLinks` so any parser reading `u-syndication` links in document
  // order sees the canonical PDS post ahead of any legacy syndicated Bluesky copy.
  if (pdsUrl) {
    const normPds = normalizeUrlForCompare(pdsUrl);
    if (!seenAllUrls.has(normPds)) {
      seenAllUrls.add(normPds);
      syndicationUrls.push(pdsUrl);
    }
    if (!hideBlueskyInAlsoOn && !seenLinkUrls.has(normPds)) {
      seenLinkUrls.add(normPds);
      syndicationLinks.push({ label: "Atmosphere", url: pdsUrl });
    }
  }

  for (const [key, entry] of Object.entries(post.syndication)) {
    if (entry.status !== "published" || !entry.url) continue;
    let label = key.charAt(0).toUpperCase() + key.slice(1);
    let url = entry.url;
    if (key === "bluesky" && pdsUri) {
      const entryUri = extractBlueskyAtUri((entry as { uri?: string }).uri ?? entry.id) ?? extractBlueskyAtUri(entry.url);
      const matchesPds =
        entryUri === pdsUri ||
        (atUriRkey(entryUri) !== "" && atUriRkey(entryUri) === atUriRkey(pdsUri)) ||
        (Boolean(pdsUrl) && normalizeUrlForCompare(entry.url) === normalizeUrlForCompare(pdsUrl));
      if (matchesPds) {
        label = "Atmosphere";
        if (pdsUrl) url = pdsUrl;
      }
    }
    const norm = normalizeUrlForCompare(url);
    if (!seenAllUrls.has(norm)) {
      seenAllUrls.add(norm);
      syndicationUrls.push(url);
    }
    if (key === "mastodon" && hideMastodonInAlsoOn) continue;
    if (key === "bluesky" && hideBlueskyInAlsoOn) continue;
    if (!seenLinkUrls.has(norm)) {
      seenLinkUrls.add(norm);
      syndicationLinks.push({ label, url });
    }
  }

  const allPhotos: SerializedPhoto[] = post.photos.map((photo) => {
    const key = mediaVariants ? extractMediaKeyFromUrl(photo.url) : null;
    const info = key ? mediaVariants?.get(key) : undefined;
    const width = photo.width ?? info?.width ?? undefined;
    const height = photo.height ?? info?.height ?? undefined;
    const srcset = info
      ? buildResponsiveSrcset(photo.url, width ?? null, info.variants) ?? undefined
      : undefined;
    return {
      ...photo,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(srcset ? { srcset, sizes: DEFAULT_RESPONSIVE_SIZES } : {}),
      ...(info && Object.keys(info.variants).length > 0 ? { variants: info.variants } : {}),
    };
  });

  const html = mediaVariants ? enrichHtmlWithResponsiveImages(post.html, mediaVariants) : post.html;
  const excerptHtml =
    post.excerptHtml && mediaVariants
      ? enrichHtmlWithResponsiveImages(post.excerptHtml, mediaVariants)
      : post.excerptHtml;
  const firstHtmlImg = allPhotos.length === 0 ? extractFirstHtmlImage(html) : null;
  const firstImage = allPhotos[0]?.url ?? firstHtmlImg?.src ?? null;
  const firstImageAlt = allPhotos[0]?.alt ?? firstHtmlImg?.alt ?? "";
  // Full `photos` stays intact for photo-grid themes (such as Folio) and custom
  // templates; `attachedPhotos` / `excerptPhotos` exclude media already rendered
  // inline in `html` / `excerptHtml` so themes never render the same image twice.
  const photos = allPhotos;
  const attachedPhotos = allPhotos.filter((photo) => !html.includes(photo.url));
  const excerptPhotos = allPhotos.filter((photo) => !(excerptHtml && excerptHtml.includes(photo.url)));
  const videos = post.videos;
  const attachedVideos = post.videos.filter((video) => !html.includes(video.url));
  const excerptVideos = post.videos.filter((video) => !(excerptHtml && excerptHtml.includes(video.url)));
  const canonicalUrl = `${site.url.replace(/\/+$/, "")}${post.urlPath}`;

  // Build interactive reply channels for server-rendered Replies prompts and live enhancement
  const replyChannels: ReplyChannel[] = [];
  const mastodonUrl =
    post.syndication.mastodon?.status === "published" && post.syndication.mastodon.url
      ? post.syndication.mastodon.url
      : "";
  const pixelfedUrl =
    post.syndication.pixelfed?.status === "published" && post.syndication.pixelfed.url
      ? post.syndication.pixelfed.url
      : "";
  const blueskyEntryUrl =
    post.syndication.bluesky?.status === "published" && post.syndication.bluesky.url
      ? post.syndication.bluesky.url
      : "";
  const flickrEntry = post.syndication.flickr?.status === "published" ? post.syndication.flickr : undefined;
  const flickrId = flickrEntry ? extractFlickrPhotoId(flickrEntry.id || flickrEntry.url) : "";
  const flickrUrl =
    flickrEntry?.url || (flickrId ? `https://www.flickr.com/photo.gne?id=${encodeURIComponent(flickrId)}` : "");

  const fediHandle = options?.fediverseHandle?.trim() || "";
  if (fediHandle) {
    replyChannels.push({ kind: "fediverse", label: "Mastodon", url: canonicalUrl, handle: fediHandle });
    replyChannels.push({ kind: "microblog", label: "Micro.blog", url: canonicalUrl, handle: fediHandle });
  } else if (mastodonUrl) {
    replyChannels.push({ kind: "fediverse", label: "Mastodon", url: mastodonUrl });
    replyChannels.push({ kind: "microblog", label: "Micro.blog", url: mastodonUrl });
  }
  const replyBlueskyUrl = pdsUrl || blueskyEntryUrl;
  if (replyBlueskyUrl) {
    replyChannels.push({ kind: "bluesky", label: "Bluesky", url: replyBlueskyUrl });
  }
  if (pixelfedUrl) {
    replyChannels.push({ kind: "pixelfed", label: "Pixelfed", url: pixelfedUrl });
  }
  if (flickrUrl) {
    replyChannels.push({ kind: "flickr", label: "Flickr", url: flickrUrl });
  }

  return {
    id: post.id,
    kind: post.kind,
    slug: post.slug,
    urlPath: post.urlPath,
    canonicalUrl,
    title: post.title,
    displayTitle,
    markdown: post.markdown,
    html,
    excerptHtml,
    hasMore: post.hasMore,
    dateIso,
    lastmodIso: post.updatedAt,
    dateDisplay: formatPostDate(dateIso, site.timezone, site.lang),
    categories: post.categories,
    categoryLinks: post.categories.map((name) => {
      const slug = categorySlug(name);
      return { name, slug, url: `/categories/${slug}/` };
    }),
    photos,
    attachedPhotos,
    excerptPhotos,
    firstImage,
    firstImageAlt,
    videos,
    attachedVideos,
    excerptVideos,
    poster: post.poster,
    inReplyTo: post.inReplyTo,
    replyTarget: post.replyTarget,
    syndicationLinks,
    syndicationUrls,
    replyChannels,
    syndicationCommentsJson: buildSyndicationCommentsJson(post, canonicalUrl, options),
  };
}

export interface RenderPageMeta {
  title: string;
  description?: string | null;
  canonicalUrl?: string;
  feedAlternates?: { type: string; title: string; href: string }[];
  activityPubHref?: string;
  activityPubActorHref?: string;
  fediverseCreator?: string;
  atprotoPublicationUri?: string;
  blogrollHref?: string;
  markdownUrl?: string;
}

function injectSiteAvatarIcons(html: string, avatar?: string | null): string {
  const trimmed = (avatar ?? "").trim();
  if (!trimmed || !/<\/head>/i.test(html)) return html;
  const escaped = escapeHtml(trimmed);
  let tags = "";
  if (!/<link\b[^>]*\brel\s*=\s*["'](?:shortcut\s+)?icon["']/i.test(html)) {
    tags += `  <link rel="icon" href="${escaped}">\n`;
  }
  if (!/<link\b[^>]*\brel\s*=\s*["']apple-touch-icon["']/i.test(html)) {
    tags += `  <link rel="apple-touch-icon" href="${escaped}">\n`;
  }
  if (!tags) return html;
  return html.replace(/<\/head>/i, (match) => `${tags}${match}`);
}

export async function renderThemedPage(
  theme: ResolvedTheme,
  templateName: string,
  context: {
    site: SiteSettings;
    meta: RenderPageMeta;
    pages: SerializedPost[];
    [key: string]: unknown;
  }
): Promise<string> {
  const cached = getEngine(theme);

  const getTemplate = (name: string): Template[] => {
    const key = name.endsWith(".liquid") ? name : `${name}.liquid`;
    let tpl = cached.parsed.get(key);
    if (!tpl) {
      const source = theme.files[key];
      if (source === undefined) {
        throw new Error(`Theme template missing: ${key}`);
      }
      tpl = cached.liquid.parse(source, key);
      cached.parsed.set(key, tpl);
    }
    return tpl;
  };

  const now = {
    year: new Date().getUTCFullYear(),
    iso: new Date().toISOString(),
  };

  const navigationSetting = context.site.themeSettings.navigation;
  const enableNavigation =
    typeof navigationSetting === "boolean"
      ? navigationSetting
      : theme.manifest.navigation !== false;

  const baseScope = {
    ...context,
    site: {
      ...context.site,
      author: effectiveSiteAuthor(context.site),
    },
    theme: {
      id: theme.id,
      name: theme.name,
      cacheKey: theme.cacheKey,
    },
    themeSettings: context.site.themeSettings,
    themeDisplay: resolveThemeDisplay(context.site.themeSettings),
    themeOverridesCss: buildThemeOverridesStyle(theme.id, context.site.themeSettings),
    enableNavigation,
    now,
  };

  const bodyHtml = await cached.liquid.render(getTemplate(templateName), baseScope);
  let html = (await cached.liquid.render(getTemplate("layout"), {
    ...baseScope,
    content: bodyHtml,
  })) as string;
  if (context.meta.markdownUrl && !/type\s*=\s*["']text\/markdown["']/i.test(html)) {
    const linkTag = `  <link rel="alternate" type="text/markdown" href="${escapeHtml(context.meta.markdownUrl)}">\n`;
    html = html.replace(/<\/head>/i, (match) => `${linkTag}${match}`);
  }
  html = injectSiteAvatarIcons(html, context.site.avatar);
  return html;
}


export async function renderOptionalThemeTemplate(
  theme: ResolvedTheme,
  templateName: string,
  context: Record<string, unknown>
): Promise<string | null> {
  const key = templateName in theme.files
    ? templateName
    : `${templateName}.liquid` in theme.files
      ? `${templateName}.liquid`
      : null;
  if (!key) return null;
  const cached = getEngine(theme);
  let parsed = cached.parsed.get(key);
  if (!parsed) {
    parsed = cached.liquid.parse(theme.files[key]!);
    cached.parsed.set(key, parsed);
  }
  const resolvedContext =
    context.site &&
    typeof context.site === "object" &&
    "title" in context.site &&
    "author" in context.site
      ? {
          ...context,
          site: {
            ...(context.site as SiteSettings),
            author: effectiveSiteAuthor(context.site as SiteSettings),
          },
        }
      : context;
  return (await cached.liquid.render(parsed, resolvedContext)) as string;
}

/**
 * Renders a `.liquid` page placed under `public/` in the active theme.
 * Full HTML documents (starting with `<!doctype` or `<html`) render
 * standalone; HTML fragments are wrapped inside `layout.liquid`.
 */
export async function renderThemePublicLiquidPage(
  theme: ResolvedTheme,
  template: string | { html: string },
  context: {
    site: SiteSettings;
    meta: RenderPageMeta;
    pages: SerializedPost[];
    [key: string]: unknown;
  }
): Promise<string> {
  const cached = getEngine(theme);
  const now = {
    year: new Date().getUTCFullYear(),
    iso: new Date().toISOString(),
  };

  const navigationSetting = context.site.themeSettings.navigation;
  const enableNavigation =
    typeof navigationSetting === "boolean"
      ? navigationSetting
      : theme.manifest.navigation !== false;

  const scope = {
    ...context,
    site: {
      ...context.site,
      author: effectiveSiteAuthor(context.site),
    },
    theme: {
      id: theme.id,
      name: theme.name,
      cacheKey: theme.cacheKey,
    },
    themeSettings: context.site.themeSettings,
    themeDisplay: resolveThemeDisplay(context.site.themeSettings),
    themeOverridesCss: buildThemeOverridesStyle(theme.id, context.site.themeSettings),
    enableNavigation,
    now,
  };

  // Generated HTML contains user content. Only parse trusted theme files as Liquid.
  let rendered: string;
  if (typeof template === "string") {
    const source = theme.files[template];
    if (source === undefined) throw new Error(`Theme public template missing: ${template}`);
    let parsed = cached.parsed.get(template);
    if (!parsed) {
      parsed = cached.liquid.parse(source, template);
      cached.parsed.set(template, parsed);
    }
    rendered = (await cached.liquid.render(parsed, scope)) as string;
  } else {
    rendered = template.html;
  }
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(rendered)) {
    return injectSiteAvatarIcons(rendered, context.site.avatar);
  }

  let layoutTpl = cached.parsed.get("layout.liquid");
  if (!layoutTpl) {
    const layoutSrc = theme.files["layout.liquid"];
    if (layoutSrc === undefined) return rendered;
    layoutTpl = cached.liquid.parse(layoutSrc, "layout.liquid");
    cached.parsed.set("layout.liquid", layoutTpl);
  }
  const wrapped = (await cached.liquid.render(layoutTpl, {
    ...scope,
    content: rendered,
  })) as string;
  return injectSiteAvatarIcons(wrapped, context.site.avatar);
}
