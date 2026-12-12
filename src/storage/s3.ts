import type { MediaObject, MediaRange, MediaStore } from "../ports/index.js";

export interface S3ClientConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface S3ListEntry {
  key: string;
  size: number;
  lastModified?: string;
}

function sanitizeS3Key(key: string): string {
  const cleaned = key.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!cleaned || cleaned.includes("..")) {
    throw new Error(`Invalid S3 object key: ${key}`);
  }
  return cleaned;
}

async function hmacSha256(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const keyBytes = typeof key === "string" ? new TextEncoder().encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
  return new Uint8Array(sig);
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  );
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildCanonicalQueryString(url: URL): string {
  const entries: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    entries.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  // SigV4 sorts by code point, not by locale
  entries.sort((a, b) => (a[0] === b[0] ? compareCodePoints(a[1], b[1]) : compareCodePoints(a[0], b[0])));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseListObjectsV2Xml(xml: string): {
  entries: S3ListEntry[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
} {
  const entries: S3ListEntry[] = [];
  const blockRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(xml)) !== null) {
    const block = match[1]!;
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    if (!keyMatch) continue;
    const sizeMatch = /<Size>(\d+)<\/Size>/.exec(block);
    const modMatch = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block);
    entries.push({
      key: decodeXmlEntities(keyMatch[1]!),
      size: sizeMatch ? Number(sizeMatch[1]) : 0,
      lastModified: modMatch ? decodeXmlEntities(modMatch[1]!) : undefined,
    });
  }
  const truncatedMatch = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml);
  const nextTokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
  return {
    entries,
    isTruncated: truncatedMatch?.[1]?.toLowerCase() === "true",
    nextContinuationToken: nextTokenMatch ? decodeXmlEntities(nextTokenMatch[1]!) : null,
  };
}

export class S3Client {
  private readonly cfg: S3ClientConfig;
  private readonly fetcher: typeof fetch;

  constructor(cfg: S3ClientConfig, fetcher: typeof fetch = globalThis.fetch.bind(globalThis)) {
    const cleanEndpoint = cfg.endpoint.trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(cleanEndpoint);
    } catch {
      throw new Error("Invalid S3 endpoint URL.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("S3 endpoint must use http:// or https://.");
    }
    // Endpoints come from the operator or the site owner, and self-hosted storage (MinIO on a NAS) is often private
    this.cfg = {
      ...cfg,
      endpoint: cleanEndpoint,
      bucket: cfg.bucket.trim(),
      region: cfg.region.trim() || "auto",
    };
    this.fetcher = fetcher;
  }

  private buildObjectUrl(key: string): URL {
    const encodedKey = sanitizeS3Key(key)
      .split("/")
      .map((part) => encodeRfc3986(part))
      .join("/");
    return new URL(`${this.cfg.endpoint}/${encodeRfc3986(this.cfg.bucket)}/${encodedKey}`);
  }

