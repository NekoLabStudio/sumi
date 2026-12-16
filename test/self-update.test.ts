import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "./setup.js";
import { encodeBase64Bytes } from "../src/github/client.js";
import {
  compareSemVer,
  fetchLatestCompatibleReleaseFromNetwork,
  isCompatibleRelease,
  parseSemVer,
  sha256HexBytes,
} from "../src/updates/engine.js";

it("selects the installed major from the published release manifest", async () => {
  const manifest = { version: "10.0.0", byMajor: { "3": "3.2.1", "10": "10.0.0" } };
  const fetchRelease = async () => Response.json(manifest);
  expect((await fetchLatestCompatibleReleaseFromNetwork(fetchRelease, "3.0.0"))?.version).toBe("3.2.1");
  expect((await fetchLatestCompatibleReleaseFromNetwork(fetchRelease, "10.0.0-rc.1"))?.version).toBe("10.0.0");
});

async function makeTestReleaseSigner() {
  const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", kp.publicKey)) as ArrayBuffer);
  const publicKeySpkiB64 = encodeBase64Bytes(spki);
  const sign = async (text: string): Promise<string> => {
    const sig = new Uint8Array(
      (await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(text))) as ArrayBuffer
    );
    return encodeBase64Bytes(sig);
  };
  return { publicKeySpkiB64, sign };
}

