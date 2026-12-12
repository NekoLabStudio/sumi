export type UrlStyle = "dated" | "slug";

export function slugify(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function generatePostSlug(title: string | null | undefined, markdown: string, publishedAt: string): string {
  const cleanedMarkdown = markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/<(?:img|video)\b[^>]*>(?:[\s\S]*?<\/video>)?/gi, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#*_`>\[\]()!-]/g, " ")
    .trim();
  const candidate = title?.trim() || cleanedMarkdown.split(/\s+/).slice(0, 6).join(" ");
  const slug = slugify(candidate);
  if (slug) return slug;
  const stamp = publishedAt.replace(/[^0-9]/g, "").slice(0, 14);
  return `note-${stamp || Date.now().toString(36)}`;
}

export function formatDateYMD(iso: string | null, timezone: string): string {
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

export function buildUrlPath(kind: "post" | "page" | "reply", slug: string, publishedAt: string, urlStyle: UrlStyle, timezone = "UTC"): string {
  const cleanSlug = slugify(slug) || "untitled";
  if (kind === "page") {
    return `/${cleanSlug}/`;
  }
  if (kind === "reply") {
    return `/replies/${cleanSlug}/`;
  }
  if (urlStyle === "slug") {
    return `/${cleanSlug}/`;
  }
  // v2 used the site's calendar day, even when UTC had a different date.
  const day = formatDateYMD(publishedAt, timezone);
  return `/${day.replaceAll("-", "/")}/${cleanSlug}/`;
}

export function categorySlug(name: string): string {
  return slugify(name) || "uncategorised";
}
