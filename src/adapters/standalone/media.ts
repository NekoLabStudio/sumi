import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  resolveByteRange,
  type MediaObject,
  type MediaRange,
  type MediaStore,
} from "../../ports/index.js";

interface DiskMediaMeta {
  contentType: string;
  etag: string;
}

function sanitizeKey(key: string): string {
  const cleaned = key.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!cleaned || cleaned.includes("..")) {
    throw new Error(`Invalid media key: ${key}`);
  }
  return cleaned;
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export class DiskMediaStore implements MediaStore {
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = resolve(rootDir);
  }

  private resolvePath(key: string): { filePath: string; metaPath: string } {
    const safe = sanitizeKey(key);
    const filePath = resolve(this.root, safe);
    if (!filePath.startsWith(this.root + sep) && filePath !== this.root) {
      throw new Error(`Media key escapes root: ${key}`);
    }
    return {
      filePath,
      metaPath: `${filePath}.sumi-meta.json`,
    };
  }

  async put(key: string, data: ArrayBuffer | Uint8Array, options: { contentType: string }): Promise<void> {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const { filePath, metaPath } = this.resolvePath(key);
    await mkdir(dirname(filePath), { recursive: true });
    const meta: DiskMediaMeta = {
      contentType: options.contentType,
      etag: `"${sha256Hex(bytes).slice(0, 32)}"`,
    };
    await writeFile(filePath, bytes);
    await writeFile(metaPath, JSON.stringify(meta), "utf8");
  }

  async get(key: string, range?: MediaRange): Promise<MediaObject | null> {
    const { filePath, metaPath } = this.resolvePath(key);
    let info;
    try {
      info = await stat(filePath);
    } catch {
      return null;
    }
    if (!info.isFile()) {
      return null;
    }

    let meta: DiskMediaMeta = {
      contentType: "application/octet-stream",
      etag: `"${info.size}-${Math.trunc(info.mtimeMs)}"`,
    };
    try {
      meta = JSON.parse(await readFile(metaPath, "utf8")) as DiskMediaMeta;
    } catch {
      // fall back to stat metadata
    }

    const totalSize = info.size;
    if (range) {
      const resolved = resolveByteRange(range, totalSize);
      if (!resolved) {
        return null;
      }
      const length = resolved.end - resolved.start + 1;
      const buf = new Uint8Array(length);
      const fh = await open(filePath, "r");
      try {
        await fh.read(buf, 0, length, resolved.start);
      } finally {
        await fh.close();
      }
      return {
        key,
        body: buf,
        contentType: meta.contentType,
        size: totalSize,
        etag: meta.etag,
        range: resolved,
      };
    }

    const raw = await readFile(filePath);
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return {
      key,
      body: bytes,
      contentType: meta.contentType,
      size: totalSize,
      etag: meta.etag,
    };
  }

  async delete(key: string): Promise<void> {
    const { filePath, metaPath } = this.resolvePath(key);
    await rm(filePath, { force: true });
    await rm(metaPath, { force: true });
  }

  async list(prefix?: string): Promise<{ key: string; size: number }[]> {
    const results: { key: string; size: number }[] = [];
    const normalizedPrefix = prefix ? prefix.replace(/^\/+/, "") : "";

    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && !entry.name.endsWith(".sumi-meta.json")) {
          const rel = relative(this.root, full).split(sep).join("/");
          if (!normalizedPrefix || rel.startsWith(normalizedPrefix)) {
            const st = await stat(full);
            results.push({ key: rel, size: st.size });
          }
        }
      }
    };

    await walk(this.root);
    results.sort((a, b) => a.key.localeCompare(b.key));
    return results;
  }
}

export { S3MediaStore, type S3ClientConfig as S3MediaStoreConfig } from "../../storage/s3.js";
