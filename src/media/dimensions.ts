export interface ImageDimensions {
  width: number;
  height: number;
}

export const ALLOWED_MEDIA_MIMES = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/ogg",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/mp4",
  "audio/aac",
  "audio/flac",
  "application/pdf",
  "text/plain",
]);

export const INLINE_SAFE_MEDIA_MIMES = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/ogg",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/mp4",
  "audio/aac",
  "audio/flac",
  "application/pdf",
  "text/plain",
]);

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  pdf: "application/pdf",
  txt: "text/plain",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/ogg": "ogv",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "application/pdf": "pdf",
  "text/plain": "txt",
};

const BLOCKED_MEDIA_EXTENSIONS = new Set<string>([
  "svg",
  "svgz",
  "html",
  "htm",
  "xhtml",
  "xml",
  "js",
  "mjs",
  "cjs",
  "css",
  "swf",
]);

export function looksLikeActiveMarkup(bytes: Uint8Array): boolean {
  const sample = new TextDecoder()
    .decode(bytes.subarray(0, 512))
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  return (
    sample.startsWith("<!doctype") ||
    sample.startsWith("<html") ||
    sample.startsWith("<svg") ||
    sample.startsWith("<script") ||
    sample.startsWith("<?xml") ||
    sample.includes("<script") ||
    sample.includes("<svg")
  );
}

export function isAllowedMediaMime(mime: string): boolean {
  return ALLOWED_MEDIA_MIMES.has(normalizeMimeType(mime));
}

export function isInlineSafeMediaMime(mime: string): boolean {
  return INLINE_SAFE_MEDIA_MIMES.has(normalizeMimeType(mime));
}

