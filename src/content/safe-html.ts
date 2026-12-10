/**
 * Shared HTML, JSON-in-script and URL safety helpers.
 * Centralised here so admin templates, public rendering, webmentions,
 * ActivityPub, collections and Micropub all apply identical rules.
 */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function jsonForHtmlScript(value: unknown): string {
  const raw = JSON.stringify(value) ?? "null";
  return raw
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function sanitizeReturnTo(raw: string | null | undefined, fallback = "/admin"): string {
  if (!raw || typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed;
}

export function safeHttpUrl(raw: string | null | undefined, base?: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = base ? new URL(trimmed, base) : new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function safeLinkHref(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith("#")) return trimmed;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.includes("\\")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function stripHtmlTagsStrict(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/<[^>]*$/g, " ")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeIsoDate(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

const NAMED_URL_ENTITIES: Record<string, string> = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  sol: "/",
  lpar: "(",
  rpar: ")",
  period: ".",
  amp: "&",
};

/**
 * Returns true when a link or image URL would execute script or load an
 * active document once placed in an HTML attribute. Decodes character
 * references and drops whitespace and control characters the same way
 * browsers do before reading the scheme, so `&#106;avascript:` and
 * `java\tscript:` are caught.
 */
export function isExecutableUrl(raw: string, options: { allowDataImages?: boolean } = {}): boolean {
  const decoded = raw
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16) % 0x110000))
    .replace(/&#(\d+);?/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10) % 0x110000))
    .replace(/&([a-z]+);/gi, (m, name: string) => NAMED_URL_ENTITIES[name.toLowerCase()] ?? m);
  const compact = decoded.replace(/[\u0000-\u0020\u007f-\u009f]+/g, "").toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(compact)?.[1];
  if (!scheme) return false;
  if (scheme === "javascript" || scheme === "vbscript" || scheme === "file") return true;
  if (scheme === "data") {
    return !(options.allowDataImages && /^data:image\/(?:png|jpe?g|gif|webp|avif);/.test(compact));
  }
  return false;
}

/**
 * Rewrites root-relative `src`, `href`, `poster` and `srcset` URLs (such as
 * `/media/...`) to absolute ones on `siteUrl`, for HTML read away from the
 * site: feed readers and other servers.
 */
export function absolutizeHtmlUrls(html: string, siteUrl: string): string {
  const base = siteUrl.replace(/\/+$/, "");
  if (!base) return html;
  const absolute = (url: string) => (url.startsWith("/") && !url.startsWith("//") ? `${base}${url}` : url);
  return html.replace(
    /(\s(?:src|href|poster|srcset)\s*=\s*)(["'])(.*?)\2/gi,
    (_m, prefix: string, quote: string, value: string) => {
      const isSrcset = /srcset/i.test(prefix);
      const next = isSrcset
        ? value
            .split(",")
            .map((candidate) => candidate.replace(/^(\s*)(\S+)/, (_c, space: string, url: string) => `${space}${absolute(url)}`))
            .join(",")
        : absolute(value);
      return `${prefix}${quote}${next}${quote}`;
    }
  );
}
