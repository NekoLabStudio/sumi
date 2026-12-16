import type { Database } from "../ports/index.js";
import { randomId } from "../auth/crypto.js";
import { safeHttpUrl } from "../content/safe-html.js";

export type FollowingKind = "activitypub" | "atproto" | "rss";
export type FollowingRole = "standalone" | "lens_only";
export type FollowingStatus = "active" | "pending" | "accepted" | "rejected";
export type FollowingSource = "api" | "bluesky-migration" | "mastodon-migration";

export interface FollowingRecord {
  id: string;
  kind: FollowingKind;
  role: FollowingRole;
  targetId: string;
  handle: string | null;
  displayName: string | null;
  profileUrl: string | null;
  siteUrl: string | null;
  feedUrl: string | null;
  inboxUri: string | null;
  activityId: string | null;
  rkey: string | null;
  status: FollowingStatus;
  source: FollowingSource;
  importDecision?: string;
  inBlogroll: boolean;
  createdAt: string;
  updatedAt: string;
}

interface FollowingRow {
  id: string;
  kind: string;
  role?: string;
  target_id: string;
  handle: string | null;
  display_name: string | null;
  profile_url: string | null;
  site_url: string | null;
  feed_url: string | null;
  inbox_uri: string | null;
  activity_id: string | null;
  rkey: string | null;
  status: string;
  source: string;
  import_decision?: string | null;
  in_blogroll?: number | null;
  created_at: string;
  updated_at: string;
}

function rowToFollowing(row: FollowingRow): FollowingRecord {
  const kind: FollowingKind =
    row.kind === "atproto" ? "atproto" : row.kind === "rss" ? "rss" : "activitypub";
  const role: FollowingRole = row.role === "lens_only" ? "lens_only" : "standalone";
  return {
    id: row.id,
    kind,
    role,
    targetId: row.target_id,
    handle: row.handle,
    displayName: row.display_name,
    profileUrl: row.profile_url,
    siteUrl: row.site_url,
    feedUrl: row.feed_url,
    inboxUri: row.inbox_uri,
    activityId: row.activity_id,
    rkey: row.rkey,
    status: (row.status as FollowingStatus) || "active",
    source: (row.source as FollowingSource) || "api",
    importDecision: row.import_decision ?? "pending",
    inBlogroll: role !== "lens_only" && Boolean(row.in_blogroll),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function normalizeMatchUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${host}${path === "/" ? "" : path}`;
  } catch {
    return null;
  }
}

export interface UpsertFollowingInput {
  kind: FollowingKind;
  role?: FollowingRole;
  targetId: string;
  handle?: string | null;
  displayName?: string | null;
  profileUrl?: string | null;
  siteUrl?: string | null;
  feedUrl?: string | null;
  inboxUri?: string | null;
  activityId?: string | null;
  rkey?: string | null;
  status?: FollowingStatus;
  source?: FollowingSource;
  createdAt?: string;
}

/**
 * Profile, site, feed and inbox addresses come from remote documents and are
 * shown as links, so anything that isn't a plain web address is dropped.
 */
function withWebUrlsOnly<T extends { profileUrl?: string | null; siteUrl?: string | null; feedUrl?: string | null; inboxUri?: string | null }>(
  input: T
): T {
  const clean = (value: string | null | undefined) => (value === undefined ? undefined : safeHttpUrl(value));
  return {
    ...input,
    profileUrl: clean(input.profileUrl),
    siteUrl: clean(input.siteUrl),
    feedUrl: clean(input.feedUrl),
    inboxUri: clean(input.inboxUri),
  };
}

export async function upsertFollowing(
  db: Database,
  rawInput: UpsertFollowingInput
): Promise<{ record: FollowingRecord; created: boolean }> {
  const input = withWebUrlsOnly(rawInput);
  const existing = await getFollowingByTarget(db, input.kind, input.targetId);
  const now = new Date().toISOString();

  if (existing) {
    const nextRole = input.role ?? existing.role;
    const nextInBlogroll = nextRole === "lens_only" ? 0 : existing.inBlogroll ? 1 : 0;
    await db.execute(
      `UPDATE following SET
        role = COALESCE(?, role),
        handle = COALESCE(?, handle),
        display_name = COALESCE(?, display_name),
        profile_url = COALESCE(?, profile_url),
        site_url = COALESCE(?, site_url),
        feed_url = COALESCE(?, feed_url),
        inbox_uri = COALESCE(?, inbox_uri),
        activity_id = COALESCE(?, activity_id),
        rkey = COALESCE(?, rkey),
        status = COALESCE(?, status),
        in_blogroll = ?,
        updated_at = ?
       WHERE id = ?`,
      [
        input.role ?? null,
        input.handle ?? null,
        input.displayName ?? null,
        input.profileUrl ?? null,
        input.siteUrl ?? null,
        input.feedUrl ?? null,
        input.inboxUri ?? null,
        input.activityId ?? null,
        input.rkey ?? null,
        input.status ?? null,
        nextInBlogroll,
        now,
        existing.id,
      ]
    );
    const updated = await getFollowingById(db, existing.id);
    return { record: updated ?? existing, created: false };
  }

  const id = randomId();
  const createdAt = input.createdAt ?? now;
  const role: FollowingRole = input.role ?? "standalone";
  const status: FollowingStatus =
    input.status ?? (input.kind === "activitypub" ? "pending" : "active");
  const source: FollowingSource = input.source ?? "api";

  await db.execute(
    `INSERT INTO following (
      id, kind, role, target_id, handle, display_name, profile_url, site_url, feed_url,
      inbox_uri, activity_id, rkey, status, source, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.kind,
      role,
      input.targetId,
      input.handle ?? null,
      input.displayName ?? null,
      input.profileUrl ?? null,
      input.siteUrl ?? null,
      input.feedUrl ?? null,
      input.inboxUri ?? null,
      input.activityId ?? null,
      input.rkey ?? null,
      status,
      source,
      createdAt,
      now,
    ]
  );

  const created = await getFollowingById(db, id);
  return { record: created!, created: true };
}

