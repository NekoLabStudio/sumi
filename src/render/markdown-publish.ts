import type { PostRecord } from "../db/posts.js";
import type { SiteSettings } from "../db/site.js";

const MARKDOWN_CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept",
};

/**
 * Maps a site URL path (such as `/`, `/2026/12/hello/` or `/about/`) to its
 * published Markdown path (`/index.md`, `/2026/12/hello.md`, `/about.md`).
 */
export function markdownPathForUrl(urlPath: string): string {
  const trimmed = urlPath.trim();
  if (!trimmed || trimmed === "/") return "/index.md";
  const leading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const withoutTrailing = leading.replace(/\/+$/, "");
  if (!withoutTrailing) return "/index.md";
  const lower = withoutTrailing.toLowerCase();
  if (lower.endsWith(".md")) return withoutTrailing;
  if (lower.endsWith(".html")) return `${withoutTrailing.slice(0, -5)}.md`;
  if (lower.endsWith(".htm")) return `${withoutTrailing.slice(0, -4)}.md`;
  return `${withoutTrailing}.md`;
}

/**
 * Maps a direct `.md` request path back to the canonical URL path used for
 * database lookups (for example `/2026/12/hello.md` -> `/2026/12/hello/`).
 */
export function canonicalPathFromMarkdownPath(pathname: string): string | null {
  const trimmed = pathname.trim();
  if (!trimmed.toLowerCase().endsWith(".md")) return null;
  const leading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const lower = leading.toLowerCase();
  if (lower === "/index.md") return "/";
  const stem = leading.slice(0, -3).replace(/\/+$/, "");
  if (!stem || stem === "/") return "/";
  return `${stem}/`;
}

/**
 * Returns true when an HTTP `Accept` header explicitly asks for `text/markdown`
 * or `text/x-markdown` with quality factor `q > 0`.
 */
export function acceptsMarkdown(acceptHeader: string | null | undefined): boolean {
  if (!acceptHeader) return false;
  for (const rawEntry of acceptHeader.split(",")) {
    const parts = rawEntry
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) continue;
    const mediaType = parts[0]!.toLowerCase();
    if (mediaType !== "text/markdown" && mediaType !== "text/x-markdown") continue;
    let q = 1;
    for (let i = 1; i < parts.length; i++) {
      const match = /^q\s*=\s*([0-9.]+)$/i.exec(parts[i]!);
      if (match) {
        const parsed = Number(match[1]);
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

function escapeBrackets(text: string): string {
  return text.replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

function formatDateYMD(iso: string | null, timezone: string): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const year = parts.find((p) => p.type === "year")?.value;
    const month = parts.find((p) => p.type === "month")?.value;
    const day = parts.find((p) => p.type === "day")?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    // Fall back to UTC ISO date
  }
  return date.toISOString().slice(0, 10);
}

function renderPostBody(post: PostRecord): string {
  const trimmedBody = (post.markdown || "").trim();
  const blocks: string[] = [];

  const mediaLines: string[] = [];
  for (const photo of post.photos) {
    if (!photo.url || trimmedBody.includes(photo.url)) continue;
    const altText = (photo.alt || "").trim();
    mediaLines.push(`![${escapeBrackets(altText)}](${photo.url})`);
  }
  for (const video of post.videos) {
    if (!video.url || trimmedBody.includes(video.url)) continue;
    const label = (video.alt || "").trim() || "Video";
    mediaLines.push(`[${escapeBrackets(label)}](${video.url})`);
  }

  if (trimmedBody) blocks.push(trimmedBody);
  if (mediaLines.length > 0) blocks.push(mediaLines.join("\n\n"));
  return blocks.join("\n\n");
}

/**
 * Renders `/index.md`: site title, optional description and recent published posts.
 */
export function renderHomeMarkdown(site: SiteSettings, posts: PostRecord[]): string {
  const sections: string[] = [];
  sections.push(`# ${site.title}`);

  const description = (site.description || "").trim();
  if (description) {
    sections.push(description);
  }

  for (const post of posts) {
    const href = markdownPathForUrl(post.urlPath);
    const title = (post.title || "").trim();
    const headingLabel = title
      ? escapeBrackets(title)
      : formatDateYMD(post.publishedAt ?? post.updatedAt, site.timezone);
    let entry = `## [${headingLabel}](<${href}>)`;
    const body = renderPostBody(post);
    if (body) {
      entry += `\n\n${body}`;
    }
    sections.push(entry);
  }

  return `${sections.join("\n\n")}\n`;
}

/**
 * Renders a clean Markdown counterpart for a published post or static page
 * without leaking internal metadata, drafts, private replies or unlisted items.
 */
export function renderPostMarkdown(post: PostRecord): string {
  const parts: string[] = [];
  const title = (post.title || "").trim();
  if (title) {
    parts.push(`# ${title}`);
  }
  const body = renderPostBody(post);
  if (body) {
    parts.push(body);
  }
  if (parts.length === 0) return "";
  return `${parts.join("\n\n")}\n`;
}

export function markdownResponse(
  markdown: string,
  options: { varyAccept?: boolean; method?: string } = {}
): Response {
  const headers: Record<string, string> = {
    "content-type": "text/markdown; charset=utf-8",
    "cache-control": "public, max-age=60, stale-while-revalidate=300",
    ...MARKDOWN_CORS_HEADERS,
  };
  if (options.varyAccept) {
    headers["vary"] = "Accept";
  }
  return new Response(options.method === "HEAD" ? null : markdown, {
    status: 200,
    headers,
  });
}

export function markdownOptionsResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: MARKDOWN_CORS_HEADERS,
  });
}
