import {
  decode as cborDecode,
  encode as cborEncode,
  fromBytes,
  isBytes,
  isCidLink,
  toBytes,
  toCidLink,
} from "@atcute/cbor";
import { CODEC_DCBOR, create as createCid, fromString as cidFromString, toString as cidToString } from "@atcute/cid";
import { fromUint8Array as readCarBytes, writeCarStream } from "@atcute/car";
import {
  MemoryBlockStore,
  NodeStore,
  NodeWrangler,
  OverlayBlockStore,
  type BlockStore,
} from "@atcute/mst";
import { now as tidNow } from "@atcute/tid";
import type { Database, SumiRuntime } from "../ports/index.js";
import { getSiteSettings, type SiteSettings } from "../db/site.js";
import { enqueueJob } from "../db/jobs.js";
import { registerJobHandler } from "../jobs/runner.js";
import { safePublicFetch } from "../core/safe-fetch.js";
import { ensurePdsAccount, importP256SigningKey, isEmbeddedPdsActive, type PdsAccount } from "./keys.js";

const ATPROTO_COLLECTION_RE = /^[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
const ATPROTO_RKEY_RE = /^[A-Za-z0-9._:~-]{1,512}$/;
const MAX_IMPORT_BLOCKS = 50_000;
// Real repository trees are a few dozen levels deep at most; this bounds recursion on hostile input
const MAX_MST_DEPTH = 256;

function isValidCollection(collection: string): boolean {
  return ATPROTO_COLLECTION_RE.test(collection);
}

function isValidRkey(rkey: string): boolean {
  return ATPROTO_RKEY_RE.test(rkey) && rkey !== "." && rkey !== "..";
}

/**
 * Every write to the repository builds on the current head, then awaits signing
 * (which yields), so concurrent writers would build on the same head. Writes are
 * queued per database, and each one reloads the head before it starts.
 */
const repoLocks = new WeakMap<Database, Promise<unknown>>();

async function withRepoLock<T>(db: Database, account: PdsAccount, fn: () => Promise<T>): Promise<T> {
  const previous = repoLocks.get(db) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(async () => {
      const head = await db.first<{ rev: string | null; commit_cid: string | null; head_seq: number; signing_key_jwk: string }>(
        "SELECT rev, commit_cid, head_seq, signing_key_jwk FROM pds_account WHERE id = 1"
      );
      if (head) {
        account.rev = head.rev;
        account.commitCid = head.commit_cid;
        account.headSeq = head.head_seq;
        account.signingKeyJwk = JSON.parse(head.signing_key_jwk) as JsonWebKey;
      }
      return fn();
    });
  repoLocks.set(db, run);
  try {
    return await run;
  } finally {
    if (repoLocks.get(db) === run) repoLocks.delete(db);
  }
}

export const PDS_NOTIFY_RELAY_JOB = "pds:notify_relay";
export const PDS_ANNOUNCE_ACCOUNT_JOB = "pds:announce_account";

export class SqliteBlockStore implements BlockStore {
  constructor(private readonly db: Database) {}

  async get(cid: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const row = await this.db.first<{ bytes: Uint8Array }>(
      "SELECT bytes FROM pds_blocks WHERE cid = ?",
      [cid]
    );
    if (!row?.bytes) return null;
    const copy = new Uint8Array(new ArrayBuffer(row.bytes.byteLength));
    copy.set(row.bytes);
    return copy;
  }

  async getMany(cids: string[]): Promise<{ found: Map<string, Uint8Array<ArrayBuffer>>; missing: string[] }> {
    const found = new Map<string, Uint8Array<ArrayBuffer>>();
    const missing: string[] = [];
    for (const cid of cids) {
      const data = await this.get(cid);
      if (data) found.set(cid, data);
      else missing.push(cid);
    }
    return { found, missing };
  }

  async has(cid: string): Promise<boolean> {
    const row = await this.db.first<{ cid: string }>(
      "SELECT cid FROM pds_blocks WHERE cid = ?",
      [cid]
    );
    return row !== null;
  }

  async put(cid: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    await this.db.execute(
      `INSERT OR IGNORE INTO pds_blocks (cid, bytes, created_at) VALUES (?, ?, ?)`,
      [cid, bytes, new Date().toISOString()]
    );
  }

  async putMany(blocks: Map<string, Uint8Array<ArrayBuffer>>): Promise<void> {
    const now = new Date().toISOString();
    const stmts: { sql: string; params: unknown[] }[] = [];
    for (const [cid, bytes] of blocks) {
      stmts.push({
        sql: "INSERT OR IGNORE INTO pds_blocks (cid, bytes, created_at) VALUES (?, ?, ?)",
        params: [cid, bytes, now],
      });
    }
    await this.db.batch(stmts);
  }

  async delete(cid: string): Promise<void> {
    await this.db.execute("DELETE FROM pds_blocks WHERE cid = ?", [cid]);
  }

  async deleteMany(cids: string[]): Promise<void> {
    await this.db.batch(
      cids.map((cid) => ({ sql: "DELETE FROM pds_blocks WHERE cid = ?", params: [cid] }))
    );
  }
}

/**
 * Converts JSON-style ATProto records (with `{ $link: "bafy..." }` or `{ $bytes: "..." }`)
 * into DAG-CBOR-encodable values with `@atcute/cbor` wrappers.
 */
export function jsonToCborValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(jsonToCborValue);
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && typeof obj.$link === "string") {
    return toCidLink(cidFromString(obj.$link));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = jsonToCborValue(v);
    }
  }
  return out;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function cborToJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (isCidLink(value)) {
    return { $link: value.$link };
  }
  if (isBytes(value)) {
    return { $bytes: uint8ToBase64(fromBytes(value)) };
  }
  if (Array.isArray(value)) return value.map(cborToJsonValue);
  if (value instanceof Uint8Array) {
    return { $bytes: uint8ToBase64(value) };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = cborToJsonValue(v);
  }
  return out;
}

