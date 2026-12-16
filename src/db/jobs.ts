import type { AlarmScheduler, Database } from "../ports/index.js";
import { randomId } from "../auth/crypto.js";

export type JobStatus = "pending" | "running" | "completed" | "failed";

export interface JobRecord {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  runAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface JobRow {
  id: string;
  type: string;
  payload_json: string;
  status: string;
  attempts: number;
  max_attempts: number;
  run_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function rowToJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    type: row.type,
    payload: JSON.parse(row.payload_json || "{}") as Record<string, unknown>,
    status: row.status as JobStatus,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    runAt: row.run_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function enqueueJob(
  db: Database,
  type: string,
  payload: Record<string, unknown>,
  options: { runAt?: string; maxAttempts?: number; alarms?: AlarmScheduler } = {}
): Promise<JobRecord> {
  const id = randomId();
  const now = new Date().toISOString();
  const runAt = options.runAt ?? now;
  const maxAttempts = options.maxAttempts ?? 5;

  await db.execute(
    `INSERT INTO jobs (id, type, payload_json, status, attempts, max_attempts, run_at, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    [id, type, JSON.stringify(payload), maxAttempts, runAt, now, now]
  );

  if (options.alarms) {
    const runAtMs = Date.parse(runAt);
    await options.alarms.schedule(Number.isFinite(runAtMs) ? runAtMs : Date.now());
  }

  return {
    id,
    type,
    payload,
    status: "pending",
    attempts: 0,
    maxAttempts,
    runAt,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
}

export async function fetchDueJobs(db: Database, limit = 20, nowIso = new Date().toISOString()): Promise<JobRecord[]> {
  // Recover any jobs left in 'running' state after an abrupt crash (> 10 minutes stale)
  const staleCutoff = new Date((Date.parse(nowIso) || Date.now()) - 10 * 60 * 1000).toISOString();
  await db.execute(
    "UPDATE jobs SET status = 'pending', updated_at = ? WHERE status = 'running' AND updated_at <= ?",
    [nowIso, staleCutoff]
  );
  const rows = await db.query<JobRow>(
    "SELECT * FROM jobs WHERE status = 'pending' AND run_at <= ? ORDER BY run_at ASC LIMIT ?",
    [nowIso, limit]
  );
  return rows.map(rowToJob);
}

export async function claimJob(db: Database, id: string, nowIso = new Date().toISOString()): Promise<boolean> {
  const res = await db.execute(
    "UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'",
    [nowIso, id]
  );
  return res.changes === 1;
}

export async function nextPendingJobTime(db: Database): Promise<number | null> {
  const row = await db.first<{ run_at: string }>(
    "SELECT run_at FROM jobs WHERE status = 'pending' ORDER BY run_at ASC LIMIT 1"
  );
  if (!row?.run_at) return null;
  const ms = Date.parse(row.run_at);
  return Number.isFinite(ms) ? ms : null;
}

export async function listRecentJobs(db: Database, limit = 50): Promise<JobRecord[]> {
  const rows = await db.query<JobRow>(
    "SELECT * FROM jobs ORDER BY updated_at DESC LIMIT ?",
    [limit]
  );
  return rows.map(rowToJob);
}

export async function markJobCompleted(db: Database, id: string): Promise<void> {
  const now = new Date().toISOString();
  await db.execute(
    "UPDATE jobs SET status = 'completed', attempts = attempts + 1, updated_at = ? WHERE id = ?",
    [now, id]
  );
}

export async function markJobFailed(db: Database, job: JobRecord, error: string): Promise<void> {
  const now = new Date();
  const nextAttempts = job.attempts + 1;
  const exhausted = nextAttempts >= job.maxAttempts;
  const backoffMs = Math.min(60 * 60 * 1000, Math.pow(2, nextAttempts) * 60 * 1000);
  const nextRunAt = new Date(now.getTime() + backoffMs).toISOString();

  await db.execute(
    `UPDATE jobs
     SET status = ?, attempts = ?, run_at = ?, last_error = ?, updated_at = ?
     WHERE id = ?`,
    [exhausted ? "failed" : "pending", nextAttempts, nextRunAt, error, now.toISOString(), job.id]
  );
}
