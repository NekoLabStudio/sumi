import { decodeBase64ToBytes, encodeBase64Bytes } from "../github/client.js";

export interface BackupPublicKeyJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export interface GeneratedBackupKeypair {
  publicKeyJwk: BackupPublicKeyJwk;
  recoveryKey: string;
  keyFingerprint: string;
}

/**
 * Encrypted backup files are binary: the magic line, a one-line JSON header,
 * then the raw AES-GCM ciphertext. The magic and header are the GCM additional
 * data, so tampering with either makes decryption fail.
 */
interface EncryptedBackupHeader {
  objectId?: string;
  alg: "ECDH-P256-HKDF-AES256GCM";
  keyFingerprint: string;
  epk: BackupPublicKeyJwk;
  salt: string;
  iv: string;
}

const ENVELOPE_MAGIC = new TextEncoder().encode("sumi-backup-v2\n");
const NEWLINE = 0x0a;

const RECOVERY_KEY_PREFIX = "sumi-bk-";
const HKDF_INFO = "sumi-backup-v1";

function toBase64Url(bytes: Uint8Array): string {
  return encodeBase64Bytes(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return decodeBase64ToBytes(normalized + "=".repeat(padLen));
}

export async function backupKeyId(pub: BackupPublicKeyJwk): Promise<string> {
  const input = new TextEncoder().encode(`${pub.crv}:${pub.x}:${pub.y}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export async function computeBackupKeyFingerprint(pub: BackupPublicKeyJwk): Promise<string> {
  const hex = await backupKeyId(pub);
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
}

export async function generateBackupKeypair(): Promise<GeneratedBackupKeypair> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  )) as CryptoKeyPair;

  const pubRaw = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  const privRaw = (await crypto.subtle.exportKey("jwk", keyPair.privateKey)) as JsonWebKey;

  if (!pubRaw.x || !pubRaw.y || !privRaw.d) {
    throw new Error("Could not export P-256 backup keypair.");
  }

  const publicKeyJwk: BackupPublicKeyJwk = {
    kty: "EC",
    crv: "P-256",
    x: pubRaw.x,
    y: pubRaw.y,
  };

  const privatePayload = new TextEncoder().encode(
    JSON.stringify({ x: pubRaw.x, y: pubRaw.y, d: privRaw.d })
  );
  const recoveryKey = `${RECOVERY_KEY_PREFIX}${toBase64Url(privatePayload)}`;
  const keyFingerprint = await computeBackupKeyFingerprint(publicKeyJwk);

  return {
    publicKeyJwk,
    recoveryKey,
    keyFingerprint,
  };
}

function parseRecoveryKey(recoveryKey: string): { x: string; y: string; d: string } {
  const trimmed = recoveryKey.trim();
  if (!trimmed.startsWith(RECOVERY_KEY_PREFIX)) {
    throw new Error("Invalid recovery key format. Expected a key starting with 'sumi-bk-'.");
  }
  try {
    const raw = fromBase64Url(trimmed.slice(RECOVERY_KEY_PREFIX.length));
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as { x?: string; y?: string; d?: string };
    if (!parsed.x || !parsed.y || !parsed.d) {
      throw new Error("Missing key components");
    }
    return { x: parsed.x, y: parsed.y, d: parsed.d };
  } catch {
    throw new Error("Invalid recovery key. Check that the entire key was copied cleanly.");
  }
}

async function deriveAesKey(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
  salt: Uint8Array
): Promise<CryptoKey> {
  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: publicKey } as unknown as Parameters<SubtleCrypto["deriveBits"]>[0],
    privateKey,
    256
  );

  const hkdfBase = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: salt.buffer.slice(salt.byteOffset, salt.byteOffset + salt.byteLength) as ArrayBuffer,
      info: new TextEncoder().encode(HKDF_INFO),
    },
    hkdfBase,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptBackupPayload(
  plaintext: Uint8Array,
  publicKeyJwk: BackupPublicKeyJwk,
  keyFingerprint?: string,
  objectId?: string
): Promise<Uint8Array> {
  const fingerprint = keyFingerprint ?? (await computeBackupKeyFingerprint(publicKeyJwk));
  const recipientKey = await crypto.subtle.importKey(
    "jwk",
    publicKeyJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const ephemeral = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  )) as CryptoKeyPair;
  const epkRaw = (await crypto.subtle.exportKey("jwk", ephemeral.publicKey)) as JsonWebKey;
  if (!epkRaw.x || !epkRaw.y) {
    throw new Error("Could not export ephemeral backup key.");
  }

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(ephemeral.privateKey, recipientKey, salt);

  const header: EncryptedBackupHeader = {
    alg: "ECDH-P256-HKDF-AES256GCM",
    keyFingerprint: fingerprint,
    objectId,
    epk: { kty: "EC", crv: "P-256", x: epkRaw.x, y: epkRaw.y },
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
  };
  const prefix = concatBytes(ENVELOPE_MAGIC, new TextEncoder().encode(`${JSON.stringify(header)}\n`));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(prefix) },
    aesKey,
    toArrayBuffer(plaintext)
  );
  return concatBytes(prefix, new Uint8Array(encrypted));
}

export async function decryptBackupPayload(
  envelopeBytes: Uint8Array,
  recoveryKey: string
): Promise<Uint8Array> {
  const parsedKey = parseRecoveryKey(recoveryKey);

  const corrupted = new Error("Backup file is corrupted or not a valid encrypted Sumi backup.");
  const hasMagic =
    envelopeBytes.byteLength > ENVELOPE_MAGIC.byteLength &&
    ENVELOPE_MAGIC.every((byte, i) => envelopeBytes[i] === byte);
  if (!hasMagic) throw corrupted;
  const headerEnd = envelopeBytes.indexOf(NEWLINE, ENVELOPE_MAGIC.byteLength);
  if (headerEnd === -1) throw corrupted;
  let header: EncryptedBackupHeader;
  try {
    header = JSON.parse(new TextDecoder().decode(envelopeBytes.subarray(ENVELOPE_MAGIC.byteLength, headerEnd)));
  } catch {
    throw corrupted;
  }
  if (header.alg !== "ECDH-P256-HKDF-AES256GCM") {
    throw new Error("Unsupported encrypted backup format.");
  }
  const prefix = envelopeBytes.subarray(0, headerEnd + 1);
  const ciphertext = envelopeBytes.subarray(headerEnd + 1);

  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: parsedKey.x, y: parsedKey.y, d: parsedKey.d },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const ephemeralPub = await crypto.subtle.importKey(
    "jwk",
    header.epk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const salt = fromBase64Url(header.salt);
  const iv = fromBase64Url(header.iv);
  if (salt.byteLength !== 16 || iv.byteLength !== 12) {
    throw new Error("Invalid backup encryption parameters.");
  }
  const aesKey = await deriveAesKey(privateKey, ephemeralPub, salt);

  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(prefix) },
      aesKey,
      toArrayBuffer(ciphertext)
    );
    return new Uint8Array(decrypted);
  } catch {
    throw new Error("Could not decrypt backup. Check that the recovery key matches this snapshot.");
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