async function concatChunks(gen: AsyncIterable<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of gen) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export type RepoWriteOp =
  | {
      action: "create" | "update";
      collection: string;
      rkey?: string;
      record: Record<string, unknown>;
      postId?: string | null;
    }
  | {
      action: "delete";
      collection: string;
      rkey: string;
    };

export interface CommitResult {
  commitCid: string;
  rev: string;
  seq: number;
  results: Array<{
    action: "create" | "update" | "delete";
    uri: string;
    cid?: string;
    collection: string;
    rkey: string;
  }>;
}

interface StoredCommitBlock {
  did: string;
  version: number;
  data: { $link: string };
  rev: string;
  prev: { $link: string } | null;
  sig?: unknown;
}

export function applyRepoWrites(
  runtime: SumiRuntime,
  account: PdsAccount,
  writes: RepoWriteOp[],
  site?: SiteSettings
): Promise<CommitResult> {
  return withRepoLock(runtime.db, account, () => applyRepoWritesUnlocked(runtime, account, writes, site));
}

async function applyRepoWritesUnlocked(
  runtime: SumiRuntime,
  account: PdsAccount,
  writes: RepoWriteOp[],
  site?: SiteSettings
): Promise<CommitResult> {
  const baseStore = new SqliteBlockStore(runtime.db);
  const newBlocks = new MemoryBlockStore();
  const overlay = new OverlayBlockStore(newBlocks, baseStore);
  const nodeStore = new NodeStore(overlay);
  const wrangler = new NodeWrangler(nodeStore);

  // Load current MST root CID from existing commit block if any
  let mstRootCid: string | null = null;
  if (account.commitCid) {
    const commitBytes = await baseStore.get(account.commitCid);
    if (commitBytes) {
      const decoded = cborDecode(commitBytes) as StoredCommitBlock;
      if (decoded?.data && isCidLink(decoded.data)) {
        mstRootCid = decoded.data.$link;
      }
    }
  }

  const nowIso = new Date().toISOString();
  const firehoseOps: Array<{ action: string; path: string; cid: unknown }> = [];
  const results: CommitResult["results"] = [];
  const recordStatements: { sql: string; params: unknown[] }[] = [];

  for (const op of writes) {
    if (!isValidCollection(op.collection)) {
      throw new Error(`Invalid ATProto collection NSID: ${op.collection}`);
    }
    const rkey = op.action === "delete" ? op.rkey : (op.rkey?.trim() || tidNow());
    if (!isValidRkey(rkey)) {
      throw new Error(`Invalid ATProto record key: ${rkey}`);
    }
    const path = `${op.collection}/${rkey}`;
    const uri = `at://${account.did}/${path}`;

    if (op.action === "delete") {
      mstRootCid = await wrangler.deleteRecord(mstRootCid, path);
      firehoseOps.push({ action: "delete", path, cid: null });
      results.push({ action: "delete", uri, collection: op.collection, rkey });
      recordStatements.push({
        sql: "DELETE FROM pds_records WHERE collection = ? AND rkey = ?",
        params: [op.collection, rkey],
      });
    } else {
      const recordWithType = {
        $type: op.collection,
        ...op.record,
      };
      const cborBytes = cborEncode(jsonToCborValue(recordWithType));
      const cidObj = await createCid(CODEC_DCBOR, cborBytes);
      const cidStr = cidToString(cidObj);
      const cidLink = toCidLink(cidObj);

      const copy = new Uint8Array(new ArrayBuffer(cborBytes.byteLength));
      copy.set(cborBytes);
      await newBlocks.put(cidStr, copy);

      mstRootCid = await wrangler.putRecord(mstRootCid, path, cidLink);
      firehoseOps.push({ action: op.action, path, cid: cidLink });
      results.push({ action: op.action, uri, cid: cidStr, collection: op.collection, rkey });
      recordStatements.push({
        sql: `INSERT INTO pds_records (collection, rkey, cid, value_json, post_id, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(collection, rkey) DO UPDATE SET
                cid = excluded.cid,
                value_json = excluded.value_json,
                post_id = COALESCE(excluded.post_id, pds_records.post_id),
                updated_at = excluded.updated_at`,
        params: [
          op.collection,
          rkey,
          cidStr,
          JSON.stringify(recordWithType),
          op.postId ?? null,
          nowIso,
          nowIso,
        ],
      });
    }
  }

  // Ensure empty MST root node exists if all records were deleted
  if (!mstRootCid) {
    const emptyNode = await nodeStore.get(null);
    await nodeStore.put(emptyNode);
    mstRootCid = (await emptyNode.cid()).$link;
  }

  // Generate monotonic TID revision
  let rev = tidNow();
  if (account.rev && rev <= account.rev) {
    // Guarantee strictly increasing rev even within the same microsecond in fast tests
    await new Promise((r) => setTimeout(r, 2));
    rev = tidNow();
  }

  const unsignedCommit = {
    did: account.did,
    version: 3,
    data: toCidLink(cidFromString(mstRootCid)),
    rev,
    prev: null,
  };
  const unsignedBytes = cborEncode(unsignedCommit);
  const signingKey = await importP256SigningKey(account.signingKeyJwk);
  const signature = await signingKey.sign(unsignedBytes);

  const signedCommit = {
    ...unsignedCommit,
    sig: toBytes(signature),
  };
  const commitBytes = cborEncode(signedCommit);
  const commitCidObj = await createCid(CODEC_DCBOR, commitBytes);
  const commitCid = cidToString(commitCidObj);
  const commitCidLink = toCidLink(commitCidObj);

  const commitCopy = new Uint8Array(new ArrayBuffer(commitBytes.byteLength));
  commitCopy.set(commitBytes);
  await newBlocks.put(commitCid, commitCopy);

  // Build CAR diff containing commit + newly created MST & record blocks
  const carBlocks = Array.from(newBlocks.blocks.entries()).map(([cid, data]) => ({
    cid: cidFromString(cid).bytes,
    data,
  }));
  const carDiffBytes = await concatChunks(writeCarStream([commitCidLink], carBlocks));

  const nextSeq = account.headSeq + 1;
  const headerFrame = cborEncode({ op: 1, t: "#commit" });
  const bodyFrame = cborEncode({
    seq: nextSeq,
    rebase: false,
    tooBig: false,
    repo: account.did,
    commit: commitCidLink,
    rev,
    since: account.rev,
    blocks: toBytes(carDiffBytes),
    ops: firehoseOps,
    blobs: [],
    time: nowIso,
  });

  const firehoseFrame = new Uint8Array(headerFrame.byteLength + bodyFrame.byteLength);
  firehoseFrame.set(headerFrame, 0);
  firehoseFrame.set(bodyFrame, headerFrame.byteLength);

  // Persist new blocks, records, firehose event and updated head atomically
  await baseStore.putMany(newBlocks.blocks);
  await runtime.db.batch([
    ...recordStatements,
    {
      sql: `INSERT INTO pds_firehose_events (seq, rev, commit_cid, frame, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [nextSeq, rev, commitCid, firehoseFrame, nowIso],
    },
    {
      sql: `UPDATE pds_account SET rev = ?, commit_cid = ?, head_seq = ?, updated_at = ? WHERE id = 1`,
      params: [rev, commitCid, nextSeq, nowIso],
    },
  ]);

  account.rev = rev;
  account.commitCid = commitCid;
  account.headSeq = nextSeq;

  // Broadcast live commit frame to connected Relay / firehose subscribers
  runtime.firehose.broadcast(firehoseFrame);

  // Optionally notify relay crawl asynchronously if configured
  if (site?.pdsConfig.relayUrl) {
    await enqueueJob(
      runtime.db,
      PDS_NOTIFY_RELAY_JOB,
      { relayUrl: site.pdsConfig.relayUrl, hostname: new URL(site.url).hostname },
      { maxAttempts: 2, alarms: runtime.alarms }
    );
  }

  return { commitCid, rev, seq: nextSeq, results };
}

export async function exportRepoCar(db: Database, account: PdsAccount): Promise<Uint8Array<ArrayBuffer>> {
  if (!account.commitCid) {
    return concatChunks(writeCarStream([], []));
  }
  const store = new SqliteBlockStore(db);
  const visited = new Set<string>();
  const orderedBlocks: Array<{ cid: Uint8Array; data: Uint8Array }> = [];

  const collectBlock = async (cidStr: string): Promise<Uint8Array | null> => {
    if (visited.has(cidStr)) return null;
    const bytes = await store.get(cidStr);
    if (!bytes) return null;
    visited.add(cidStr);
    orderedBlocks.push({ cid: cidFromString(cidStr).bytes, data: bytes });
    return bytes;
  };

  const commitBytes = await collectBlock(account.commitCid);
  if (commitBytes) {
    const commit = cborDecode(commitBytes) as StoredCommitBlock;
    const walkMst = async (nodeCid: string | null): Promise<void> => {
      if (!nodeCid || visited.has(nodeCid)) return;
      const nodeBytes = await collectBlock(nodeCid);
      if (!nodeBytes) return;
      const node = cborDecode(nodeBytes) as {
        l?: { $link: string } | null;
        e?: Array<{ v?: { $link: string }; t?: { $link: string } | null }>;
      };
      if (node.l && isCidLink(node.l)) {
        await walkMst(node.l.$link);
      }
      for (const entry of node.e ?? []) {
        if (entry.v && isCidLink(entry.v)) {
          await collectBlock(entry.v.$link);
        }
        if (entry.t && isCidLink(entry.t)) {
          await walkMst(entry.t.$link);
        }
      }
    };
    if (commit?.data && isCidLink(commit.data)) {
      await walkMst(commit.data.$link);
    }
  }

  return concatChunks(
    writeCarStream([toCidLink(cidFromString(account.commitCid))], orderedBlocks)
  );
}

export function importRepoCar(
  runtime: SumiRuntime,
  account: PdsAccount,
  carBytes: Uint8Array
): Promise<{ importedBlocks: number; importedRecords: number; commitCid: string | null }> {
  return withRepoLock(runtime.db, account, () => importRepoCarUnlocked(runtime, account, carBytes));
}

async function importRepoCarUnlocked(
  runtime: SumiRuntime,
  account: PdsAccount,
  carBytes: Uint8Array
): Promise<{ importedBlocks: number; importedRecords: number; commitCid: string | null }> {
  const reader = readCarBytes(carBytes);
  const rootLink = reader.roots[0];
  const rootCidStr = rootLink ? rootLink.$link : null;

  const blocks = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const entry of reader) {
    if (blocks.size >= MAX_IMPORT_BLOCKS) {
      throw new Error("CAR archive exceeds maximum block count.");
    }
    const cidStr = cidToString(entry.cid);
    // Repositories only use SHA-256 with raw or DAG-CBOR blocks; anything else cannot be verified
    if (entry.cid.digest.codec !== 0x12 || (entry.cid.codec !== 0x55 && entry.cid.codec !== 0x71)) {
      throw new Error(`CAR block ${cidStr} uses an unsupported hash or codec.`);
    }
    const computed = await createCid(entry.cid.codec, entry.bytes);
    if (cidToString(computed) !== cidStr) {
      throw new Error(`CAR block CID mismatch for ${cidStr}`);
    }
    const copy = new Uint8Array(new ArrayBuffer(entry.bytes.byteLength));
    copy.set(entry.bytes);
    blocks.set(cidStr, copy);
  }

  const commitDecoded =
    rootCidStr && blocks.has(rootCidStr) ? (cborDecode(blocks.get(rootCidStr)!) as StoredCommitBlock) : null;
  if (commitDecoded && commitDecoded.did !== account.did) {
    throw new Error("This repository belongs to a different account.");
  }

  const store = new SqliteBlockStore(runtime.db);
  await store.putMany(blocks);

  let rev = account.rev ?? tidNow();
  let importedRecords = 0;

  if (rootCidStr && commitDecoded) {
    if (typeof commitDecoded.rev === "string") {
      rev = commitDecoded.rev;
    }

    // Walk MST nodes from commit.data to rebuild pds_records index
    const mstRoot = commitDecoded.data && isCidLink(commitDecoded.data) ? commitDecoded.data.$link : null;
    const visited = new Set<string>();
    const stmts: { sql: string; params: unknown[] }[] = [];
    const nowIso = new Date().toISOString();

    const walkMst = (nodeCid: string | null, depth = 0): void => {
      if (!nodeCid || visited.has(nodeCid)) return;
      if (depth > MAX_MST_DEPTH) {
        throw new Error("CAR archive repository tree is too deep.");
      }
      visited.add(nodeCid);
      const nodeBytes = blocks.get(nodeCid);
      if (!nodeBytes) return;
      const node = cborDecode(nodeBytes) as {
        l?: { $link: string } | null;
        e?: Array<{ p: number; k: Uint8Array | { $bytes: string }; v: { $link: string }; t?: { $link: string } | null }>;
      };
      if (node.l && isCidLink(node.l)) {
        walkMst(node.l.$link, depth + 1);
      }
      let prevKey = "";
      for (const entry of node.e ?? []) {
        const suffixBytes = isBytes(entry.k)
          ? fromBytes(entry.k)
          : entry.k instanceof Uint8Array
            ? entry.k
            : new Uint8Array();
        const suffix = new TextDecoder().decode(suffixBytes);
        const fullKey = prevKey.slice(0, entry.p) + suffix;
        prevKey = fullKey;

        const slash = fullKey.indexOf("/");
        if (slash > 0 && isCidLink(entry.v)) {
          const collection = fullKey.slice(0, slash);
          const rkey = fullKey.slice(slash + 1);
          if (!isValidCollection(collection) || !isValidRkey(rkey)) {
            continue;
          }
          const recBytes = blocks.get(entry.v.$link);
          if (recBytes) {
            const recJson = cborToJsonValue(cborDecode(recBytes));
            stmts.push({
              sql: `INSERT INTO pds_records (collection, rkey, cid, value_json, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(collection, rkey) DO UPDATE SET
                      cid = excluded.cid,
                      value_json = excluded.value_json,
                      updated_at = excluded.updated_at`,
              params: [collection, rkey, entry.v.$link, JSON.stringify(recJson), nowIso, nowIso],
            });
            importedRecords++;
          }
        }
        if (entry.t && isCidLink(entry.t)) {
          walkMst(entry.t.$link, depth + 1);
        }
      }
    };

    walkMst(mstRoot);
    await runtime.db.batch([
      ...stmts,
      {
        sql: "UPDATE pds_account SET rev = ?, commit_cid = ?, updated_at = ? WHERE id = 1",
        params: [rev, rootCidStr, nowIso],
      },
    ]);
    account.rev = rev;
    account.commitCid = rootCidStr;
  }

  return {
    importedBlocks: blocks.size,
    importedRecords,
    commitCid: rootCidStr,
  };
}

/**
 * Re-signs the current MST root with this PDS's own signing key so that
 * `com.atproto.sync.getRepo` and `getLatestCommit` verify cleanly against the
 * new `#atproto` verification method published in `plc.directory`.
 * Optionally emits `#identity`, `#account` (active=true) and `#sync` firehose frames.
 */
export function resignRepoHead(
  runtime: SumiRuntime,
  account: PdsAccount,
  options: { emitActivationEvents?: boolean } = {}
): Promise<{ commitCid: string; rev: string }> {
  return withRepoLock(runtime.db, account, () => resignRepoHeadUnlocked(runtime, account, options));
}

async function resignRepoHeadUnlocked(
  runtime: SumiRuntime,
  account: PdsAccount,
  options: { emitActivationEvents?: boolean }
): Promise<{ commitCid: string; rev: string }> {
  const baseStore = new SqliteBlockStore(runtime.db);

  let mstRootCid: string | null = null;
  if (account.commitCid) {
    const commitBytes = await baseStore.get(account.commitCid);
    if (commitBytes) {
      const decoded = cborDecode(commitBytes) as StoredCommitBlock;
      if (decoded?.data && isCidLink(decoded.data)) {
        mstRootCid = decoded.data.$link;
      }
    }
  }

  if (!mstRootCid) {
    const nodeStore = new NodeStore(baseStore);
    const emptyNode = await nodeStore.get(null);
    await nodeStore.put(emptyNode);
    mstRootCid = (await emptyNode.cid()).$link;
  }

  let rev = tidNow();
  if (account.rev && rev <= account.rev) {
    await new Promise((r) => setTimeout(r, 2));
    rev = tidNow();
  }

  const unsignedCommit = {
    did: account.did,
    version: 3,
    data: toCidLink(cidFromString(mstRootCid)),
    rev,
    prev: null,
  };
  const unsignedBytes = cborEncode(unsignedCommit);
  const signingKey = await importP256SigningKey(account.signingKeyJwk);
  const signature = await signingKey.sign(unsignedBytes);

  const signedCommit = {
    ...unsignedCommit,
    sig: toBytes(signature),
  };
  const commitBytes = cborEncode(signedCommit);
  const commitCidObj = await createCid(CODEC_DCBOR, commitBytes);
  const commitCid = cidToString(commitCidObj);
  const commitCidLink = toCidLink(commitCidObj);

  const commitCopy = new Uint8Array(new ArrayBuffer(commitBytes.byteLength));
  commitCopy.set(commitBytes);
  await baseStore.put(commitCid, commitCopy);

  const nowIso = new Date().toISOString();
  const stmts: { sql: string; params: unknown[] }[] = [];
  const framesToBroadcast: Uint8Array[] = [];
  let seq = account.headSeq;

  if (options.emitActivationEvents) {
    const encodeFrame = (t: string, body: Record<string, unknown>): Uint8Array => {
      const header = cborEncode({ op: 1, t });
      const payload = cborEncode(body);
      const frame = new Uint8Array(header.byteLength + payload.byteLength);
      frame.set(header, 0);
      frame.set(payload, header.byteLength);
      return frame;
    };

    seq += 1;
    const identityFrame = encodeFrame("#identity", {
      seq,
      did: account.did,
      handle: account.handle,
      time: nowIso,
    });
    stmts.push({
      sql: `INSERT INTO pds_firehose_events (seq, rev, commit_cid, frame, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [seq, rev, commitCid, identityFrame, nowIso],
    });
    framesToBroadcast.push(identityFrame);

    seq += 1;
    const accountFrame = encodeFrame("#account", {
      seq,
      did: account.did,
      active: true,
      time: nowIso,
    });
    stmts.push({
      sql: `INSERT INTO pds_firehose_events (seq, rev, commit_cid, frame, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [seq, rev, commitCid, accountFrame, nowIso],
    });
    framesToBroadcast.push(accountFrame);

    const syncCar = await concatChunks(
      writeCarStream([commitCidLink], [{ cid: commitCidObj.bytes, data: commitCopy }])
    );
    seq += 1;
    const syncFrame = encodeFrame("#sync", {
      seq,
      did: account.did,
      rev,
      blocks: toBytes(syncCar),
      time: nowIso,
    });
    stmts.push({
      sql: `INSERT INTO pds_firehose_events (seq, rev, commit_cid, frame, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [seq, rev, commitCid, syncFrame, nowIso],
    });
    framesToBroadcast.push(syncFrame);
  }

  stmts.push({
    sql: "UPDATE pds_account SET rev = ?, commit_cid = ?, head_seq = ?, updated_at = ? WHERE id = 1",
    params: [rev, commitCid, seq, nowIso],
  });

  await runtime.db.batch(stmts);
  account.rev = rev;
  account.commitCid = commitCid;
  account.headSeq = seq;

  for (const frame of framesToBroadcast) {
    runtime.firehose.broadcast(frame);
  }

  return { commitCid, rev };
}

export function emitPdsAccountEvent(
  runtime: SumiRuntime,
  account: PdsAccount,
  active: boolean,
  status?: string
): Promise<number> {
  return withRepoLock(runtime.db, account, () => emitPdsAccountEventUnlocked(runtime, account, active, status));
}

async function emitPdsAccountEventUnlocked(
  runtime: SumiRuntime,
  account: PdsAccount,
  active: boolean,
  status?: string
): Promise<number> {
  const nowIso = new Date().toISOString();
  const seq = account.headSeq + 1;
  const header = cborEncode({ op: 1, t: "#account" });
  const payload = cborEncode({
    seq,
    did: account.did,
    active,
    ...(status ? { status } : {}),
    time: nowIso,
  });
  const frame = new Uint8Array(header.byteLength + payload.byteLength);
  frame.set(header, 0);
  frame.set(payload, header.byteLength);

  await runtime.db.batch([
    {
      sql: `INSERT INTO pds_firehose_events (seq, rev, commit_cid, frame, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [seq, account.rev, account.commitCid ?? "", frame, nowIso],
    },
    {
      sql: "UPDATE pds_account SET head_seq = ?, updated_at = ? WHERE id = 1",
      params: [seq, nowIso],
    },
  ]);
  account.headSeq = seq;
  runtime.firehose.broadcast(frame);
  return seq;
}

export async function requestRelayCrawlNow(
  runtime: SumiRuntime,
  site: SiteSettings
): Promise<void> {
  if (!site.pdsConfig.relayUrl || !site.url) return;
  let hostname = "";
  try {
    hostname = new URL(site.url).hostname;
  } catch {
    return;
  }
  if (!hostname) return;
  const relay = site.pdsConfig.relayUrl.replace(/\/+$/, "");
  await safePublicFetch(
    runtime,
    `${relay}/xrpc/com.atproto.sync.requestCrawl`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostname }),
    },
    { requireHttps: true, timeoutMs: 10_000 }
  ).catch(() => {});
}

/**
 * Announces an active PDS account to the ATProto relay network by emitting
 * `#identity`, `#account (active: true)` and `#sync` on the live firehose
 * and notifying the relay via `requestCrawl`.
 *
 * When `scheduleFollowUp` is true (used after migration cutover or explicit
 * activation), schedules follow-up re-announcements at +10s and +45s so a
 * relay connecting for the first time (without a `?cursor=`) receives the
 * activation events once its WebSocket opens.
 */
export async function announcePdsAccountToRelay(
  runtime: SumiRuntime,
  site: SiteSettings,
  account: PdsAccount,
  options: { scheduleFollowUp?: boolean } = {}
): Promise<void> {
  await resignRepoHead(runtime, account, { emitActivationEvents: true });
  await requestRelayCrawlNow(runtime, site);

  if (options.scheduleFollowUp) {
    const now = Date.now();
    for (const delayMs of [10_000, 45_000]) {
      await enqueueJob(
        runtime.db,
        PDS_ANNOUNCE_ACCOUNT_JOB,
        { siteUrl: site.url },
        { runAt: new Date(now + delayMs).toISOString(), alarms: runtime.alarms }
      ).catch(() => {});
    }
  }
}

/**
 * One-time automatic relay re-announcement for already-migrated active PDS
 * accounts whose initial activation events fired before Bluesky's relay opened
 * its `subscribeRepos` WebSocket. Safe to call from migrations, status checks
 * and scheduled runs (guarded by `kv_store` key `pds:announced_v2`).
 */
export async function ensurePdsRelayAnnouncedOnce(
  runtime: SumiRuntime,
  site: SiteSettings,
  fallbackOrigin: string
): Promise<boolean> {
  if (!site.features.atprotoPds) return false;
  const [activeRow, announcedRow, accountRow] = await Promise.all([
    runtime.db.first<{ value: string }>("SELECT value FROM kv_store WHERE key = 'pds:active'"),
    runtime.db.first<{ value: string }>("SELECT value FROM kv_store WHERE key = 'pds:announced_v2'"),
    runtime.db.first<{ did: string }>("SELECT did FROM pds_account WHERE id = 1"),
  ]);
  if (!accountRow?.did || activeRow?.value !== "true" || announcedRow) {
    return false;
  }
  await runtime.db.execute(
    "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:announced_v2', 'true', NULL)"
  );
  const account = await ensurePdsAccount(runtime.db, site, fallbackOrigin);
  await announcePdsAccountToRelay(runtime, site, account, { scheduleFollowUp: true });
  return true;
}

export async function listFirehoseEventsSince(
  db: Database,
  cursor: number,
  limit = 200
): Promise<Array<{ seq: number; frame: Uint8Array }>> {
  const rows = await db.query<{ seq: number; frame: Uint8Array }>(
    "SELECT seq, frame FROM pds_firehose_events WHERE seq >= ? ORDER BY seq ASC LIMIT ?",
    [cursor, limit]
  );
  return rows.map((r) => ({ seq: Number(r.seq), frame: r.frame }));
}

let relayHookRegistered = false;

export function registerPdsRelayJob(): void {
  if (relayHookRegistered) return;
  relayHookRegistered = true;

  registerJobHandler(PDS_NOTIFY_RELAY_JOB, async (job, runtime) => {
    const relayUrl = typeof job.payload.relayUrl === "string" ? job.payload.relayUrl.replace(/\/+$/, "") : "";
    const hostname = typeof job.payload.hostname === "string" ? job.payload.hostname : "";
    if (!relayUrl || !hostname) return;
    await safePublicFetch(
      runtime,
      `${relayUrl}/xrpc/com.atproto.sync.requestCrawl`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hostname }),
      },
      { requireHttps: true, timeoutMs: 10_000 }
    );
  });

  registerJobHandler(PDS_ANNOUNCE_ACCOUNT_JOB, async (job, runtime) => {
    const fallbackOrigin =
      typeof job.payload.siteUrl === "string" && job.payload.siteUrl
        ? job.payload.siteUrl
        : runtime.config.siteUrl ?? "https://example.test";
    const site = await getSiteSettings(runtime.db, fallbackOrigin);
    if (!site.features.atprotoPds) return;
    if (!(await isEmbeddedPdsActive(runtime.db))) return;
    const account = await ensurePdsAccount(runtime.db, site, fallbackOrigin);
    await announcePdsAccountToRelay(runtime, site, account, { scheduleFollowUp: false });
  });
}
