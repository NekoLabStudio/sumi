import { marked, type Token, type Tokens } from "marked";
import { escapeHtml, isExecutableUrl, stripHtmlTagsStrict } from "./safe-html.js";

export interface RenderedMarkdown {
  html: string;
  excerptHtml: string | null;
  hasMore: boolean;
}

const MORE_MARKER = /<!--\s*more\s*-->/i;
const SINGLE_HTML_COMMENT = /^\s*<!--(?:(?!-->)[\s\S])*-->\s*$/;
// The exact element Sumi writes for attached videos (see appendMissingVideosToMarkdown). Markdown
// parses it as one HTML block or, inside a paragraph, as separate open and close tags.
const SUMI_VIDEO_ELEMENT =
  /^\s*<video controls playsinline(?: poster="([^"<>]*)")?(?: aria-label="[^"<>]*")? src="([^"<>]*)">(?:<\/video>)?\s*$/;
const VIDEO_CLOSE_TAG = /^\s*<\/video>\s*$/;

marked.use({
  gfm: true,
  // Match v2 hard line breaks in prose, leaving block and code syntax to the parser.
  breaks: true,
  renderer: {
    // Links and images with executable schemes (javascript:, vbscript:, data:)
    // render as plain text for everyone, including the owner.
    link(token: Tokens.Link) {
      if (isExecutableUrl(token.href, { allowDataImages: false })) {
        return this.parser.parseInline(token.tokens);
      }
      return false;
    },
    image(token: Tokens.Image) {
      if (isExecutableUrl(token.href, { allowDataImages: true })) {
        return escapeHtml(token.text);
      }
      return false;
    },
  },
});

export function renderMarkdown(markdown: string): RenderedMarkdown {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const hasMoreMarker = MORE_MARKER.test(normalized);
  const fullHtml = (marked.parse(normalized.replace(MORE_MARKER, ""), { async: false }) as string).trim();

  if (hasMoreMarker) {
    const [beforeMore] = normalized.split(MORE_MARKER);
    const excerptHtml = (marked.parse((beforeMore ?? "").trim(), { async: false }) as string).trim();
    return {
      html: fullHtml,
      excerptHtml: excerptHtml || null,
      hasMore: true,
    };
  }

  // Extract first paragraph as excerpt when post has multiple paragraphs
  const paragraphs = normalized
    .trim()
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paragraphs.length > 1 && paragraphs[0]) {
    const excerptHtml = (marked.parse(paragraphs[0], { async: false }) as string).trim();
    return {
      html: fullHtml,
      excerptHtml: excerptHtml || null,
      hasMore: true,
    };
  }

  return {
    html: fullHtml,
    excerptHtml: fullHtml || null,
    hasMore: false,
  };
}

export function stripHtml(html: string): string {
  return stripHtmlTagsStrict(html);
}

function hasChildTokens(token: Token): boolean {
  const t = token as { tokens?: Token[]; items?: unknown[]; header?: unknown[]; rows?: unknown[] };
  return Boolean(
    (Array.isArray(t.tokens) && t.tokens.length > 0) ||
      Array.isArray(t.items) ||
      Array.isArray(t.header) ||
      Array.isArray(t.rows)
  );
}

function isPlainWebUrl(raw: string): boolean {
  return !isExecutableUrl(raw) && (/^https?:\/\//i.test(raw) || (raw.startsWith("/") && !raw.startsWith("//")));
}

/** HTML that may stay as-is in untrusted Markdown: comments and Sumi's own video element. */
function isAllowedRawHtml(raw: string): boolean {
  if (SINGLE_HTML_COMMENT.test(raw) || VIDEO_CLOSE_TAG.test(raw)) return true;
  const video = SUMI_VIDEO_ELEMENT.exec(raw);
  return Boolean(video && isPlainWebUrl(video[2]!) && (video[1] === undefined || isPlainWebUrl(video[1])));
}

function rawHtmlBlocks(markdown: string): Set<string> {
  const blocks = new Set<string>();
  marked.walkTokens(marked.lexer(markdown.replace(/\r\n/g, "\n")), (token) => {
    if (token.type === "html") blocks.add(token.raw.trim());
  });
  return blocks;
}

function containsRawHtml(markdown: string, isKept: (raw: string) => boolean): boolean {
  let found = false;
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type === "html" && !isKept(token.raw)) found = true;
  });
  return found;
}

/**
 * Turns every raw HTML tag in Markdown into visible text, leaving Markdown
 * syntax, code, HTML comments (such as `<!-- more -->`) and Sumi's own
 * attached-video element intact. Used for
 * content from anyone other than the site owner: clients holding narrower
 * scopes and imported posts from other services.
 *
 * Walks the Markdown token stream in source order and escapes each raw HTML
 * token in place. If any raw HTML would survive (for example inside nested
 * blockquotes, where token text differs from the source), every `<` in the
 * document is escaped instead, so the result is always free of markup.
 *
 * `existingMarkdown` is the owner's current version of a post being edited:
 * raw HTML that already appears there (such as a video embed) is kept, so an
 * app editing the post can carry the owner's markup along but never add any.
 */
export function escapeRawHtmlInMarkdown(markdown: string, existingMarkdown?: string): string {
  const source = markdown.replace(/\r\n/g, "\n");
  if (!source.includes("<")) return source;
  const ownerHtml = existingMarkdown ? rawHtmlBlocks(existingMarkdown) : new Set<string>();
  const isKept = (raw: string) => isAllowedRawHtml(raw) || ownerHtml.has(raw.trim());

  let out = "";
  let cursor = 0;
  marked.walkTokens(marked.lexer(source), (token) => {
    if (hasChildTokens(token) || !token.raw) return;
    const idx = source.indexOf(token.raw, cursor);
    if (idx === -1) return;
    const end = idx + token.raw.length;
    if (token.type === "html" && !isKept(token.raw)) {
      out += source.slice(cursor, idx) + token.raw.replace(/</g, "&lt;");
    } else {
      out += source.slice(cursor, end);
    }
    cursor = end;
  });
  out += source.slice(cursor);

  return containsRawHtml(out, isKept) ? source.replace(/</g, "&lt;") : out;
}
