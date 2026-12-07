import type { PostRecord } from "../db/posts.js";

export function htmlToPlainText(html: string): string {
  return html
    .replace(/<\/(p|div|li|blockquote|h[1-6])>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function canonicalPostUrl(siteUrl: string, urlPath: string): string {
  const trimmed = urlPath.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base = siteUrl.replace(/\/+$/, "");
  const path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return `${base}${path}`;
}

/**
 * Formats a Sumi post for syndication, ActivityPub, and Bluesky/ATProto feed posts.
 * For titled long-form articles: just the title and canonical link.
 * For untitled notes/photos/videos: plain body text (trimmed to limit if needed).
 */
export function formatSyndicationText(
  post: PostRecord,
  canonicalUrl: string,
  options: { maxLength?: number; includeUrlForNotes?: boolean } = {}
): string {
  const maxLength = options.maxLength ?? 500;

  if (post.title && post.title.trim()) {
    const title = post.title.trim();
    const combined = `${title}\n\n${canonicalUrl}`;
    if (combined.length <= maxLength) {
      return combined;
    }
    const budget = Math.max(10, maxLength - canonicalUrl.length - 4);
    return `${title.slice(0, budget - 1).trimEnd()}…\n\n${canonicalUrl}`;
  }

  const body = htmlToPlainText(post.html);
  if (!body) {
    return options.includeUrlForNotes ? canonicalUrl : "";
  }

  if (options.includeUrlForNotes) {
    const combined = `${body}\n\n${canonicalUrl}`;
    if (combined.length <= maxLength) return combined;
    const budget = Math.max(10, maxLength - canonicalUrl.length - 4);
    return `${body.slice(0, budget - 1).trimEnd()}…\n\n${canonicalUrl}`;
  }

  if (body.length <= maxLength) {
    return body;
  }
  const budget = Math.max(10, maxLength - canonicalUrl.length - 4);
  return `${body.slice(0, budget - 1).trimEnd()}…\n\n${canonicalUrl}`;
}

export interface BlueskyFacet {
  index: { byteStart: number; byteEnd: number };
  features: Array<
    | { $type: "app.bsky.richtext.facet#link"; uri: string }
    | { $type: "app.bsky.richtext.facet#tag"; tag: string }
  >;
}

/**
 * Extracts UTF-8 byte-indexed link and hashtag facets for ATProto/Bluesky posts.
 */
export function extractBlueskyFacets(text: string): BlueskyFacet[] {
  const encoder = new TextEncoder();
  const facets: BlueskyFacet[] = [];

  const urlRegex = /https?:\/\/[^\s<>()]+/g;
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(text)) !== null) {
    let uri = match[0];
    while (/[.,;:!?)]$/.test(uri)) {
      uri = uri.slice(0, -1);
    }
    const byteStart = encoder.encode(text.slice(0, match.index)).byteLength;
    const byteEnd = byteStart + encoder.encode(uri).byteLength;
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#link", uri }],
    });
  }

  const tagRegex = /(^|\s)#([A-Za-z][A-Za-z0-9_-]{0,63})/g;
  while ((match = tagRegex.exec(text)) !== null) {
    const prefixLen = match[1]!.length;
    const tagStart = match.index + prefixLen;
    const fullTag = `#${match[2]!}`;
    const byteStart = encoder.encode(text.slice(0, tagStart)).byteLength;
    const byteEnd = byteStart + encoder.encode(fullTag).byteLength;
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag: match[2]! }],
    });
  }

  return facets;
}
