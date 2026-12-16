export interface ZipEntryInput {
  path: string;
  data: Uint8Array | string;
}

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getUTCFullYear()) - 1980;
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  return {
    time: (hours << 11) | (minutes << 5) | seconds,
    date: (year << 9) | (month << 5) | day,
  };
}

/**
 * Pure TypeScript ZIP builder (Store method, UTF-8 filenames, CRC32).
 * Zero external or native dependencies; runs identically on Workers, Bun and Node.
 */
export function buildZipArchive(entries: ZipEntryInput[], now = new Date()): Uint8Array {
  const encoder = new TextEncoder();
  const dos = dosDateTime(now);

  interface PreparedEntry {
    nameBytes: Uint8Array;
    dataBytes: Uint8Array;
    crc: number;
    offset: number;
  }

  const prepared: PreparedEntry[] = [];
  let localTotal = 0;
  let centralTotal = 0;

  for (const entry of entries) {
    const cleanPath = entry.path.replace(/^\/+/, "");
    const nameBytes = encoder.encode(cleanPath);
    const dataBytes = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    const crc = crc32(dataBytes);
    prepared.push({ nameBytes, dataBytes, crc, offset: localTotal });
    localTotal += 30 + nameBytes.length + dataBytes.length;
    centralTotal += 46 + nameBytes.length;
  }

  const totalSize = localTotal + centralTotal + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  let pos = 0;

  // Local file headers + file payloads
  for (const item of prepared) {
    view.setUint32(pos, 0x04034b50, true); // Local file header signature
    view.setUint16(pos + 4, 20, true); // Version needed to extract
    view.setUint16(pos + 6, 0x0800, true); // UTF-8 flag
    view.setUint16(pos + 8, 0, true); // Compression method: 0 (store)
    view.setUint16(pos + 10, dos.time, true);
    view.setUint16(pos + 12, dos.date, true);
    view.setUint32(pos + 14, item.crc, true);
    view.setUint32(pos + 18, item.dataBytes.length, true);
    view.setUint32(pos + 22, item.dataBytes.length, true);
    view.setUint16(pos + 26, item.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true); // Extra field length
    pos += 30;
    out.set(item.nameBytes, pos);
    pos += item.nameBytes.length;
    out.set(item.dataBytes, pos);
    pos += item.dataBytes.length;
  }

  const centralOffset = pos;

  // Central directory headers
  for (const item of prepared) {
    view.setUint32(pos, 0x02014b50, true); // Central directory signature
    view.setUint16(pos + 4, 20, true); // Version made by
    view.setUint16(pos + 6, 20, true); // Version needed
    view.setUint16(pos + 8, 0x0800, true); // UTF-8 flag
    view.setUint16(pos + 10, 0, true); // Method: store
    view.setUint16(pos + 12, dos.time, true);
    view.setUint16(pos + 14, dos.date, true);
    view.setUint32(pos + 16, item.crc, true);
    view.setUint32(pos + 20, item.dataBytes.length, true);
    view.setUint32(pos + 24, item.dataBytes.length, true);
    view.setUint16(pos + 28, item.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true); // Extra length
    view.setUint16(pos + 32, 0, true); // Comment length
    view.setUint16(pos + 34, 0, true); // Disk number start
    view.setUint16(pos + 36, 0, true); // Internal attributes
    view.setUint32(pos + 38, 0, true); // External attributes
    view.setUint32(pos + 42, item.offset, true); // Local header offset
    pos += 46;
    out.set(item.nameBytes, pos);
    pos += item.nameBytes.length;
  }

  // End of central directory record
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, prepared.length, true);
  view.setUint16(pos + 10, prepared.length, true);
  view.setUint32(pos + 12, centralTotal, true);
  view.setUint32(pos + 16, centralOffset, true);
  view.setUint16(pos + 20, 0, true);

  return out;
}

const MAX_ZIP_ENTRIES = 2000;
const MAX_ZIP_ENTRY_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 100 * 1024 * 1024;

export function readStoredZipArchive(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const entries = new Map<string, Uint8Array>();
  let pos = 0;
  let totalBytes = 0;

  while (pos + 30 <= zipBytes.length && view.getUint32(pos, true) === 0x04034b50) {
    if (entries.size >= MAX_ZIP_ENTRIES) {
      throw new Error(`ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES}).`);
    }
    const method = view.getUint16(pos + 8, true);
    if (method !== 0) {
      throw new Error(`Unsupported ZIP compression method: ${method}`);
    }
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (nameStart + nameLen > zipBytes.length || dataStart + compSize > zipBytes.length) {
      throw new Error("Truncated or malformed ZIP archive.");
    }
    if (compSize > MAX_ZIP_ENTRY_BYTES || totalBytes + compSize > MAX_ZIP_TOTAL_BYTES) {
      throw new Error("ZIP archive exceeds maximum uncompressed size limit.");
    }
    const name = decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
    entries.set(name, zipBytes.slice(dataStart, dataStart + compSize));
    totalBytes += compSize;
    pos = dataStart + compSize;
  }

  return entries;
}

async function inflateRawBytes(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(compressed.slice())
    .then(() => writer.close())
    .catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("ZIP entry exceeds maximum uncompressed size limit.");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
    await writePromise;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out;
}

/**
 * Reads standard ZIP archives supporting both Stored (method 0) and Deflate (method 8)
 * via Central Directory headers (handles data-descriptor ZIPs like Mastodon exports).
 */
export async function readZipArchive(zipBytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const entries = new Map<string, Uint8Array>();

  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backwards
  const minEocd = Math.max(0, zipBytes.length - 65557);
  let eocdPos = -1;
  for (let i = zipBytes.length - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    return readStoredZipArchive(zipBytes);
  }

  const totalEntries = view.getUint16(eocdPos + 10, true);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES}).`);
  }
  const cdOffset = view.getUint32(eocdPos + 16, true);
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries && pos + 46 <= zipBytes.length; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    if (pos + 46 + nameLen > zipBytes.length) break;
    const name = decoder.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || localOffset + 30 > zipBytes.length) continue;
    if (view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > zipBytes.length) continue;

    if (uncompSize > MAX_ZIP_ENTRY_BYTES || totalUncompressed + uncompSize > MAX_ZIP_TOTAL_BYTES) {
      throw new Error("ZIP archive exceeds maximum uncompressed size limit.");
    }

    const rawSlice = zipBytes.subarray(dataStart, dataStart + compSize);
    const remainingBudget = Math.min(MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES - totalUncompressed);
    if (method === 0) {
      if (rawSlice.byteLength > remainingBudget) {
        throw new Error("ZIP archive exceeds maximum uncompressed size limit.");
      }
      entries.set(name, rawSlice.slice());
      totalUncompressed += rawSlice.byteLength;
    } else if (method === 8) {
      const inflated = await inflateRawBytes(rawSlice, remainingBudget);
      entries.set(name, inflated);
      totalUncompressed += inflated.byteLength;
    }
  }

  return entries;
}
