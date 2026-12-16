import { P256PrivateKeyExportable } from "@atcute/crypto";
import type { Database } from "../ports/index.js";
import { resolvePdsDid, resolvePdsHandle, type SiteSettings } from "../db/site.js";
import { bytesToBase64Url, sha256Base64Url } from "../auth/crypto.js";

export interface PdsAccount {
  did: string;
  handle: string;
  signingKeyJwk: JsonWebKey;
  rotationKeyJwk: JsonWebKey | null;
  rev: string | null;
  commitCid: string | null;
  headSeq: number;
  active: boolean;
}

interface PdsAccountRow {
  did: string;
  handle: string;
  signing_key_jwk: string;
  rotation_key_jwk: string | null;
  rev: string | null;
  commit_cid: string | null;
  head_seq: number;
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const bin = atob(padded);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function importP256SigningKey(jwk: JsonWebKey): Promise<P256PrivateKeyExportable> {
  // Keep Web Crypto's JWK validation (including permitted key usages).
  await crypto.subtle.importKey(
    "jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]
  );
  const { d } = jwk;
  if (!d) throw new Error("Missing P-256 private key");
  const scalar = base64UrlToBytes(d);
  try {
    const key = await P256PrivateKeyExportable.importRaw(scalar);
    const { x, y } = await key.exportPublicKey("jwk");
    if (x !== jwk.x || y !== jwk.y) throw new Error("P-256 public key mismatch");
    return key;
  } finally {
    scalar.fill(0);
  }
}

/**
 * Why the embedded account is deactivated: a transfer in that hasn't finished, the account having
 * moved to another PDS, or a plain deactivation (such as from the Bluesky app).
 */
export type EmbeddedPdsInactiveReason = "transfer" | "moved" | "deactivated";

/** Statements that record the embedded account as live or deactivated (for `db.batch`). */
export function embeddedPdsActivityStatements(
  state: "active" | EmbeddedPdsInactiveReason
): { sql: string; params: unknown[] }[] {
  const upsert = "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, NULL)";
  return state === "active"
    ? [
        { sql: upsert, params: ["pds:active", "true"] },
        { sql: "DELETE FROM kv_store WHERE key = 'pds:inactive_reason'", params: [] },
      ]
    : [
        { sql: upsert, params: ["pds:active", "false"] },
        { sql: "DELETE FROM kv_store WHERE key LIKE 'pds:plc-code:%'", params: [] },
        { sql: upsert, params: ["pds:inactive_reason", state] },
      ];
}

/** Null while the embedded account is live. */
export async function embeddedPdsInactiveReason(db: Database): Promise<EmbeddedPdsInactiveReason | null> {
  const rows = await db.query<{ key: string; value: string }>(
    "SELECT key, value FROM kv_store WHERE key IN ('pds:active', 'pds:inactive_reason')"
  );
  const values = new Map(rows.map((row) => [row.key, row.value]));
  if (values.get("pds:active") !== "false") return null;
  const reason = values.get("pds:inactive_reason");
  return reason === "moved" || reason === "deactivated" ? reason : "transfer";
}

export async function isEmbeddedPdsActive(db: Database): Promise<boolean> {
  return (await embeddedPdsInactiveReason(db)) === null;
}

/**
 * Whether the embedded PDS publishes to Bluesky itself, making Bluesky cross-posting redundant.
 * Not once its account is deactivated (such as after moving to another PDS).
 */
export async function embeddedPdsCarriesBluesky(db: Database, atprotoPdsEnabled: boolean): Promise<boolean> {
  return atprotoPdsEnabled && (await isEmbeddedPdsActive(db));
}

export async function ensurePdsAccount(
  db: Database,
  site: SiteSettings,
  fallbackOrigin: string
): Promise<PdsAccount> {
  const desiredHandle = resolvePdsHandle(site, fallbackOrigin) || new URL(site.url || fallbackOrigin).hostname.toLowerCase();
  const desiredDid = resolvePdsDid(site, fallbackOrigin) || `did:web:${desiredHandle}`;

  const existing = await db.first<PdsAccountRow>("SELECT * FROM pds_account WHERE id = 1");
  const active = await isEmbeddedPdsActive(db);
  if (existing) {
    // Sync handle/did if site config changed
    const did = site.pdsConfig.did?.trim() || existing.did;
    const handle = site.pdsConfig.handle?.trim()?.toLowerCase() || existing.handle;
    if (did !== existing.did || handle !== existing.handle) {
      await db.execute(
        "UPDATE pds_account SET did = ?, handle = ?, updated_at = ? WHERE id = 1",
        [did, handle, new Date().toISOString()]
      );
    }
    return {
      did,
      handle,
      signingKeyJwk: JSON.parse(existing.signing_key_jwk) as JsonWebKey,
      rotationKeyJwk: existing.rotation_key_jwk
        ? (JSON.parse(existing.rotation_key_jwk) as JsonWebKey)
        : null,
      rev: existing.rev,
      commitCid: existing.commit_cid,
      headSeq: Number(existing.head_seq ?? 0),
      active,
    };
  }

  const signingKey = await P256PrivateKeyExportable.createKeypair();
  const rotationKey = await P256PrivateKeyExportable.createKeypair();
  const signingJwk = await signingKey.exportPrivateKey("jwk");
  const rotationJwk = await rotationKey.exportPrivateKey("jwk");
  const now = new Date().toISOString();

  await db.execute(
    `INSERT INTO pds_account (id, did, handle, signing_key_jwk, rotation_key_jwk, head_seq, created_at, updated_at)
     VALUES (1, ?, ?, ?, ?, 0, ?, ?)`,
    [desiredDid, desiredHandle, JSON.stringify(signingJwk), JSON.stringify(rotationJwk), now, now]
  );

  return {
    did: desiredDid,
    handle: desiredHandle,
    signingKeyJwk: signingJwk,
    rotationKeyJwk: rotationJwk,
    rev: null,
    commitCid: null,
    headSeq: 0,
    active,
  };
}

export async function buildDidDocument(
  account: PdsAccount,
  serviceOrigin: string
): Promise<Record<string, unknown>> {
  const key = await importP256SigningKey(account.signingKeyJwk);
  const publicKeyMultibase = await key.exportPublicKey("multikey");

  return {
    "@context": [
      "https://www.w3.org/ns/did/v1",
      "https://w3id.org/security/multikey/v1",
    ],
    id: account.did,
    alsoKnownAs: [`at://${account.handle}`],
    verificationMethod: [
      {
        id: `${account.did}#atproto`,
        type: "Multikey",
        controller: account.did,
        publicKeyMultibase,
      },
    ],
    service: [
      {
        id: "#atproto_pds",
        type: "AtprotoPersonalDataServer",
        serviceEndpoint: serviceOrigin.replace(/\/+$/, ""),
      },
    ],
  };
}

export async function signEs256Jwt(
  jwk: JsonWebKey,
  payload: Record<string, unknown>,
  headerExtra: Record<string, unknown> = {}
): Promise<string> {
  const key = await importP256SigningKey(jwk);
  const header = { alg: "ES256", typ: "JWT", ...headerExtra };
  const enc = new TextEncoder();
  const h = bytesToBase64Url(enc.encode(JSON.stringify(header)));
  const p = bytesToBase64Url(enc.encode(JSON.stringify(payload)));
  const signingInput = `${h}.${p}`;
  const sig = await key.sign(enc.encode(signingInput));
  return `${signingInput}.${bytesToBase64Url(sig)}`;
}

export async function verifyEs256Jwt(
  jwk: JsonWebKey,
  token: string
): Promise<Record<string, unknown> | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    const header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(h))) as { alg?: string };
    if (header.alg !== "ES256") return null;
    const { d: _d, key_ops: _ops, ...pubJwk } = jwk;
    const key = await crypto.subtle.importKey(
      "jwk",
      { ...pubJwk, ext: true, key_ops: ["verify"] },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      base64UrlToBytes(s),
      new TextEncoder().encode(`${h}.${p}`)
    );
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(p))) as Record<string, unknown>;
    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export async function computeJwkThumbprint(jwk: JsonWebKey): Promise<string> {
  // RFC 7638 canonical thumbprint for EC keys (crv, kty, x, y sorted lexicographically)
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return bytesToBase64Url(new Uint8Array(digest));
}

