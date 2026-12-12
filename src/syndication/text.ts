import { decodeHTML } from "entities";
import type { PostRecord } from "../db/posts.js";

/**
 * Plain text for networks that don't take HTML. Links keep their address, as
 * "text (url)" unless the text already is the address, a #hashtag or an @mention.
 */
export function htmlToPlainText(html: string): string {
  return decodeHTML(
    html
      .replace(/<a\b[^>]*\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi, (_m, _q: string, rawHref: string, inner: string) => {
        const href = decodeHTML(rawHref).trim();
        const text = inner.replace(/<[^>]+>/g, "").trim();
        // Hashtags and @mentions are links in Mastodon's HTML but read as themselves
        if (!/^https?:\/\//i.test(href) || /^[#@]/.test(decodeHTML(text))) return inner;
        const bare = (value: string) => decodeHTML(value).replace(/^https?:\/\//i, "").replace(/\/$/, "");
        return !text || bare(text) === bare(href) ? href : `${inner} (${href})`;
      })
      .replace(/<\/(p|div|li|blockquote|h[1-6])>/gi, "\n\n")
      .replace(/<br\s*\/?>\r?\n?/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t\u00a0]+\n/g, "\n")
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
 * Length as networks count it. Mastodon counts code points and Bluesky counts
 * graphemes; code points are never fewer than graphemes, so one measure is
 * safe for both.
 */
export function syndicationTextLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cuts text to at most `max` code points without splitting an emoji or accented letter, adding an ellipsis. */
export function truncateSyndicationText(text: string, max: number): string {
  if (syndicationTextLength(text) <= max) return text;
  let out = "";
  let used = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const size = syndicationTextLength(segment);
    if (used + size > max - 1) break;
    out += segment;
    used += size;
  }
  return `${out.trimEnd()}…`;
}

/**
 * Formats a Sumi post for syndication, ActivityPub, and Bluesky/ATProto feed posts.
 * For titled long-form articles: just the title and canonical link.
 * For untitled notes/photos/videos: plain body text, trimmed with a link back when it doesn't fit.
 */
export function formatSyndicationText(
  post: PostRecord,
  canonicalUrl: string,
  options: { maxLength?: number } = {}
): string {
  const maxLength = options.maxLength ?? 500;
  const withLink = (text: string): string => {
    const combined = `${text}\n\n${canonicalUrl}`;
    if (syndicationTextLength(combined) <= maxLength) return combined;
    const budget = Math.max(10, maxLength - syndicationTextLength(canonicalUrl) - 2);
    return `${truncateSyndicationText(text, budget)}\n\n${canonicalUrl}`;
  };

  const title = post.title?.trim();
  if (title) return withLink(title);

  const body = htmlToPlainText(post.html);
  if (!body) return "";
  return syndicationTextLength(body) <= maxLength ? body : withLink(body);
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
