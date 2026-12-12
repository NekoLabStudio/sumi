export const THEME_BINARY_PREFIX = "base64:";
export const MAX_THEME_FILE_BYTES = 1024 * 1024;
export const MAX_THEME_FILES = 200;

export const TEXT_THEME_EXTENSIONS = new Set([
  ".liquid",
  ".css",
  ".js",
  ".json",
  ".svg",
  ".html",
  ".txt",
  ".xml",
  ".webmanifest",
]);

export const BINARY_THEME_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".woff2",
  ".woff",
  ".ttf",
  ".otf",
  ".avif",
]);

const RESERVED_PUBLIC_PREFIXES = new Set([
  "admin",
  "api",
  "auth",
  "_sumi",
  "media",
  "micropub",
  "mcp",
  "xrpc",
  "users",
  "inbox",
  "nodeinfo",
]);

function fileExtension(relPath: string): string {
  const filename = relPath.split("/").pop()?.toLowerCase() ?? "";
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? "" : filename.slice(dot);
}

export function isBinaryThemeFile(relPath: string): boolean {
  return BINARY_THEME_EXTENSIONS.has(fileExtension(relPath));
}

export function isAllowedThemeFile(relPath: string): boolean {
  const clean = relPath.replace(/^\/+/, "");
  if (!clean) return false;
  const segments = clean.split("/");
  if (
    segments.some(
      (s) =>
        !s ||
        s === "." ||
        s === ".." ||
        s === "node_modules" ||
        s === "dist" ||
        (s.startsWith(".") && s !== ".well-known")
    )
  ) {
    return false;
  }

  const filename = segments[segments.length - 1]!.toLowerCase();
  if (filename === "package-lock.json" || filename === "tsconfig.json") return false;

  // Allow extensionless Apple/Android well-known manifests inside public/.well-known/
  if (
    segments.length >= 3 &&
    segments[0] === "public" &&
    segments[segments.length - 2] === ".well-known" &&
    filename === "apple-app-site-association"
  ) {
    return true;
  }

  const ext = fileExtension(clean);
  if (!ext) return false;
  return TEXT_THEME_EXTENSIONS.has(ext) || BINARY_THEME_EXTENSIONS.has(ext);
}

export function encodeThemeBinary(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return `${THEME_BINARY_PREFIX}${btoa(binary)}`;
}

export function encodeThemeBinaryFromBase64(rawBase64: string): string {
  return `${THEME_BINARY_PREFIX}${rawBase64.replace(/\s+/g, "")}`;
}

export function isEncodedThemeBinary(stored: string): boolean {
  return stored.startsWith(THEME_BINARY_PREFIX);
}

export function decodeThemeFileBody(stored: string): Uint8Array | string {
  if (!stored.startsWith(THEME_BINARY_PREFIX)) {
    return stored;
  }
  const b64 = stored.slice(THEME_BINARY_PREFIX.length).replace(/\s+/g, "");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function themeFileContentType(relPath: string): string {
  const filename = relPath.split("/").pop()?.toLowerCase() ?? "";
  if (filename === "apple-app-site-association") {
    return "application/json; charset=utf-8";
  }
  switch (fileExtension(relPath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "application/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".webmanifest":
      return "application/manifest+json; charset=utf-8";
    case ".xml":
      return "application/xml; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".avif":
      return "image/avif";
    case ".ico":
      return "image/x-icon";
    case ".woff2":
      return "font/woff2";
    case ".woff":
      return "font/woff";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    default:
      return "application/octet-stream";
  }
}

export type ThemePublicMatch =
  | { kind: "static"; fileKey: string }
  | { kind: "liquid"; fileKey: string };

/**
 * Resolves a site-root URL pathname (such as `/inkstead/indieauth/`,
 * `/inkstead/buffer/callback/`, `/favicon.ico` or `/assets/logo.png`) against
 * files under `public/` in the active theme.
 */
export function resolveThemePublicMatch(
  files: Record<string, unknown>,
  rawPathname: string
): ThemePublicMatch | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) return null;

  const withoutLeading = decoded.replace(/^\/+/, "");
  if (!withoutLeading) return null;

  const hasTrailingSlash = withoutLeading.endsWith("/");
  const trimmed = withoutLeading.replace(/\/+$/, "");
  if (!trimmed) return null;

  const segments = trimmed.split("/");
  if (
    segments.some(
      (s) =>
        !s ||
        s === "." ||
        s === ".." ||
        (s.startsWith(".") && s !== ".well-known")
    )
  ) {
    return null;
  }

  const first = segments[0]!.toLowerCase();
  if (RESERVED_PUBLIC_PREFIXES.has(first)) {
    return null;
  }

  if (!hasTrailingSlash) {
    const exactKey = `public/${trimmed}`;
    if (exactKey in files && !exactKey.toLowerCase().endsWith(".liquid")) {
      return { kind: "static", fileKey: exactKey };
    }
  }

  const indexHtmlKey = `public/${trimmed}/index.html`;
  if (indexHtmlKey in files) {
    return { kind: "static", fileKey: indexHtmlKey };
  }

  const indexLiquidKey = `public/${trimmed}/index.liquid`;
  if (indexLiquidKey in files) {
    return { kind: "liquid", fileKey: indexLiquidKey };
  }

  const directLiquidKey = `public/${trimmed}.liquid`;
  if (directLiquidKey in files) {
    return { kind: "liquid", fileKey: directLiquidKey };
  }

  return null;
}
