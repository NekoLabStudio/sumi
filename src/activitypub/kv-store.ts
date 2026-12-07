import type { KvKey, KvStore, KvStoreListEntry, KvStoreSetOptions } from "@fedify/fedify";
import type { Database } from "../ports/index.js";

function encodeKey(key: KvKey): string {
  return JSON.stringify(key);
}

function decodeKey(raw: string): KvKey {
  return JSON.parse(raw) as KvKey;
}

function durationToMs(ttl?: KvStoreSetOptions["ttl"]): number | null {
  if (!ttl) return null;
  try {
    if (typeof ttl.total === "function") {
      return Math.max(0, Math.round(ttl.total({ unit: "millisecond" })));
    }
  } catch {
    // Fallback for durations with calendar units (days/hours/minutes/seconds)
  }
  const days = ttl.days ?? 0;
  const hours = ttl.hours ?? 0;
  const minutes = ttl.minutes ?? 0;
  const seconds = ttl.seconds ?? 0;
  const ms = ttl.milliseconds ?? 0;
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

export class SqliteKvStore implements KvStore {
  constructor(private readonly db: Database) {}

  async get<T = unknown>(key: KvKey): Promise<T | undefined> {
    const encoded = encodeKey(key);
    const row = await this.db.first<{ value: string; expires_at: number | null }>(
      "SELECT value, expires_at FROM kv_store WHERE key = ?",
      [encoded]
    );
    if (!row) return undefined;
    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      await this.db.execute("DELETE FROM kv_store WHERE key = ?", [encoded]);
      return undefined;
    }
    return JSON.parse(row.value) as T;
  }

  async set(key: KvKey, value: unknown, options?: KvStoreSetOptions): Promise<void> {
    const encoded = encodeKey(key);
    const ttlMs = durationToMs(options?.ttl);
    const expiresAt = ttlMs !== null ? Date.now() + ttlMs : null;
    await this.db.execute(
      `INSERT INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      [encoded, JSON.stringify(value), expiresAt]
    );
  }

  async delete(key: KvKey): Promise<void> {
    await this.db.execute("DELETE FROM kv_store WHERE key = ?", [encodeKey(key)]);
  }

  async cas(
    key: KvKey,
    expectedValue: unknown,
    newValue: unknown,
    options?: KvStoreSetOptions
  ): Promise<boolean> {
    const encoded = encodeKey(key);
    const now = Date.now();
    const ttlMs = durationToMs(options?.ttl);
    const expiresAt = ttlMs !== null ? now + ttlMs : null;
    const serializedNew = JSON.stringify(newValue);

    await this.db.execute(
      "DELETE FROM kv_store WHERE key = ? AND expires_at IS NOT NULL AND expires_at <= ?",
      [encoded, now]
    );

    if (expectedValue === undefined) {
      const res = await this.db.execute(
        "INSERT OR IGNORE INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)",
        [encoded, serializedNew, expiresAt]
      );
      return res.changes === 1;
    }

    const serializedExpected = JSON.stringify(expectedValue);
    const res = await this.db.execute(
      `UPDATE kv_store SET value = ?, expires_at = ?
       WHERE key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [serializedNew, expiresAt, encoded, serializedExpected, now]
    );
    return res.changes === 1;
  }

  async *list(prefix?: KvKey): AsyncIterable<KvStoreListEntry> {
    const now = Date.now();
    const rows = await this.db.query<{ key: string; value: string; expires_at: number | null }>(
      "SELECT key, value, expires_at FROM kv_store WHERE expires_at IS NULL OR expires_at > ?",
      [now]
    );
    for (const row of rows) {
      let decoded: KvKey;
      try {
        decoded = decodeKey(row.key);
      } catch {
        continue;
      }
      if (prefix && prefix.length > 0) {
        if (decoded.length < prefix.length) continue;
        let match = true;
        for (let i = 0; i < prefix.length; i++) {
          if (decoded[i] !== prefix[i]) {
            match = false;
            break;
          }
        }
        if (!match) continue;
      }
      yield {
        key: decoded,
        value: JSON.parse(row.value),
      };
    }
  }
}
