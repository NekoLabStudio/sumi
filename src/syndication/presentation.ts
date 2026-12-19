import type { PostRecord } from "../db/posts.js";
import { blocksFromHtml, plainSpan, webLink, type Block, type Span } from "./prose.js";

export type Story = Pick<PostRecord, "title" | "html" | "photos" | "videos" | "kind">;
export type Network = "bluesky" | "x" | "mastodon" | "plain";
export interface Presentation {
  text: string;
  links: { start: number; end: number; uri: string }[];
  card?: { url: string; title: string };
  shortened: boolean;
  quoteUrl?: string;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const encoder = new TextEncoder();
const bareUrl = /https?:\/\/[^\s<>]+/giu;

// Keep balanced parentheses in addresses, including Wikipedia article names.
export function urlsIn(text: string) {
  const urls: { start: number; end: number; uri: string }[] = [];
  for (const match of text.matchAll(bareUrl)) {
    let uri = match[0].replace(/[.,;:!?”’"…]+$/u, "");
    const unmatched = (uri.match(/\)/g)?.length ?? 0) - (uri.match(/\(/g)?.length ?? 0);
    if (unmatched > 0) uri = uri.slice(0, uri.length - Math.min(unmatched, /\)+$/.exec(uri)?.[0].length ?? 0));
    if (!webLink(uri)) continue;
    urls.push({ start: match.index, end: match.index + uri.length, uri });
  }
  return urls;
}

function* tokens(spans: Span[]): Generator<Span> {
  for (const span of spans) {
    if (span.url) { yield span; continue; }
    let offset = 0;
    for (const link of urlsIn(span.text)) {
      if (link.start > offset) yield { text: span.text.slice(offset, link.start) };
      yield { text: link.uri, url: link.uri };
      offset = link.end;
    }
    if (offset < span.text.length) yield { text: span.text.slice(offset) };
  }
}

export function isMediaPost(post: Story): boolean {
  if (!post.title?.trim()) return true;
  if (!post.photos?.length && !post.videos?.length) return false;
  // A short caption with a title still belongs with the photo. Keep article
  // illustrations out of a long story's social summary.
  const prose = blocksFromHtml(post.html);
  return prose.length <= 2 && prose.flatMap(b => b.spans).map(s => s.text).join(" ").length <= 400;
}

function cost(segment: string, network: Network): number {
  if (network === "bluesky") return 1;
  if (network !== "x") return Array.from(segment).length;
  if (/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(segment)) return 2;
  let weight = 0;
  for (const char of segment.normalize("NFC")) {
    const n = char.codePointAt(0)!;
    weight += n <= 0x10ff || (n >= 0x2000 && n <= 0x200d) || (n >= 0x2010 && n <= 0x201f) || (n >= 0x2032 && n <= 0x2037) ? 1 : 2;
  }
  return weight;
}

// Stop measuring as soon as the budget is exhausted. A link is atomic.
// Bluesky also has a 3000 byte ceiling independent of its grapheme limit.
function fit(spans: Span[], network: Network, max: number, bytes: number) {
  let text = "";
  const links: Presentation["links"] = [];
  function append(value: string, size: number) {
    const length = network === "bluesky" ? encoder.encode(value).length : 0;
    if (size > max || length > bytes) return false;
    text += value;
    max -= size;
    bytes -= length;
    return true;
  }
  const accepted: Span[] = [];
  for (const span of spans) {
    if (span.url) {
      const value = network === "bluesky" ? span.text : plainSpan(span);
      const start = text.length;
      let size = 0;
      if (network === "x" || network === "mastodon") {
        size = 23;
        for (const { segment } of graphemes.segment(value.replace(span.url, ""))) size += cost(segment, network);
      } else if (network === "bluesky") {
        for (const _ of graphemes.segment(value)) if (++size > max) break;
      } else size = Array.from(value).length;
      if (!append(value, size)) return { text, links, accepted, overflow: true, max, bytes };
      accepted.push(span);
      links.push({ start, end: text.length, uri: span.url });
    } else {
      const part = { text: "" };
      accepted.push(part);
      for (const { segment } of graphemes.segment(span.text)) {
        if (!append(segment, cost(segment, network))) return { text, links, accepted, overflow: true, max, bytes };
        part.text += segment;
      }
    }
  }
  return { text, links, accepted, overflow: false, max, bytes };
}

function join(parts: Span[][]): Span[] {
  return parts.filter(p => p.length).flatMap((part, i) => i ? [{ text: "\n\n" }, ...part] : part);
}

function prose(block: Block): Span[] {
  return block.quote ? [{ text: "“" }, ...block.spans, { text: "”" }] : block.spans;
}

export function present(post: Story, canonical: string, network: Network, maxLength: number, embedQuote = false): Presentation {
  const title = post.title?.trim();
  const article = title && !isMediaPost(post);
  const blocks = article ? [] : blocksFromHtml(post.html, canonical);
  // HTML from other editors may leave a bare URL as a text node.
  for (const block of blocks) block.spans = [...tokens(block.spans)];
  const canonicalLink = { text: canonical, url: canonical };
  const quoteAt = blocks.findIndex(b => b.quote);
  const sourceAt = blocks.findIndex((b, i) => !b.quote && b.spans.length === 1 && b.spans[0]?.url && (quoteAt < 0 || i === quoteAt + 1));
  const source = blocks[sourceAt]?.spans[0];
  const single = blocks.flatMap(b => b.spans).filter(s => s.url);
  const primary = article ? { text: title!, url: canonical } : source ?? (single.length === 1 ? single[0] : undefined);
  const quoteUrl = !title && post.kind === "post" && source && quoteAt < 0 && single.length === 1 ? source.url : undefined;
  const commentary = join(blocks.filter((_, i) => i !== sourceAt && i !== quoteAt).map(prose));
  const selected = quoteAt >= 0 && source ? blocks[quoteAt] : undefined;
  const parts: Span[][] = title ? [[...tokens([{ text: title }])]] : [];
  if (article) parts.push([canonicalLink]);
  else if (selected && source) parts.push(commentary, prose(selected), [{ text: "— " }, source]);
  else if (embedQuote && quoteUrl) parts.push(commentary);
  else parts.push(...blocks.map(prose));

  const full = join(parts);
  let result = fit(full, network, maxLength, 3000);
  const shortened = result.overflow;
  if (shortened) {
    const ellipsis = { text: "…" };
    const suffix = [{ text: "\n\n" }, canonicalLink];
    const reserve = fit([ellipsis, ...suffix], network, maxLength, 3000);
    if (reserve.overflow) {
      // Even the permalink may exceed the limit. Never emit a partial URL.
      const urlOnly = fit([canonicalLink], network, maxLength, 3000);
      result = urlOnly.overflow ? fit([ellipsis], network, maxLength, 3000) : urlOnly;
    } else {
      const header = title ? [parts[0]!] : [];
      const own = join([...header, commentary]);
      const byline = source && !embedQuote ? [{ text: "— " }, source] : [];
      const fixed = join([own, byline]);
      const remaining = fit(fixed, network, reserve.max, reserve.bytes);
      if (selected && !remaining.overflow) {
        const framing = fit([{ text: (own.length ? "\n\n" : "") + "“”\n\n" }], network, remaining.max, remaining.bytes);
        const excerpt = fit(selected.spans, network, framing.max, framing.bytes);
        const last = excerpt.accepted.at(-1);
        if (last && !last.url) last.text = last.text.trimEnd();
        const shortenedQuote = framing.overflow || !excerpt.text.trim() ? [] :
          [{ text: "“" }, ...excerpt.accepted, { text: "…”" }];
        result = fit(join([own, shortenedQuote, byline, [canonicalLink]]), network, maxLength, 3000);
      } else {
        const clipped = fit(article ? parts[0]! : selected ? own : full, network, reserve.max, reserve.bytes);
        result = { ...clipped, text: clipped.text.trimEnd() + "…\n\n" + canonical };
        result.links.push({ start: result.text.length - canonical.length, end: result.text.length, uri: canonical });
      }
    }
  }
  const target = shortened ? { text: title || "…", url: canonical } : primary;
  const card = target?.url && webLink(target.url) && !embedQuote && post.kind !== "reply"
    ? { url: target.url, title: target.text === target.url || target.text === "…" ? new URL(target.url).hostname : target.text }
    : undefined;
  return { text: result.text, links: result.links, shortened, card, quoteUrl };
}
