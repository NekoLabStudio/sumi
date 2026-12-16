import { expect, it } from "vitest";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { bytesToBase64Url as encode } from "../src/auth/crypto.js";
import { createTestHarness } from "./setup.js";

const utf8 = new TextEncoder();
const hash = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice()));

// WebCrypto returns fixed-width r and s. WebAuthn carries a DER sequence of integers.
function derInteger(bytes: Uint8Array) {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const value = [...bytes.slice(start)];
  if (value[0]! >= 128) value.unshift(0);
  return [2, value.length, ...value];
}

it("signs in with a synced P-256 passkey registered by the owner", async () => {
  const h = await createTestHarness();
  try {
    const cookie = await h.createSessionCookie();
    const post = (path: string, body: unknown = {}) => h.request("/auth/passkey/" + path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://example.test",
        ...(path.startsWith("register/") ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const options = async (kind: string) => {
      const res = await post(kind + "/options");
      expect(res.status).toBe(200);
      return await res.json() as { challengeId: string; options: { challenge: string; userVerification?: string; authenticatorSelection?: { userVerification: string } } };
    };
    const clientData = (type: string, challenge: string) =>
      utf8.encode(JSON.stringify({ type, challenge, origin: "https://example.test", crossOrigin: false }));
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer);
    const publicKey = isoCBOR.encode(new Map<number, number | Uint8Array>([
      [1, 2], [3, -7], [-1, 1], [-2, raw.slice(1, 33)], [-3, raw.slice(33)],
    ]));
    const id = crypto.getRandomValues(new Uint8Array(20));
    const credential = { id: encode(id), rawId: encode(id), type: "public-key" };
    const rpHash = await hash(utf8.encode("example.test"));
    const registration = await options("register");
    expect(registration.options.authenticatorSelection?.userVerification).toBe("required");
    const authData = new Uint8Array([...rpHash, 0x5d, 0, 0, 0, 0, ...new Uint8Array(16), 0, id.length, ...id, ...publicKey]);
    const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, string>>([
      ["fmt", "none"], ["attStmt", new Map()], ["authData", authData],
    ]));
    const saved = await post("register/verify", { challengeId: registration.challengeId, response: {
      ...credential, response: { clientDataJSON: encode(clientData("webauthn.create", registration.options.challenge)),
        attestationObject: encode(attestation), transports: ["internal"] },
    } });
    expect(saved.status, await saved.text()).toBe(200);
    const assertion = async (flags: number) => {
      const login = await options("login");
      expect(login.options.userVerification).toBe("required");
      const client = clientData("webauthn.get", login.options.challenge);
      const data = new Uint8Array([...rpHash, flags, 0, 0, 0, 0]);
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
        new Uint8Array([...data, ...await hash(client)])));
      const der = [...derInteger(sig.slice(0, 32)), ...derInteger(sig.slice(32))];
      return { challengeId: login.challengeId, response: {
        ...credential, response: { authenticatorData: encode(data), clientDataJSON: encode(client),
          signature: encode(new Uint8Array([48, der.length, ...der])), userHandle: null },
      } };
    };
    // A synced credential with user presence alone must never create a session.
    const unverified = await post("login/verify", await assertion(0x19));
    expect(unverified.status).toBe(401);
    expect(await unverified.json()).toEqual({ error: "user_verification_required" });
    expect(unverified.headers.has("set-cookie")).toBe(false);
    const verified = await assertion(0x1d);
    const result = await post("login/verify", verified);
    expect(result.status, await result.text()).toBe(200);
    expect(result.headers.get("set-cookie")).toContain("sumi_session=");
    const replay = await post("login/verify", verified);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "invalid_challenge" });
  } finally {
    await h.cleanup();
  }
});
