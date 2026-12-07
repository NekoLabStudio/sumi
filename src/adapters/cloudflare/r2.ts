import type { MediaObject, MediaRange, MediaStore } from "../../ports/index.js";

export class R2MediaStore implements MediaStore {
  constructor(private readonly bucket: R2Bucket) {}

  async put(key: string, data: ArrayBuffer | Uint8Array, options: { contentType: string }): Promise<void> {
    const bytes = data instanceof Uint8Array
      ? (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
      : data;
    await this.bucket.put(key, bytes, {
      httpMetadata: { contentType: options.contentType },
    });
  }

  async get(key: string, range?: MediaRange): Promise<MediaObject | null> {
    let r2Range: R2Range | undefined;
    if (range) {
      if (range.suffix !== undefined) {
        r2Range = { suffix: range.suffix };
      } else if (range.start !== undefined) {
        r2Range = range.end !== undefined
          ? { offset: range.start, length: range.end - range.start + 1 }
          : { offset: range.start };
      }
    }

    let object: R2ObjectBody | null;
    try {
      object = await this.bucket.get(key, r2Range ? { range: r2Range } : undefined);
    } catch (err) {
      if (r2Range && err instanceof Error && /10039|range/i.test(err.message)) {
        return null;
      }
      throw err;
    }
    if (!object) return null;

    const contentType = object.httpMetadata?.contentType || "application/octet-stream";
    let resolvedRange: { start: number; end: number } | undefined;
    if (range && object.range) {
      if ("offset" in object.range && object.range.offset !== undefined) {
        const start = object.range.offset;
        const length = object.range.length ?? object.size - start;
        resolvedRange = { start, end: start + length - 1 };
      } else if ("suffix" in object.range && object.range.suffix !== undefined) {
        const length = Math.min(object.range.suffix, object.size);
        resolvedRange = { start: object.size - length, end: object.size - 1 };
      }
    }

    return {
      key,
      body: object.body,
      contentType,
      size: object.size,
      etag: object.httpEtag,
      range: resolvedRange,
    };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }

  async list(prefix?: string): Promise<{ key: string; size: number }[]> {
    const result: { key: string; size: number }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor });
      for (const obj of page.objects) {
        result.push({ key: obj.key, size: obj.size });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return result;
  }
}