describe("Website update checks and Cloudflare Workers self-update", () => {
  let h!: TestHarness;
  let adminToken = "";

  beforeEach(async () => {
    h = await createTestHarness();
    adminToken = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.setMockFetch(null);
    await h.cleanup();
  });

  it("enforces SemVer ordering and same-major compatibility ceiling", () => {
    const a1 = parseSemVer("3.0.0-alpha.1")!;
    const a2 = parseSemVer("3.0.0-alpha.2")!;
    const stable = parseSemVer("3.0.0")!;
    const patch = parseSemVer("3.0.1")!;
    const beta = parseSemVer("3.1.0-beta.1")!;
    const major4 = parseSemVer("4.0.0")!;

    expect(compareSemVer(a1, a2)).toBeLessThan(0);
    expect(compareSemVer(a2, stable)).toBeLessThan(0);
    expect(compareSemVer(stable, patch)).toBeLessThan(0);

    expect(isCompatibleRelease(patch, stable)).toBe(true);
    expect(isCompatibleRelease(beta, stable)).toBe(false);
    expect(isCompatibleRelease(major4, stable)).toBe(false);
    expect(isCompatibleRelease(a2, a1)).toBe(true);
    expect(isCompatibleRelease(stable, a1)).toBe(true);
    expect(isCompatibleRelease(major4, a1)).toBe(false);
  });

  it("checks for updates passively, verifies Ed25519 signature + SHA-256, uploads Worker preserving bindings and warms health for migrations", async () => {
    const signer = await makeTestReleaseSigner();
    await h.setReleasePublicKey(signer.publicKeySpkiB64);

    const fakeWorkerBytes = new TextEncoder().encode("export default { fetch() { return new Response('ok'); } };");
    const fakeWorkerHash = await sha256HexBytes(fakeWorkerBytes);
    const sumsText = `${fakeWorkerHash}  sumi-worker.js\n`;
    const sumsSig = await signer.sign(sumsText);

    let uploadedToCloudflare = false;
    let uploadedMetadata: Record<string, unknown> | null = null;
    let warmedHealth = false;

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "https://oss.nekolab.studio/sumi/latest.json") {
        return new Response(
          JSON.stringify({
            version: "3.2.0",
            major: 3,
            tag: "v3.2.0",
            prerelease: false,
            workerUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.2.0/sumi-worker.js",
            checksumsUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.2.0/SHA256SUMS.txt",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url.endsWith("/sumi-worker.js")) {
        return new Response(fakeWorkerBytes, { status: 200 });
      }

      if (url.endsWith("/SHA256SUMS.txt")) {
        return new Response(sumsText, { status: 200 });
      }

      if (url.endsWith("/SHA256SUMS.txt.sig")) {
        return new Response(sumsSig, { status: 200 });
      }

      if (url === "https://api.cloudflare.com/client/v4/accounts/acct_123/workers/scripts/my-blog") {
        uploadedToCloudflare = true;
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer cf_scoped_token");
        const form = init?.body as FormData;
        const metaPart = form.get("metadata") as Blob;
        uploadedMetadata = JSON.parse(await metaPart.text()) as Record<string, unknown>;
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url === "https://example.test/api/v1/health") {
        warmedHealth = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      return new Response("Not found", { status: 404 });
    });

    // 1. Passive check detects 3.2.0 without any Cloudflare token
    const checkRes = await h.request("/api/v1/updates/check", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(checkRes.status).toBe(200);
    const checkData = (await checkRes.json()) as {
      updateAvailable: boolean;
      latest: { version: string };
      selfUpdate: { enabled: boolean; configured: boolean };
    };
    expect(checkData.updateAvailable).toBe(true);
    expect(checkData.latest.version).toBe("3.2.0");
    expect(checkData.selfUpdate.enabled).toBe(false);

    // 2. Save opt-in automatic website updates config (never leaks apiToken back)
    const saveRes = await h.request("/api/v1/updates", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        enabled: true,
        accountId: "acct_123",
        workerName: "my-blog",
        apiToken: "cf_scoped_token",
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveJson = await saveRes.text();
    expect(saveJson).not.toContain("cf_scoped_token");

    // 3. Apply self-update immediately
    const applyRes = await h.request("/api/v1/updates/apply", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(applyRes.status).toBe(200);
    const applied = (await applyRes.json()) as {
      ok: boolean;
      updated: boolean;
      toVersion: string;
      migrationsWarmed: boolean;
    };
    expect(applied.updated).toBe(true);
    expect(applied.toVersion).toBe("3.2.0");
    expect(applied.migrationsWarmed).toBe(true);
    expect(uploadedToCloudflare).toBe(true);
    expect(warmedHealth).toBe(true);
    const meta = uploadedMetadata as { main_module?: string; keep_bindings?: string[] } | null;
    expect(meta?.main_module).toBe("index.js");
    expect(meta?.keep_bindings).toEqual(
      expect.arrayContaining(["durable_object_namespace", "r2_bucket", "plain_text", "secret_text"])
    );
  });

  it("refuses a Worker bundle whose SHA-256 does not match SHA256SUMS.txt", async () => {
    const signer = await makeTestReleaseSigner();
    await h.setReleasePublicKey(signer.publicKeySpkiB64);
    const sumsText = `${"0".repeat(64)}  sumi-worker.js\n`;
    const sumsSig = await signer.sign(sumsText);

    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oss.nekolab.studio/sumi/latest.json") {
        return new Response(
          JSON.stringify({
            version: "3.2.0",
            major: 3,
            tag: "v3.2.0",
            prerelease: false,
            workerUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.2.0/sumi-worker.js",
            checksumsUrl: "https://github.com/NekoLabStudio/sumi/releases/download/v3.2.0/SHA256SUMS.txt",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/sumi-worker.js")) {
        return new Response("tampered-worker-code", { status: 200 });
      }
      if (url.endsWith("/SHA256SUMS.txt")) {
        return new Response(sumsText, { status: 200 });
      }
      if (url.endsWith("/SHA256SUMS.txt.sig")) {
        return new Response(sumsSig, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });

    await h.request("/api/v1/updates", {
      method: "PUT",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        accountId: "acct_123",
        workerName: "my-blog",
        apiToken: "cf_scoped_token",
      }),
    });

    const applyRes = await h.request("/api/v1/updates/apply", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(applyRes.status).toBe(400);
    const err = (await applyRes.json()) as { message: string };
    expect(err.message).toContain("SHA-256 verification failed");
  });
});