export async function getFollowingById(db: Database, id: string): Promise<FollowingRecord | null> {
  const row = await db.first<FollowingRow>("SELECT * FROM following WHERE id = ?", [id]);
  return row ? rowToFollowing(row) : null;
}

export async function getFollowingByTarget(
  db: Database,
  kind: FollowingKind,
  targetId: string
): Promise<FollowingRecord | null> {
  const row = await db.first<FollowingRow>(
    "SELECT * FROM following WHERE kind = ? AND target_id = ?",
    [kind, targetId]
  );
  return row ? rowToFollowing(row) : null;
}

export async function listFollowing(
  db: Database,
  options: {
    kind?: FollowingKind;
    role?: FollowingRole;
    since?: string;
    includeRejected?: boolean;
  } = {}
): Promise<FollowingRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (options.kind) {
    clauses.push("kind = ?");
    params.push(options.kind);
  }
  if (options.role) {
    clauses.push("role = ?");
    params.push(options.role);
  }
  if (options.since) {
    clauses.push("updated_at > ?");
    params.push(options.since);
  }
  if (options.includeRejected === false) {
    clauses.push("status != 'rejected'");
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = await db.query<FollowingRow>(
    `SELECT * FROM following ${where} ORDER BY created_at DESC`,
    params
  );
  return rows.map(rowToFollowing);
}

export async function findFollowingByUrl(db: Database, rawUrl: string): Promise<FollowingRecord[]> {
  const norm = normalizeMatchUrl(rawUrl);
  if (!norm) return [];
  const all = await listFollowing(db);
  return all.filter((item) => {
    const candidates = [item.siteUrl, item.feedUrl, item.profileUrl, item.targetId];
    return candidates.some((c) => normalizeMatchUrl(c) === norm);
  });
}

export async function updateFollowingStatus(
  db: Database,
  kind: FollowingKind,
  targetId: string,
  status: FollowingStatus
): Promise<void> {
  await db.execute(
    "UPDATE following SET status = ?, updated_at = ? WHERE kind = ? AND target_id = ?",
    [status, new Date().toISOString(), kind, targetId]
  );
}