export function isBlockedMediaFilename(filename: string): boolean {
  const cleanName = (filename || "").split(/[?#]/, 1)[0] ?? "";
  const dot = cleanName.lastIndexOf(".");
  if (dot === -1) return false;
  return BLOCKED_MEDIA_EXTENSIONS.has(cleanName.slice(dot + 1).toLowerCase());
}

export function normalizeMimeType(mime?: string | null): string {
  if (!mime) return "";
  return mime.split(";", 1)[0]!.trim().toLowerCase();
}

export function extensionForMime(mime: string): string {
  return EXT_BY_MIME[normalizeMimeType(mime)] ?? "bin";
}

export function sniffMimeType(b: Uint8Array): string | null {
  if (b.length >= 8 &&
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return "image/png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return "image/jpeg";
  }
  if (b.length >= 6 &&
    b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 &&
    (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) {
    return "image/gif";
  }
  if (b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    return "image/webp";
  }
  if (b.length >= 12 &&
    b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "qt  ") return "video/quicktime";
    if (brand === "M4A ") return "audio/mp4";
    return "video/mp4";
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return "video/webm";
  }
  if (b.length >= 4 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) {
    return "audio/ogg";
  }
  if (b.length >= 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
    return "audio/mpeg";
  }
  if (b.length >= 2 && b[0] === 0xff && (b[1] === 0xfb || b[1] === 0xf3 || b[1] === 0xf2)) {
    return "audio/mpeg";
  }
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) {
    return "application/pdf";
  }
  if (b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45) {
    return "audio/wav";
  }
  if (b.length >= 4 && b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) {
    return "audio/flac";
  }
  return null;
}

export function inferMimeType(filename: string, explicitType?: string | null): string {
  const normalizedExplicit = normalizeMimeType(explicitType);
  if (normalizedExplicit && isAllowedMediaMime(normalizedExplicit)) {
    return normalizedExplicit;
  }
  const cleanName = filename.split(/[?#]/, 1)[0] ?? filename;
  const dot = cleanName.lastIndexOf(".");
  if (dot !== -1) {
    const ext = cleanName.slice(dot + 1).toLowerCase();
    if (ext in MIME_BY_EXT) return MIME_BY_EXT[ext]!;
  }
  return "application/octet-stream";
}

export function isImageMime(mime: string): boolean {
  return normalizeMimeType(mime).startsWith("image/");
}

export function isVideoMime(mime: string): boolean {
  return normalizeMimeType(mime).startsWith("video/");
}

export function isAudioMime(mime: string): boolean {
  return normalizeMimeType(mime).startsWith("audio/");
}

export function isResizableImageMime(mime: string): boolean {
  const lower = normalizeMimeType(mime);
  return lower === "image/jpeg" || lower === "image/png" || lower === "image/webp" || lower === "image/avif";
}

export function extractImageDimensions(bytes: Uint8Array, mimeType: string): ImageDimensions | null {
  const lower = normalizeMimeType(mimeType);
  if (lower === "image/png") return pngDimensions(bytes);
  if (lower === "image/jpeg") return jpegDimensions(bytes);
  if (lower === "image/webp") return webpDimensions(bytes);
  if (lower === "image/gif") return gifDimensions(bytes);
  return pngDimensions(bytes) ?? jpegDimensions(bytes) ?? webpDimensions(bytes) ?? gifDimensions(bytes);
}

function pngDimensions(b: Uint8Array): ImageDimensions | null {
  if (b.length < 24) return null;
  if (
    b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47 ||
    b[4] !== 0x0d || b[5] !== 0x0a || b[6] !== 0x1a || b[7] !== 0x0a ||
    b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52
  ) {
    return null;
  }
  const width = ((b[16]! << 24) | (b[17]! << 16) | (b[18]! << 8) | b[19]!) >>> 0;
  const height = ((b[20]! << 24) | (b[21]! << 16) | (b[22]! << 8) | b[23]!) >>> 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

function gifDimensions(b: Uint8Array): ImageDimensions | null {
  if (b.length < 10) return null;
  if (b[0] !== 0x47 || b[1] !== 0x49 || b[2] !== 0x46 || b[3] !== 0x38) return null;
  const width = b[6]! | (b[7]! << 8);
  const height = b[8]! | (b[9]! << 8);
  return width > 0 && height > 0 ? { width, height } : null;
}

const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegDimensions(b: Uint8Array): ImageDimensions | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < b.length) {
    while (i < b.length && b[i] !== 0xff) i += 1;
    while (i < b.length && b[i] === 0xff) i += 1;
    if (i >= b.length) return null;
    const marker = b[i]!;
    i += 1;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 1 >= b.length) return null;
    const length = (b[i]! << 8) | b[i + 1]!;
    if (length < 2 || i + length > b.length) return null;
    if (SOF_MARKERS.has(marker) && i + 7 < b.length) {
      const height = (b[i + 3]! << 8) | b[i + 4]!;
      const width = (b[i + 5]! << 8) | b[i + 6]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += length;
  }
  return null;
}

function webpDimensions(b: Uint8Array): ImageDimensions | null {
  if (
    b.length < 25 ||
    b[0] !== 0x52 || b[1] !== 0x49 || b[2] !== 0x46 || b[3] !== 0x46 ||
    b[8] !== 0x57 || b[9] !== 0x45 || b[10] !== 0x42 || b[11] !== 0x50
  ) {
    return null;
  }
  const c0 = b[12], c1 = b[13], c2 = b[14], c3 = b[15];
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
    if (b.length < 30 || (b[20]! & 0x01) !== 0 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) {
      return null;
    }
    const width = (b[26]! | (b[27]! << 8)) & 0x3fff;
    const height = (b[28]! | (b[29]! << 8)) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
    if (b.length < 25 || b[20] !== 0x2f) return null;
    const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
    };
  }
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
    if (b.length < 30) return null;
    const width = (b[24]! | (b[25]! << 8) | (b[26]! << 16)) + 1;
    const height = (b[27]! | (b[28]! << 8) | (b[29]! << 16)) + 1;
    return { width, height };
  }
  return null;
}
