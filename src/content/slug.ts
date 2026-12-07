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

export function buildUrlPath(kind: "post" | "page" | "reply", slug: string, publishedAt: string, urlStyle: UrlStyle): string {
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
  const date = new Date(publishedAt);
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `/${year}/${month}/${cleanSlug}/`;
}

export function categorySlug(name: string): string {
  return slugify(name) || "uncategorised";
}
