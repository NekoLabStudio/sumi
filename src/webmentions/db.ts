import type { Database } from "../ports/index.js";
import { randomId } from "../auth/crypto.js";
import { normalizeIsoDate, safeHttpUrl } from "../content/safe-html.js";

export type WebmentionKind = "reply" | "like" | "repost" | "bookmark" | "mention";
export type WebmentionStatus = "approved" | "pending" | "rejected";

export interface WebmentionRecord {
  id: string;
  postId: string | null;
  targetUrl: string;
  sourceUrl: string;
  remoteObjectUri: string | null;
  parentSourceUrl: string | null;
  sourceProvider: string | null;
  kind: WebmentionKind;
  authorName: string | null;
  authorUrl: string | null;
  authorPhoto: string | null;
  contentText: string | null;
  contentHtml: string | null;
  publishedAt: string | null;
  status: WebmentionStatus;
  createdAt: string;
  updatedAt: string;
}

interface WebmentionRow {
  id: string;
  post_id: string | null;
  target_url: string;
  source_url: string;
  remote_object_uri?: string | null;
  parent_source_url?: string | null;
  source_provider?: string | null;
  kind: string;
  author_name: string | null;
  author_url: string | null;
  author_photo: string | null;
  content_text: string | null;
  content_html: string | null;
  published_at: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

function rowToRecord(row: WebmentionRow): WebmentionRecord {
  return {
    id: row.id,
    postId: row.post_id,
    targetUrl: row.target_url,
    sourceUrl: row.source_url,
    remoteObjectUri: row.remote_object_uri ?? null,
    parentSourceUrl: row.parent_source_url ?? null,
    sourceProvider: row.source_provider ?? null,
    kind: row.kind as WebmentionKind,
    authorName: row.author_name,
    authorUrl: row.author_url,
    authorPhoto: row.author_photo,
    contentText: row.content_text,
    contentHtml: row.content_html,
    publishedAt: row.published_at,
    status: row.status as WebmentionStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function upsertWebmention(
  db: Database,
  input: {
    postId?: string | null;
    targetUrl: string;
    sourceUrl: string;
    remoteObjectUri?: string | null;
    parentSourceUrl?: string | null;
    sourceProvider?: string | null;
    kind: WebmentionKind;
    authorName?: string | null;
    authorUrl?: string | null;
    authorPhoto?: string | null;
    contentText?: string | null;
    contentHtml?: string | null;
    publishedAt?: string | null;
    status?: WebmentionStatus;
  }
): Promise<WebmentionRecord> {
  const existing = await db.first<WebmentionRow>(
    "SELECT * FROM webmentions WHERE target_url = ? AND source_url = ?",
    [input.targetUrl, input.sourceUrl]
  );
  const now = new Date().toISOString();
  const safeAuthorUrl = safeHttpUrl(input.authorUrl);
  const safeAuthorPhoto = safeHttpUrl(input.authorPhoto);
  const safeParentSourceUrl =
    input.parentSourceUrl !== undefined ? safeHttpUrl(input.parentSourceUrl) : undefined;
  const safeRemoteObjectUri =
    input.remoteObjectUri !== undefined ? safeHttpUrl(input.remoteObjectUri) : undefined;
  const safePublishedAt = normalizeIsoDate(input.publishedAt);

  if (existing) {
    await db.execute(
      `UPDATE webmentions
       SET post_id = ?, remote_object_uri = ?, parent_source_url = ?, source_provider = ?, kind = ?, author_name = ?, author_url = ?, author_photo = ?,
           content_text = ?, content_html = ?, published_at = ?, status = ?, updated_at = ?
       WHERE id = ?`,
      [
        input.postId ?? existing.post_id,
        safeRemoteObjectUri !== undefined ? safeRemoteObjectUri : (existing.remote_object_uri ?? null),
        safeParentSourceUrl !== undefined ? safeParentSourceUrl : (existing.parent_source_url ?? null),
        input.sourceProvider !== undefined ? input.sourceProvider : (existing.source_provider ?? null),
        input.kind,
        input.authorName ?? null,
        safeAuthorUrl,
        safeAuthorPhoto,
        input.contentText ?? null,
        input.contentHtml ?? null,
        safePublishedAt ?? existing.published_at,
        input.status ?? existing.status,
        now,
        existing.id,
      ]
    );
    const updated = await db.first<WebmentionRow>("SELECT * FROM webmentions WHERE id = ?", [existing.id]);
    return rowToRecord(updated!);
  }

  const id = randomId();
  await db.execute(
    `INSERT INTO webmentions (
      id, post_id, target_url, source_url, remote_object_uri, parent_source_url, source_provider, kind, author_name, author_url, author_photo,
      content_text, content_html, published_at, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.postId ?? null,
      input.targetUrl,
      input.sourceUrl,
      safeRemoteObjectUri ?? null,
      safeParentSourceUrl ?? null,
      input.sourceProvider ?? null,
      input.kind,
      input.authorName ?? null,
      safeAuthorUrl,
      safeAuthorPhoto,
      input.contentText ?? null,
      input.contentHtml ?? null,
      safePublishedAt ?? now,
      input.status ?? "approved",
      now,
      now,
    ]
  );
  const inserted = await db.first<WebmentionRow>("SELECT * FROM webmentions WHERE id = ?", [id]);
  return rowToRecord(inserted!);
}

/**
 * Safely reconciles synced replies for a single `(targetUrl, sourceProvider)` pair.
 * Only call this when the upstream API returned a clean 200 response for the full thread;
 * never call on network errors, 5xx or rate-limit responses so cached replies survive outages.
 */
export async function pruneMissingSyncedReplies(
  db: Database,
  targetUrl: string,
  sourceProvider: string,
  presentSourceUrls: Set<string>
): Promise<number> {
  const rows = await db.query<{ id: string; source_url: string }>(
    "SELECT id, source_url FROM webmentions WHERE target_url = ? AND source_provider = ?",
    [targetUrl, sourceProvider]
  );
  let pruned = 0;
  for (const row of rows) {
    if (!presentSourceUrls.has(row.source_url)) {
      await db.execute("DELETE FROM webmentions WHERE id = ?", [row.id]);
      pruned += 1;
    }
  }
  return pruned;
}

export async function deleteWebmentionByPair(
  db: Database,
  targetUrl: string,
  sourceUrl: string
): Promise<void> {
  await db.execute("DELETE FROM webmentions WHERE target_url = ? AND source_url = ?", [targetUrl, sourceUrl]);
}

// Sync keeps a row per target for pruning and moderation. A conversation
// fetched from both the post and a sent reply can contain the same status.
function uniqueSocialReplies(items: WebmentionRecord[]): WebmentionRecord[] {
  const sources = new Set(items.map((item) => item.sourceUrl));
  const result: WebmentionRecord[] = [];
  const bySource = new Map<string, number>();
  for (const item of items) {
    if (item.kind !== "reply" || !item.sourceProvider || !item.sourceUrl) {
      result.push(item);
      continue;
    }
    const index = bySource.get(item.sourceUrl);
    if (index === undefined) {
      bySource.set(item.sourceUrl, result.length);
      result.push(item);
    } else if (!sources.has(result[index]!.parentSourceUrl ?? "") && sources.has(item.parentSourceUrl ?? "")) {
      result[index] = { ...result[index]!, parentSourceUrl: item.parentSourceUrl };
    }
  }
  return result;
}

// Mastodon and Pixelfed can point at an owner status omitted from the
// incoming list. Bridge that gap using the sent reply's in-reply-to URL.
export async function listInboxThreads(db: Database, status?: WebmentionStatus): Promise<WebmentionRecord[]> {
  const rows = await db.query<WebmentionRow & { sent_parent: string | null }>(
    `SELECT w.*, json_extract(p.meta_json, '$.inReplyTo') AS sent_parent
     FROM webmentions w LEFT JOIN posts p ON p.id = w.post_id AND p.kind = 'reply'
     ${status ? "WHERE w.status = ?" : ""}
     ORDER BY w.updated_at DESC LIMIT 200`,
    status ? [status] : []
  );
  const sources = new Map(rows.map((row) => [row.source_url, row.source_provider]));
  // Prefer the original post’s ID for moderation when both targets are present.
  rows.sort((a, b) => Number(!!a.sent_parent) - Number(!!b.sent_parent));
  return uniqueSocialReplies(rows.map((row) => {
    const item = rowToRecord(row);
    if (item.sourceProvider && row.sent_parent && sources.get(row.sent_parent) === item.sourceProvider &&
        !sources.has(item.parentSourceUrl ?? "")) {
      item.parentSourceUrl = row.sent_parent;
    }
    return item;
  }));
}

export async function listWebmentionsForPost(
  db: Database,
  postId: string,
  targetUrl: string
): Promise<WebmentionRecord[]> {
  const rows = await db.query<WebmentionRow & { thread_parent: string | null }>(
    // Follow only approved descendants attached to public sent replies.
    // UNION stops repeated paths and cycles. Never pull an unlisted reply's
    // own text into the page or bypass the original post's moderation.
    `WITH RECURSIVE
     originals AS (SELECT * FROM webmentions WHERE post_id = ? OR target_url = ?),
     branches AS MATERIALIZED (
       SELECT child.id, child.source_url, child.source_provider,
              COALESCE(child.parent_source_url, json_extract(sent.meta_json, '$.inReplyTo')) AS thread_parent
       FROM webmentions child JOIN posts sent ON sent.id = child.post_id
       WHERE child.status = 'approved' AND child.kind = 'reply' AND child.source_provider IS NOT NULL
         AND sent.kind = 'reply' AND sent.status = 'published'
         AND COALESCE(json_extract(sent.meta_json, '$.privateReply'), 0) = 0
         AND NOT EXISTS (
           SELECT 1 FROM originals o WHERE o.source_url = child.source_url AND o.status != 'approved'
         )
     ),
     thread AS (
       SELECT id, source_url, source_provider, parent_source_url AS thread_parent
       FROM originals WHERE status = 'approved'
       UNION
       SELECT child.* FROM thread parent JOIN branches child
         ON child.source_provider = parent.source_provider AND child.thread_parent = parent.source_url
     )
     SELECT w.*, t.thread_parent FROM thread t JOIN webmentions w ON w.id = t.id
     ORDER BY COALESCE(w.published_at, w.created_at) ASC`,
    [postId, targetUrl]
  );
  return uniqueSocialReplies(rows.map((row) => ({
    ...rowToRecord(row),
    parentSourceUrl: row.thread_parent,
  })));
}

export async function listAllWebmentions(
  db: Database,
  status?: WebmentionStatus,
  postId?: string
): Promise<WebmentionRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (status) {
    clauses.push("status = ?");
    params.push(status);
  }
  if (postId) {
    clauses.push("post_id = ?");
    params.push(postId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = await db.query<WebmentionRow>(
    `SELECT * FROM webmentions ${where} ORDER BY updated_at DESC LIMIT 200`,
    params
  );
  return rows.map(rowToRecord);
}

export async function updateWebmentionStatus(
  db: Database,
  id: string,
  status: WebmentionStatus
): Promise<WebmentionRecord | null> {
  const res = await db.execute(
    "UPDATE webmentions SET status = ?, updated_at = ? WHERE id = ?",
    [status, new Date().toISOString(), id]
  );
  if (res.changes === 0) return null;
  const row = await db.first<WebmentionRow>("SELECT * FROM webmentions WHERE id = ?", [id]);
  return row ? rowToRecord(row) : null;
}

export async function deleteWebmentionById(db: Database, id: string): Promise<boolean> {
  const res = await db.execute("DELETE FROM webmentions WHERE id = ?", [id]);
  return res.changes > 0;
}