  private buildBucketUrl(query?: Record<string, string>): URL {
    const url = new URL(`${this.cfg.endpoint}/${encodeRfc3986(this.cfg.bucket)}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        url.searchParams.set(k, v);
      }
    }
    return url;
  }

  private async signRequest(
    method: string,
    url: URL,
    headers: Record<string, string>,
    payloadHash: string
  ): Promise<Record<string, string>> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const allHeaders: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    for (const [k, v] of Object.entries(headers)) {
      allHeaders[k.toLowerCase()] = v.trim();
    }

    const sortedKeys = Object.keys(allHeaders).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${allHeaders[k]}\n`).join("");
    const signedHeaders = sortedKeys.join(";");
    const canonicalRequest = [
      method,
      url.pathname,
      buildCanonicalQueryString(url),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      await sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = await hmacSha256(`AWS4${this.cfg.secretAccessKey}`, dateStamp);
    const kRegion = await hmacSha256(kDate, this.cfg.region);
    const kService = await hmacSha256(kRegion, "s3");
    const kSigning = await hmacSha256(kService, "aws4_request");
    const signature = toHex(await hmacSha256(kSigning, stringToSign));

    return {
      ...allHeaders,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  async putObject(key: string, data: ArrayBuffer | Uint8Array, contentType = "application/octet-stream"): Promise<void> {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const url = this.buildObjectUrl(key);
    const payloadHash = await sha256Hex(bytes);
    const headers = await this.signRequest("PUT", url, { "content-type": contentType }, payloadHash);
    const res = await this.fetcher(url, {
      method: "PUT",
      headers,
      body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    });
    if (!res.ok) {
      throw new Error(`S3 PUT ${key} failed (${res.status})`);
    }
  }

  async getObjectRaw(key: string, range?: MediaRange): Promise<MediaObject | null> {
    const url = this.buildObjectUrl(key);
    const extra: Record<string, string> = {};
    if (range) {
      if (range.suffix !== undefined) {
        extra.range = `bytes=-${range.suffix}`;
      } else if (range.start !== undefined && range.end !== undefined) {
        extra.range = `bytes=${range.start}-${range.end}`;
      } else if (range.start !== undefined) {
        extra.range = `bytes=${range.start}-`;
      }
    }
    const payloadHash = await sha256Hex("");
    const headers = await this.signRequest("GET", url, extra, payloadHash);
    const res = await this.fetcher(url, { method: "GET", headers });
    if (res.status === 404 || res.status === 416) return null;
    if (!res.ok) {
      throw new Error(`S3 GET ${key} failed (${res.status})`);
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    const contentRange = res.headers.get("content-range");
    let totalSize = Number(res.headers.get("content-length") ?? bytes.byteLength);
    let resolvedRange: { start: number; end: number } | undefined;
    if (contentRange) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
      if (m) {
        resolvedRange = { start: Number(m[1]), end: Number(m[2]) };
        totalSize = Number(m[3]);
      }
    }

    return {
      key,
      body: bytes,
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
      size: totalSize,
      etag: res.headers.get("etag") ?? `"${key}"`,
      range: resolvedRange,
    };
  }

  async getObjectBytes(key: string): Promise<Uint8Array | null> {
    const obj = await this.getObjectRaw(key);
    if (!obj) return null;
    return obj.body instanceof Uint8Array ? obj.body : null;
  }

  async deleteObject(key: string): Promise<void> {
    const url = this.buildObjectUrl(key);
    const payloadHash = await sha256Hex("");
    const headers = await this.signRequest("DELETE", url, {}, payloadHash);
    const res = await this.fetcher(url, { method: "DELETE", headers });
    if (!res.ok && res.status !== 404) {
      throw new Error(`S3 DELETE ${key} failed (${res.status})`);
    }
  }

  async listObjects(prefix = ""): Promise<S3ListEntry[]> {
    const results: S3ListEntry[] = [];
    let continuationToken: string | null = null;
    const cleanedPrefix = prefix.replace(/^\/+/, "");

    // Callers such as backups need every key, so page until the bucket says it's done
    for (;;) {
      const query: Record<string, string> = {
        "list-type": "2",
        "max-keys": "1000",
      };
      if (cleanedPrefix) query.prefix = cleanedPrefix;
      if (continuationToken) query["continuation-token"] = continuationToken;

      const url = this.buildBucketUrl(query);
      const payloadHash = await sha256Hex("");
      const headers = await this.signRequest("GET", url, {}, payloadHash);
      const res = await this.fetcher(url, { method: "GET", headers });
      if (!res.ok) {
        throw new Error(`S3 LIST failed (${res.status})`);
      }
      const xml = await res.text();
      const parsed = parseListObjectsV2Xml(xml);
      results.push(...parsed.entries);
      if (!parsed.isTruncated || !parsed.nextContinuationToken || parsed.nextContinuationToken === continuationToken) {
        break;
      }
      continuationToken = parsed.nextContinuationToken;
    }

    return results;
  }

  async testConnection(prefix = ""): Promise<void> {
    const query: Record<string, string> = {
      "list-type": "2",
      "max-keys": "1",
    };
    const cleanedPrefix = prefix.replace(/^\/+/, "");
    if (cleanedPrefix) query.prefix = cleanedPrefix;
    const url = this.buildBucketUrl(query);
    const payloadHash = await sha256Hex("");
    const headers = await this.signRequest("GET", url, {}, payloadHash);
    const res = await this.fetcher(url, { method: "GET", headers });
    if (!res.ok) {
      throw new Error(`Could not access S3 bucket '${this.cfg.bucket}' (HTTP ${res.status}).`);
    }
  }
}

export class S3MediaStore implements MediaStore {
  private readonly client: S3Client;

  constructor(cfg: S3ClientConfig, fetcher: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.client = new S3Client(cfg, fetcher);
  }

  put(key: string, data: ArrayBuffer | Uint8Array, options: { contentType: string }): Promise<void> {
    return this.client.putObject(key, data, options.contentType);
  }

  get(key: string, range?: MediaRange): Promise<MediaObject | null> {
    return this.client.getObjectRaw(key, range);
  }

  delete(key: string): Promise<void> {
    return this.client.deleteObject(key);
  }

  async list(prefix?: string): Promise<{ key: string; size: number }[]> {
    const entries = await this.client.listObjects(prefix ?? "");
    return entries.map((e) => ({ key: e.key, size: e.size }));
  }
}
