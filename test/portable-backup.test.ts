import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptBackupPayload } from "../src/backups/crypto.js";
import { sha256Hex } from "../src/auth/crypto.js";
import { decodeBase64ToBytes, encodeBase64Bytes } from "../src/github/client.js";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Portable encrypted backups", () => {
  let h: TestHarness;
  let auth: string;
  let key: string;
  const base = "/api/v1/backups/";
  const send = (operation: string, data: unknown, extra: Record<string, string> = {}) =>
    h.request(base + "portable/" + operation, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json", ...extra },
      body: JSON.stringify(data),
    });
  const snapshot = async (options = {}) => {
    const res = await send("snapshot", options);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return await res.json() as {
      manifest: { snapshotId: string; keyId: string };
      objects: { key: string; size: number }[];
      database: string;
      leaseId: string;
    };
  };

  beforeEach(async () => {
    h = await createTestHarness();
    auth = "Bearer " + await h.createAdminToken();
    const generated = await h.request(base + "encryption/generate", { method: "POST", headers: { authorization: auth } });
    key = (await generated.json() as { recoveryKey: string }).recoveryKey;
  });
  afterEach(async () => { await h.cleanup(); });

  it("includes custom theme assets in the encrypted object inventory", async () => {
    const imported = await h.request("/api/v1/import", {
      method: "POST", headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ files: [
        { path: "themes/journal/home.liquid", content: "Hello" },
        { path: "themes/journal/styles.css", content: "body { color: navy }" },
      ] }),
    });
    expect(imported.status).toBe(200);
    const plan = await snapshot();
    const css = plan.objects.find(item => item.key.startsWith("themes/journal/") && item.key.endsWith("/styles.css"));
    expect(css).toBeDefined();
    const response = await send("object", { key: css!.key, keyId: plan.manifest.keyId });
    expect(response.status).toBe(200);
    const decrypted = await decryptBackupPayload(new Uint8Array(await response.arrayBuffer()), key);
    expect(new TextDecoder().decode(decrypted)).toBe("body { color: navy }");
  });

  it("requires admin, interactive credential consent per key and one automatic writer", async () => {
    const anonymous = await h.request(base + "portable/snapshot", { method: "POST", body: "{}" });
    expect([401, 403]).toContain(anonymous.status);
    const first = await snapshot({ automatic: true });
    expect((await send("snapshot", { automatic: true })).status).toBe(409);
    await send("release", { leaseId: first.leaseId });
    await snapshot({ automatic: true });
    const consent = { approved: true, keyId: first.manifest.keyId };
    expect((await send("consent", consent)).status).toBe(403);
    expect((await send("snapshot", { includeOwnerCredentials: true })).status).toBe(403);
    const cookie = await h.createSessionCookie();
    expect((await send("consent", consent, { cookie, authorization: "", origin: "https://example.test" })).status).toBe(204);
    const owner = await snapshot({ includeOwnerCredentials: true });
    const bytes = await decryptBackupPayload(decodeBase64ToBytes(owner.database), key);
    const db = JSON.parse(new TextDecoder().decode(bytes));
    expect(db.tables).toHaveProperty("owner_auth");
    expect(db.tables).not.toHaveProperty("syndication_credentials");
    await h.request(base + "encryption/generate", {
      method: "POST", headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ confirmRotate: true }),
    });
    expect((await send("snapshot", { includeCredentials: true })).status).toBe(403);
    expect((await send("object", { key: "media/test.jpg", keyId: first.manifest.keyId })).status).toBe(409);
  });

  it("restores device-decrypted files with a disposable transfer key and rejects partial restores", async () => {
    const fd = new FormData();
    fd.append("file", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "drive.png");
    const uploaded = await h.request("/media", { method: "POST", headers: { authorization: auth }, body: fd });
    const path = new URL(uploaded.headers.get("location")!, "https://example.test").pathname;
    const plan = await snapshot();
    const keyId = plan.manifest.keyId;
    expect(JSON.stringify(plan.manifest)).not.toContain("drive.png");
    expect((await send("object", { key: "media/../other", keyId })).status).toBe(400);
    const bytes = await decryptBackupPayload(decodeBase64ToBytes(plan.database), key);
    const db = JSON.parse(new TextDecoder().decode(bytes));
    expect(db.snapshotId).toBe(plan.manifest.snapshotId);
    const name = path.slice(1);
    const hash = await sha256Hex(name);
    const res = await send("object", { key: name, keyId });
    const encrypted = new Uint8Array(await res.arrayBuffer());
    const data = await decryptBackupPayload(encrypted, key);
    expect(Array.from(data)).toEqual([1, 2, 3]);
    await h.deleteMedia(name);
    await h.executeDb("DELETE FROM media");
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const id = crypto.randomUUID();
    const headers = { "x-restore-id": id, "x-transfer-key": encodeBase64Bytes(raw) };
    expect((await send("commit", db, headers)).status).toBe(400);
    expect(await h.firstDb("SELECT id FROM media")).toBeNull();
    const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(hash) }, aes, data.slice());
    const stage = await h.request(base + "portable/stage", {
      method: "POST", headers: { authorization: auth, "x-restore-id": id, "x-object-id": hash },
      body: new Blob([iv, sealed]),
    });
    expect(stage.status).toBe(204);
    expect((await send("commit", db, headers)).status).toBe(200);
    expect((await h.request(path)).status).toBe(200);
    expect(await h.firstDb("SELECT key FROM kv_store WHERE key LIKE 'restore-stage:%'")).toBeNull();
  });
});
