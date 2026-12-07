export interface DatabaseStatementResult {
  changes: number;
  lastInsertRowid?: number;
}

export interface Database {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<DatabaseStatementResult>;
  batch(statements: { sql: string; params?: unknown[] }[]): Promise<void>;
}

export interface MediaRange {
  start?: number;
  end?: number;
  suffix?: number;
}

export interface MediaObject {
  key: string;
  body: ReadableStream<Uint8Array> | Uint8Array;
  contentType: string;
  size: number;
  etag: string;
  range?: { start: number; end: number };
}

export interface MediaStore {
  put(key: string, data: ArrayBuffer | Uint8Array, options: { contentType: string }): Promise<void>;
  get(key: string, range?: MediaRange): Promise<MediaObject | null>;
  delete(key: string): Promise<void>;
  list?(prefix?: string): Promise<{ key: string; size: number }[]>;
}

export interface ImageTransformOptions {
  maxWidth: number;
  maxHeight?: number;
  format?: "image/webp" | "image/jpeg";
  quality?: number;
}

export interface ImageTransformResult {
  data: Uint8Array;
  contentType: string;
  width?: number;
  height?: number;
}

export interface ImageProcessor {
  readonly available: boolean;
  resize(input: Uint8Array, contentType: string, options: ImageTransformOptions): Promise<ImageTransformResult | null>;
}

export interface AlarmScheduler {
  schedule(runAtMs: number): Promise<void>;
  waitUntil?(promise: Promise<unknown>): void;
}

export interface FirehoseSocket {
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
}

export interface FirehoseHub {
  broadcast(frame: Uint8Array): void;
  subscriberCount(): number;
  acceptUpgrade?(request: Request, onConnect?: (socket: FirehoseSocket) => void | Promise<void>): Response | null;
}

export interface RuntimeConfig {
  bootstrapToken?: string;
  recoveryToken?: string;
  siteUrl?: string;
  trustProxy?: boolean;
  /** Optional override for release signature public key (used by automated tests only). */
  releasePublicKeySpkiB64?: string;
  secrets: Record<string, string | undefined>;
}

export interface SumiRuntime {
  runtime: "cloudflare" | "standalone";
  db: Database;
  media: MediaStore | null;
  images: ImageProcessor;
  alarms: AlarmScheduler;
  firehose: FirehoseHub;
  config: RuntimeConfig;
  fetch: typeof fetch;
  resolveHostIps?: (hostname: string) => Promise<string[]>;
}

export function parseHttpRangeHeader(
  header: string | null | undefined,
  totalSize?: number
): { kind: "none" } | { kind: "range"; range: MediaRange } | { kind: "unsatisfiable" } {
  if (!header) return { kind: "none" };
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return { kind: "none" };
  const spec = trimmed.slice(6).split(",")[0]?.trim() ?? "";
  const dash = spec.indexOf("-");
  if (dash === -1) return { kind: "unsatisfiable" };

  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();

  if (!startRaw && !endRaw) return { kind: "unsatisfiable" };

  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isInteger(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    if (totalSize !== undefined && totalSize === 0) return { kind: "unsatisfiable" };
    return { kind: "range", range: { suffix } };
  }

  const start = Number(startRaw);
  if (!Number.isInteger(start) || start < 0) return { kind: "unsatisfiable" };
  if (totalSize !== undefined && start >= totalSize) return { kind: "unsatisfiable" };

  if (!endRaw) {
    return { kind: "range", range: { start } };
  }

  const end = Number(endRaw);
  if (!Number.isInteger(end) || end < start) return { kind: "unsatisfiable" };
  return { kind: "range", range: { start, end: totalSize !== undefined ? Math.min(end, totalSize - 1) : end } };
}

export function resolveByteRange(
  range: MediaRange,
  totalSize: number
): { start: number; end: number } | null {
  if (totalSize <= 0) return null;
  if (range.suffix !== undefined) {
    if (range.suffix <= 0) return null;
    const length = Math.min(range.suffix, totalSize);
    return { start: totalSize - length, end: totalSize - 1 };
  }
  const start = range.start ?? 0;
  if (start < 0 || start >= totalSize) return null;
  const end = range.end !== undefined ? Math.min(range.end, totalSize - 1) : totalSize - 1;
  if (end < start) return null;
  return { start, end };
}
