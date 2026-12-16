import { decodeBase64ToBytes } from "../github/client.js";

/**
 * Pinned Ed25519 SPKI public key used to verify Sumi release checksum manifests (`SHA256SUMS.txt.sig`).
 * The corresponding private key is stored exclusively in the `release-signing` GitHub Actions environment
 * (`SUMI_RELEASE_SIGNING_KEY`).
 */
export const SUMI_RELEASE_PUBLIC_KEY_SPKI_B64 =
  "MCowBQYDK2VwAyEA88zJ50LjKTbcqV5WkIkJuo59TWlkNL4d4LbNVxApNxE=";

export const SUMI_RELEASE_DOWNLOAD_BASE = "https://github.com/NekoLabStudio/sumi/releases/download";

const VALID_RELEASE_TAG_RE = /^v?([3-9]|[1-9][0-9]+)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const SAFE_ASSET_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

export function isValidReleaseTag(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) {
    return false;
  }
  return VALID_RELEASE_TAG_RE.test(trimmed);
}

export function normalizeReleaseVersion(raw: string): string | null {
  if (!isValidReleaseTag(raw)) return null;
  return raw.trim().replace(/^v/, "");
}

export function canonicalReleaseAssetUrl(version: string, filename: string): string {
  const cleanVersion = normalizeReleaseVersion(version);
  if (!cleanVersion) {
    throw new Error(`Invalid Sumi release version: ${version}`);
  }
  if (!SAFE_ASSET_FILENAME_RE.test(filename) || filename.includes("..")) {
    throw new Error(`Invalid Sumi release asset filename: ${filename}`);
  }
  return `${SUMI_RELEASE_DOWNLOAD_BASE}/v${cleanVersion}/${filename}`;
}

export function isPinnedReleaseAssetUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return false;
    const prefix = "/NekoLabStudio/sumi/releases/download/";
    if (!parsed.pathname.startsWith(prefix)) return false;
    const rest = parsed.pathname.slice(prefix.length);
    const parts = rest.split("/");
    if (parts.length !== 2) return false;
    const [tag, file] = parts as [string, string];
    return isValidReleaseTag(tag) && SAFE_ASSET_FILENAME_RE.test(file) && !file.includes("..");
  } catch {
    return false;
  }
}

export async function verifyEd25519Signature(
  payload: Uint8Array | string,
  signatureBase64: string,
  publicKeySpkiB64 = SUMI_RELEASE_PUBLIC_KEY_SPKI_B64
): Promise<boolean> {
  try {
    const sigRaw = signatureBase64.trim();
    if (!sigRaw) return false;
    const spkiBytes = decodeBase64ToBytes(publicKeySpkiB64);
    const sigBytes = decodeBase64ToBytes(sigRaw);
    if (sigBytes.byteLength !== 64) return false;
    const payloadBytes = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
    const key = await crypto.subtle.importKey(
      "spki",
      spkiBytes.buffer.slice(spkiBytes.byteOffset, spkiBytes.byteOffset + spkiBytes.byteLength) as ArrayBuffer,
      "Ed25519",
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      sigBytes.buffer.slice(sigBytes.byteOffset, sigBytes.byteOffset + sigBytes.byteLength) as ArrayBuffer,
      payloadBytes.buffer.slice(payloadBytes.byteOffset, payloadBytes.byteOffset + payloadBytes.byteLength) as ArrayBuffer
    );
  } catch {
    return false;
  }
}
