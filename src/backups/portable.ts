import { randomToken, sha256Hex } from "../auth/crypto.js";
import type { AppContext } from "../core/context.js";
import { encodeBase64Bytes } from "../github/client.js";
import { readMediaBody } from "../media/body.js";
import type { SumiRuntime } from "../ports/index.js";
import { BackupError } from "./adapter.js";
import { backupKeyId, encryptBackupPayload } from "./crypto.js";
import {
  applyDecryptedSnapshot, buildSnapshotPayload, checkMediaInventory, getBackupEncryptionRecord,
  portableCredentialsAllowed, type SerializedDatabaseSnapshot,
} from "./engine.js";

const stageRoot = "restore-staging/";
const ttl = 24 * 60 * 60 * 1000;
const lease = "backup:portable-lease";

function validFile(key: unknown): key is string {
  return typeof key === "string" && /^(media|pds-blobs|themes)\//.test(key) &&
    !/[\\%?#\x00-\x1f]/.test(key) && key.split("/").every(part => part && part !== "." && part !== "..");
}

// Temporary objects are outside the served media tree. Only the restoring device
// has the one-use AES key until it submits the final, authenticated commit.
export async function sweepRestoreStaging(runtime: SumiRuntime, now = Date.now()): Promise<void> {
  const rows = await runtime.db.query<{ key: string }>(
    "SELECT key FROM kv_store WHERE key LIKE 'restore-stage:%' AND CAST(value AS INTEGER) < ?", [now - ttl]
  );
  if (!runtime.media?.list) return;
  for (const { key } of rows) {
    const id = key.slice("restore-stage:".length);
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    for (const item of await runtime.media.list(stageRoot + id + "/")) await runtime.media.delete(item.key);
    await runtime.db.execute("DELETE FROM kv_store WHERE key = ?", [key]);
  }
}

export async function portableBackup(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const { db, media } = runtime;
  const operation = c.req.param("operation");
  c.header("Cache-Control", "no-store");
  let acquired: string | undefined;
  try {
    if (operation === "stage" || operation === "commit") {
      const id = c.req.header("x-restore-id") ?? "";
      if (!/^[a-f0-9-]{36}$/.test(id)) return c.json({ error: "invalid_restore" }, 400);
      const prefix = stageRoot + id + "/";
      if (operation === "stage") {
        const hash = c.req.header("x-object-id") ?? "";
        if (!media || !/^[a-f0-9]{64}$/.test(hash)) return c.json({ error: "invalid_stage" }, 400);
        await db.execute("INSERT OR REPLACE INTO kv_store(key,value) VALUES (?,?)", ["restore-stage:" + id, String(Date.now())]);
        await media.put(prefix + hash, await c.req.arrayBuffer(), { contentType: "application/octet-stream" });
        return c.body(null, 204);
      }
      const snapshot = await c.req.json<SerializedDatabaseSnapshot>();
      if (!Array.isArray(snapshot.tables?.posts) || !Array.isArray(snapshot.tables?.site_settings) ||
          !Array.isArray(snapshot.mediaMeta) || !snapshot.snapshotId) return c.json({ error: "invalid_snapshot" }, 400);
      const raw = Uint8Array.from(atob(c.req.header("x-transfer-key") ?? ""), x => x.charCodeAt(0));
      if (raw.length !== 32) return c.json({ error: "invalid_transfer" }, 400);
      const transfer = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
      const result = await applyDecryptedSnapshot(runtime, snapshot, async key => {
        if (!validFile(key)) throw new BackupError("Invalid media key.");
        const hash = await sha256Hex(key);
        const object = await media?.get(prefix + hash);
        if (!object) throw new BackupError("Missing restore file.", 409, "media_missing");
        const data = await readMediaBody(object.body);
        const bytes = await crypto.subtle.decrypt({
          name: "AES-GCM", iv: data.slice(0, 12), additionalData: new TextEncoder().encode(hash),
        }, transfer, data.slice(12));
        return new Uint8Array(bytes);
      });
      // Cleanup failure cannot reverse a committed restore.
      await db.execute("UPDATE kv_store SET value = '0' WHERE key = ?", ["restore-stage:" + id])
        .then(() => sweepRestoreStaging(runtime)).catch(() => {});
      return c.json(result);
    }

    const body = await c.req.json<{
      key?: string; keyId?: string; includeCredentials?: boolean; includeOwnerCredentials?: boolean;
      approved?: boolean; automatic?: boolean; leaseId?: string;
    }>();
    if (operation === "release") {
      await db.execute("DELETE FROM kv_store WHERE key = ? AND value = ?", [lease, body.leaseId ?? ""]);
      return c.body(null, 204);
    }
    const record = await getBackupEncryptionRecord(db);
    if (!record) return c.json({ error: "encryption_key_missing" }, 409);
    const keyId = await backupKeyId(record.publicKeyJwk);
    if (operation === "consent") {
      const auth = c.get("auth");
      if (auth?.kind !== "session" && auth?.kind !== "bootstrap") return c.json({ error: "interactive_required" }, 403);
      if (body.keyId !== keyId) return c.json({ error: "key_changed" }, 409);
      await db.execute("INSERT OR REPLACE INTO kv_store(key,value) VALUES ('backup:portable-credentials',?)",
        [body.approved === true ? keyId : ""]);
      return c.body(null, 204);
    }
    if (operation === "object") {
      if (body.keyId !== keyId) return c.json({ error: "key_changed" }, 409);
      if (!validFile(body.key)) return c.json({ error: "invalid_key" }, 400);
      if (body.leaseId) {
        const renewed = await db.execute("UPDATE kv_store SET expires_at = ? WHERE key = ? AND value = ?",
          [Date.now() + 30 * 60 * 1000, lease, body.leaseId]);
        if (!renewed.changes) return c.json({ error: "lease_expired" }, 409);
      }
      const object = await media?.get(body.key);
      if (!object) return c.json({ error: "media_missing" }, 404);
      const encrypted = await encryptBackupPayload(await readMediaBody(object.body), record.publicKeyJwk,
        record.keyFingerprint, await sha256Hex(body.key));
      return new Response(encrypted.slice(), { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
    }
    if (operation !== "snapshot") return c.json({ error: "not_found" }, 404);
    const includeCredentials = body.includeCredentials === true;
    const includeOwnerCredentials = body.includeOwnerCredentials === true;
    if ((includeCredentials || includeOwnerCredentials) && !await portableCredentialsAllowed(db, keyId)) {
      return c.json({ error: "interactive_required" }, 403);
    }
    const leaseId = randomToken();
    if (body.automatic) {
      const result = await db.execute(
        `INSERT INTO kv_store(key,value,expires_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at WHERE expires_at <= ?`,
        [lease, leaseId, Date.now() + 30 * 60 * 1000, Date.now()]
      );
      if (!result.changes) return c.json({ error: "already_running" }, 409);
      acquired = leaseId;
    }
    const nowIso = new Date().toISOString();
    const snapshotId = nowIso.replace(/[:.]/g, "-") + "-" + randomToken(8);
    const { payload, tableCounts } = await buildSnapshotPayload(runtime, {
      snapshotId, nowIso, includeCredentials, includeOwnerCredentials, origin: new URL(c.req.url).origin,
    });
    checkMediaInventory(payload);
    payload.mediaKeyId = keyId;
    const encrypted = await encryptBackupPayload(new TextEncoder().encode(JSON.stringify(payload)), record.publicKeyJwk);
    return c.json({
      leaseId, database: encodeBase64Bytes(encrypted), objects: payload.mediaMeta,
      manifest: { snapshotId, createdAt: nowIso, keyId, keyFingerprint: record.keyFingerprint,
        postCount: tableCounts.posts, mediaCount: payload.mediaMeta.length },
    });
  } catch (error) {
    if (acquired) await db.execute("DELETE FROM kv_store WHERE key = ? AND value = ?", [lease, acquired]).catch(() => {});
    if (error instanceof BackupError) return c.json({ error: error.code }, 400);
    return c.json({ error: "transfer_failed" }, 400);
  }
}
