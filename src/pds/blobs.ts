import { CODEC_RAW, create as createCid, toString as cidToString } from "@atcute/cid";
import type { Database, SumiRuntime } from "../ports/index.js";

export interface AtprotoBlobRef {
  $type: "blob";
  ref: { $link: string };
  mimeType: string;
  size: number;
}

export async function uploadPdsBlob(
  runtime: SumiRuntime,
  data: Uint8Array,
  mimeType: string
): Promise<AtprotoBlobRef> {
  if (!runtime.media) {
    throw new Error("Media storage is not configured on this PDS.");
  }

  const cid = await createCid(CODEC_RAW, data);
  const cidStr = cidToString(cid);
  const mediaKey = `pds-blobs/${cidStr}`;

  await runtime.media.put(mediaKey, data, { contentType: mimeType });
  await runtime.db.execute(
    `INSERT OR REPLACE INTO pds_blobs (cid, media_key, mime_type, size, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [cidStr, mediaKey, mimeType, data.byteLength, new Date().toISOString()]
  );

  return {
    $type: "blob",
    ref: { $link: cidStr },
    mimeType,
    size: data.byteLength,
  };
}

export async function getPdsBlob(
  runtime: SumiRuntime,
  cid: string
): Promise<{ body: ReadableStream<Uint8Array> | Uint8Array; mimeType: string; size: number } | null> {
  if (!runtime.media) return null;
  const row = await runtime.db.first<{ media_key: string; mime_type: string; size: number }>(
    "SELECT media_key, mime_type, size FROM pds_blobs WHERE cid = ?",
    [cid]
  );
  if (!row) return null;
  const obj = await runtime.media.get(row.media_key);
  if (!obj) return null;
  return {
    body: obj.body,
    mimeType: row.mime_type,
    size: row.size,
  };
}

export async function listPdsBlobs(
  db: Database,
  options: { limit?: number; cursor?: string } = {}
): Promise<{ cids: string[]; cursor?: string }> {
  const limit = Math.min(1000, Math.max(1, options.limit ?? 500));
  const rows = options.cursor
    ? await db.query<{ cid: string }>(
        "SELECT cid FROM pds_blobs WHERE cid > ? ORDER BY cid ASC LIMIT ?",
        [options.cursor, limit + 1]
      )
    : await db.query<{ cid: string }>(
        "SELECT cid FROM pds_blobs ORDER BY cid ASC LIMIT ?",
        [limit + 1]
      );
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const cids = slice.map((r) => r.cid);
  return {
    cids,
    ...(hasMore && cids.length > 0 ? { cursor: cids[cids.length - 1] } : {}),
  };
}
