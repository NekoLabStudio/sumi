import { exportJwk, generateCryptoKeyPair, importJwk } from "@fedify/fedify";
import type { Database } from "../ports/index.js";

interface KeyRow {
  actor_handle: string;
  key_type: string;
  public_jwk: string;
  private_jwk: string;
}

const KEY_TYPES = ["RSASSA-PKCS1-v1_5", "Ed25519"] as const;

export async function ensureActorKeyPairs(
  db: Database,
  actorHandle: string
): Promise<CryptoKeyPair[]> {
  const rows = await db.query<KeyRow>(
    "SELECT actor_handle, key_type, public_jwk, private_jwk FROM activitypub_keys WHERE actor_handle = ?",
    [actorHandle]
  );

  const byType = new Map<string, KeyRow>();
  for (const row of rows) {
    byType.set(row.key_type, row);
  }

  const pairs: CryptoKeyPair[] = [];
  for (const keyType of KEY_TYPES) {
    const existing = byType.get(keyType);
    if (existing) {
      const publicKey = await importJwk(JSON.parse(existing.public_jwk) as JsonWebKey, "public");
      const privateKey = await importJwk(JSON.parse(existing.private_jwk) as JsonWebKey, "private");
      pairs.push({ publicKey, privateKey });
      continue;
    }

    const generated = await generateCryptoKeyPair(keyType);
    const publicJwk = await exportJwk(generated.publicKey);
    const privateJwk = await exportJwk(generated.privateKey);
    await db.execute(
      `INSERT OR REPLACE INTO activitypub_keys (actor_handle, key_type, public_jwk, private_jwk, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        actorHandle,
        keyType,
        JSON.stringify(publicJwk),
        JSON.stringify(privateJwk),
        new Date().toISOString(),
      ]
    );
    pairs.push(generated);
  }

  return pairs;
}
