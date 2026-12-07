import { marked } from "marked";
import { stripHtmlTagsStrict } from "./safe-html.js";

export interface RenderedMarkdown {
  html: string;
  excerptHtml: string | null;
  hasMore: boolean;
}

const MORE_MARKER = /<!--\s*more\s*-->/i;

marked.use({
  gfm: true,
  breaks: false,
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