export async function renameFollowing(db: Database, id: string, displayName: string): Promise<FollowingRecord | null> {
  await db.execute(
    "UPDATE following SET display_name = ?, updated_at = ? WHERE id = ?",
    [displayName, new Date().toISOString(), id]
  );
  return getFollowingById(db, id);
}

export async function setFollowingBlogroll(
  db: Database,
  id: string,
  inBlogroll: boolean
): Promise<FollowingRecord | null> {
  const existing = await getFollowingById(db, id);
  if (!existing) return null;
  const effective = existing.role === "lens_only" ? false : Boolean(inBlogroll);
  await db.execute(
    "UPDATE following SET in_blogroll = ?, updated_at = ? WHERE id = ?",
    [effective ? 1 : 0, new Date().toISOString(), id]
  );
  return getFollowingById(db, id);
}

export async function listBlogrollFollowing(db: Database): Promise<FollowingRecord[]> {
  const rows = await db.query<FollowingRow>(
    `SELECT * FROM following
     WHERE role != 'lens_only'
       AND in_blogroll = 1
       AND (feed_url IS NOT NULL OR site_url IS NOT NULL)
     ORDER BY LOWER(COALESCE(display_name, handle, site_url, feed_url, target_id)) ASC`
  );
  return rows.map(rowToFollowing);
}

export async function hasBlogrollFollowing(db: Database): Promise<boolean> {
  const row = await db.first<{ found: number }>(
    `SELECT 1 AS found FROM following
     WHERE role != 'lens_only'
       AND in_blogroll = 1
       AND (feed_url IS NOT NULL OR site_url IS NOT NULL)
     LIMIT 1`
  );
  return Boolean(row);
}

export async function updateFollowingStatusByActivityId(
  db: Database,
  activityId: string,
  status: FollowingStatus,
  expectedTargetId?: string
): Promise<boolean> {
  const result = await db.execute(
    `UPDATE following SET status = ?, updated_at = ?
     WHERE kind = 'activitypub' AND activity_id = ? AND (? IS NULL OR target_id = ?)`,
    [status, new Date().toISOString(), activityId, expectedTargetId ?? null, expectedTargetId ?? null]
  );
  return result.changes > 0;
}

export async function deleteFollowingById(db: Database, id: string): Promise<void> {
  await db.execute("DELETE FROM following WHERE id = ?", [id]);
}

export async function updateFollowingMovedTarget(
  db: Database,
  id: string,
  next: {
    targetId: string;
    handle: string | null;
    displayName: string | null;
    profileUrl: string | null;
    siteUrl: string | null;
    feedUrl: string | null;
    inboxUri: string | null;
    activityId: string | null;
    status: FollowingStatus;
  }
): Promise<FollowingRecord | null> {
  next = withWebUrlsOnly(next);
  const now = new Date().toISOString();
  await db.execute(
    `UPDATE following SET
      target_id = ?,
      handle = ?,
      display_name = COALESCE(?, display_name),
      profile_url = ?,
      site_url = ?,
      feed_url = ?,
      inbox_uri = ?,
      activity_id = ?,
      status = ?,
      updated_at = ?
     WHERE id = ?`,
    [
      next.targetId,
      next.handle,
      next.displayName,
      next.profileUrl,
      next.siteUrl,
      next.feedUrl,
      next.inboxUri,
      next.activityId,
      next.status,
      now,
      id,
    ]
  );
  return getFollowingById(db, id);
}

// The public network excludes outgoing requests that have not been accepted.
const publicFollowing = "kind = 'activitypub' AND role = 'standalone' AND status IN ('accepted', 'active')";

export async function listPublicFollowing(db: Database, limit: number, offset: number): Promise<string[]> {
  const rows = await db.query<{ target_id: string }>(
    `SELECT target_id FROM following WHERE ${publicFollowing} ORDER BY created_at DESC, target_id LIMIT ? OFFSET ?`,
    [limit, offset]
  );
  return rows.map(row => row.target_id);
}

export async function countPublicFollowing(db: Database): Promise<number> {
  const row = await db.first<{ total: number }>(`SELECT COUNT(*) AS total FROM following WHERE ${publicFollowing}`);
  return Number(row?.total ?? 0);
}
