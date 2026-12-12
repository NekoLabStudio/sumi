import type { Database, DatabaseStatementResult } from "../../ports/index.js";

function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof Uint8Array) {
    // SqlStorage expects ArrayBuffer for BLOB columns
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return value;
}

function normalizeRow<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof ArrayBuffer) {
      out[key] = new Uint8Array(value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

export class DurableObjectSqlDatabase implements Database {
  constructor(private readonly storage: DurableObjectStorage) {}

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const cursor = this.storage.sql.exec(sql, ...params.map(normalizeParam));
    return cursor.toArray().map((row) => normalizeRow<T>(row as Record<string, unknown>));
  }

  async first<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }

  async execute(sql: string, params: unknown[] = []): Promise<DatabaseStatementResult> {
    const cursor = this.storage.sql.exec(sql, ...params.map(normalizeParam));
    // Consume cursor so rowsWritten is finalised
    cursor.toArray();
    const changesRow = this.storage.sql.exec("SELECT changes() AS changes, last_insert_rowid() AS id").one() as {
      changes?: number;
      id?: number;
    };
    return {
      changes: Number(changesRow?.changes ?? cursor.rowsWritten ?? 0),
      lastInsertRowid: changesRow?.id !== undefined ? Number(changesRow.id) : undefined,
    };
  }

  async batch(statements: { sql: string; params?: unknown[] }[]): Promise<void> {
    this.storage.transactionSync(() => {
      for (const stmt of statements) {
        const cursor = this.storage.sql.exec(stmt.sql, ...(stmt.params ?? []).map(normalizeParam));
        cursor.toArray();
      }
    });
  }
}
