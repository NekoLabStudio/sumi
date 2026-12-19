import type { AppContext } from "../core/context.js";
import { randomId } from "../auth/crypto.js";
import { getPostById } from "../db/posts.js";
import { SYNDICATE_POST_JOB, SYNDICATION_BUFFER_LINK_JOB } from "./jobs.js";

const active = "type = ? AND status IN ('pending','running') AND json_extract(payload_json, '$.postId') = ?";

export async function handlePostDelivery(c: AppContext): Promise<Response> {
  const { db } = c.get("runtime");
  const id = c.req.param("id")!;
  const post = await getPostById(db, id);
  if (!post || post.status !== "published") return c.json({ error: "not_found" }, 404);
  const jobs = await db.query<{ target: string }>(
    "SELECT targets.value AS target FROM jobs, json_each(jobs.payload_json, '$.targets') targets WHERE jobs." + active,
    [SYNDICATE_POST_JOB, id]
  );
  const pending = new Set(jobs.map(row => row.target));
  const checks = await db.query<{ bufferId: string }>(
    "SELECT json_extract(payload_json, '$.bufferPostId') AS bufferId FROM jobs WHERE " + active,
    [SYNDICATION_BUFFER_LINK_JOB, id]
  );
  const targets = new Set([...Object.keys(post.syndication), ...pending]);
  const deliveries = [...targets].map(target => {
    const entry = post.syndication[target];
    const checking = checks.some(check => check.bufferId === entry?.id);
    const status = entry?.status === "published" ?
      (entry.awaitingDelivery ? (checking || pending.has(target) ? "pending" : "unknown") : "published") :
      pending.has(target) ? "pending" : entry?.status ?? "unknown";
    return { target, status, url: entry?.url };
  });
  return c.json({ deliveries }, 200, { "Cache-Control": "no-store" });
}

// Unlike Share Now, retries are limited to a single recorded failure.
// Check the current outcome and enqueue in one statement so two windows
// cannot both retry or race an automatic retry.
export async function handleRetryDelivery(c: AppContext): Promise<Response> {
  const { db, alarms } = c.get("runtime");
  const id = c.req.param("id")!;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const target = body?.target;
  if (typeof target !== "string" || !target.trim()) return c.json({ error: "invalid_request" }, 400);
  const now = new Date().toISOString();
  const inserted = await db.execute(
    "INSERT INTO jobs (id,type,payload_json,status,attempts,max_attempts,run_at,created_at,updated_at) " +
    "SELECT ?,?,?,'pending',0,4,?,?,? WHERE EXISTS (" +
    "SELECT 1 FROM posts WHERE id = ? AND status = 'published' AND json_extract(syndication_json, ?) IN ('failed','skipped')) " +
    "AND NOT EXISTS (SELECT 1 FROM jobs WHERE " + active +
    " AND EXISTS (SELECT 1 FROM json_each(jobs.payload_json, '$.targets') WHERE value = ?))",
    [randomId(), SYNDICATE_POST_JOB, JSON.stringify({ postId: id, targets: [target], retrySkipped: true }),
      now, now, now, id, "$." + JSON.stringify(target) + ".status", SYNDICATE_POST_JOB, id, target]
  );
  if (!inserted.changes) return c.json({ error: "not_retryable" }, 409);
  await alarms.schedule(Date.now());
  return c.json({ queued: true }, 202);
}