const DPOP_MAX_CLOCK_SKEW_SEC = 300;

export async function verifyDpopProof(
  proofJwt: string,
  expectedMethod: string,
  expectedUrl: string,
  options: { accessToken?: string } = {}
): Promise<{ jkt: string; jti: string } | null> {
  try {
    const parts = proofJwt.split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    const header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(h))) as {
      typ?: string;
      alg?: string;
      jwk?: JsonWebKey;
    };
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(p))) as {
      htm?: string;
      htu?: string;
      iat?: number;
      jti?: string;
      ath?: string;
    };

    if (header.alg !== "ES256" || !header.jwk) return null;
    if (header.jwk.kty !== "EC" || header.jwk.crv !== "P-256" || !header.jwk.x || !header.jwk.y) {
      return null;
    }
    // RFC 9449 §4.2: embedded JWK must never include a private key component
    if (header.jwk.d) return null;
    if (header.typ && header.typ.toLowerCase() !== "dpop+jwt") return null;

    if (typeof payload.jti !== "string" || payload.jti.length === 0 || payload.jti.length > 256) {
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) return null;
    if (Math.abs(nowSec - payload.iat) > DPOP_MAX_CLOCK_SKEW_SEC) {
      return null;
    }

    const { key_ops: _ops, ...pubJwk } = header.jwk;
    const key = await crypto.subtle.importKey(
      "jwk",
      { ...pubJwk, ext: true, key_ops: ["verify"] },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      base64UrlToBytes(s),
      new TextEncoder().encode(`${h}.${p}`)
    );
    if (!ok) return null;

    if ((payload.htm ?? "").toUpperCase() !== expectedMethod.toUpperCase()) return null;
    const normExpected = new URL(expectedUrl);
    normExpected.search = "";
    normExpected.hash = "";
    if (!payload.htu) return null;
    const normActual = new URL(payload.htu);
    normActual.search = "";
    normActual.hash = "";
    if (normActual.toString() !== normExpected.toString()) return null;

    if (options.accessToken !== undefined) {
      const expectedAth = await sha256Base64Url(options.accessToken);
      if (typeof payload.ath !== "string" || payload.ath !== expectedAth) {
        return null;
      }
    }

    const jkt = await computeJwkThumbprint(header.jwk);
    return { jkt, jti: payload.jti };
  } catch {
    return null;
  }
}
