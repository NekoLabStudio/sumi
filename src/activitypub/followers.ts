import type { Database } from "../ports/index.js";

export interface ActivityPubFollower {
  actorUri: string;
  inboxUri: string;
  sharedInboxUri: string | null;
  handle: string | null;
  name: string | null;
  avatar: string | null;
  acceptedAt: string;
}

interface FollowerRow {
  actor_uri: string;
  inbox_uri: string;
  shared_inbox_uri: string | null;
  handle: string | null;
  name: string | null;
  avatar: string | null;
  accepted_at: string;
}

function rowToFollower(row: FollowerRow): ActivityPubFollower {
  return {
    actorUri: row.actor_uri,
    inboxUri: row.inbox_uri,
    sharedInboxUri: row.shared_inbox_uri,
    handle: row.handle,
    name: row.name,
    avatar: row.avatar,
    acceptedAt: row.accepted_at,
  };
}

export async function saveFollower(
  db: Database,
  follower: {
    actorUri: string;
    inboxUri: string;
    sharedInboxUri?: string | null;
    handle?: string | null;
    name?: string | null;
    avatar?: string | null;
  }
): Promise<void> {
  await db.execute(
    `INSERT INTO activitypub_followers (actor_uri, inbox_uri, shared_inbox_uri, handle, name, avatar, accepted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(actor_uri) DO UPDATE SET
       inbox_uri = excluded.inbox_uri,
       shared_inbox_uri = excluded.shared_inbox_uri,
       handle = excluded.handle,
       name = excluded.name,
       avatar = excluded.avatar`,
    [
      follower.actorUri,
      follower.inboxUri,
      follower.sharedInboxUri ?? null,
      follower.handle ?? null,
      follower.name ?? null,
      follower.avatar ?? null,
      new Date().toISOString(),
    ]
  );
}

export async function removeFollower(db: Database, actorUri: string): Promise<void> {
  await db.execute("DELETE FROM activitypub_followers WHERE actor_uri = ?", [actorUri]);
}

export async function listFollowers(db: Database, page?: { limit: number; offset: number }): Promise<ActivityPubFollower[]> {
  const rows = await db.query<FollowerRow>(
    "SELECT * FROM activitypub_followers ORDER BY accepted_at DESC, actor_uri" + (page ? " LIMIT ? OFFSET ?" : ""),
    page ? [page.limit, page.offset] : []
  );
  return rows.map(rowToFollower);
}

export async function countFollowers(db: Database): Promise<number> {
  const row = await db.first<{ total: number }>(
    "SELECT COUNT(*) AS total FROM activitypub_followers"
  );
  return Number(row?.total ?? 0);
}
