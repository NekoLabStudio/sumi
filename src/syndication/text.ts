import { plainBody } from "./prose.js";
import { present, urlsIn, type Presentation } from "./presentation.js";
import type { PostRecord } from "../db/posts.js";

export const htmlToPlainText = plainBody;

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

export function formatSyndicationText(post: PostRecord, canonicalUrl: string, options: { maxLength?: number } = {}): string {
  return present(post, canonicalUrl, "plain", options.maxLength ?? 500).text;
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
export function extractBlueskyFacets(text: string, links: Presentation["links"] = urlsIn(text)): BlueskyFacet[] {
  const encoder = new TextEncoder();
  const sorted = [...links].sort((a, b) => a.start - b.start);
  const facets: BlueskyFacet[] = [];
  const range = (start: number, end: number) => ({
    byteStart: encoder.encode(text.slice(0, start)).length,
    byteEnd: encoder.encode(text.slice(0, end)).length,
  });
  for (const { start, end, uri } of sorted) {
    if (start < end && end <= text.length) facets.push({
      index: range(start, end), features: [{ $type: "app.bsky.richtext.facet#link", uri }],
    });
  }
  for (const match of text.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]{1,64})(?![\p{L}\p{N}_-])/gu)) {
    const tag = match[1]!;
    const end = match.index + match[0].length;
    const start = end - tag.length - 1;
    if (sorted.some(link => start < link.end && end > link.start)) continue;
    facets.push({ index: range(start, end), features: [{ $type: "app.bsky.richtext.facet#tag", tag }] });
  }
  return facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
}
