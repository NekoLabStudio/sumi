import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database, DatabaseStatementResult } from "../../ports/index.js";

interface RawStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint };
}

interface RawDatabase {
  exec(sql: string): void;
  prepare(sql: string): RawStatement;
  close(): void;
}

function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value;
}

function normalizeRow(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== "object") return {};
  const source = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value instanceof Uint8Array) {
      out[key] = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else if (typeof value === "bigint") {
      out[key] = Number(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

async function openRawDatabase(path: string): Promise<RawDatabase> {
  if (path !== ":memory:") {
    // The database holds signing keys and service credentials: keep a new data directory owner-only
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  if (isBun) {
    const bunSqliteSpecifier = "bun:sqlite";
    const mod = (await import(/* @vite-ignore */ bunSqliteSpecifier)) as {
      Database: new (filename: string, options?: { create?: boolean }) => {
        exec(sql: string): void;
        query(sql: string): RawStatement;
        close(): void;
      };
    };
    const db = new mod.Database(path, { create: true });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => db.query(sql),
      close: () => db.close(),
    };
  }

  const nodeSqliteSpecifier = "node:sqlite";
  const mod = (await import(/* @vite-ignore */ nodeSqliteSpecifier)) as {
    DatabaseSync: new (location: string) => RawDatabase;
  };
  const db = new mod.DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  return db;
}

export class LocalSqliteDatabase implements Database {
  private readonly raw: RawDatabase;
  private closed = false;

  private constructor(raw: RawDatabase) {
    this.raw = raw;
  }

  static async open(path: string): Promise<LocalSqliteDatabase> {
    const raw = await openRawDatabase(path);
    return new LocalSqliteDatabase(raw);
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const stmt = this.raw.prepare(sql);
    const rows = stmt.all(...params.map(normalizeParam));
    return rows.map((row) => normalizeRow(row) as T);
  }

  async first<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    const stmt = this.raw.prepare(sql);
    const row = stmt.get(...params.map(normalizeParam));
    if (row === undefined || row === null) return null;
    return normalizeRow(row) as T;
  }

  async execute(sql: string, params: unknown[] = []): Promise<DatabaseStatementResult> {
    const stmt = this.raw.prepare(sql);
    const result = stmt.run(...params.map(normalizeParam));
    return {
      changes: Number(result?.changes ?? 0),
      lastInsertRowid: result?.lastInsertRowid !== undefined ? Number(result.lastInsertRowid) : undefined,
    };
  }

  async batch(statements: { sql: string; params?: unknown[] }[]): Promise<void> {
    if (statements.length === 0) return;
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      for (const item of statements) {
        const stmt = this.raw.prepare(item.sql);
        stmt.run(...(item.params ?? []).map(normalizeParam));
      }
      this.raw.exec("COMMIT");
    } catch (error) {
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.raw.close();
  }
}
