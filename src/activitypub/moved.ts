import type { Database } from "../ports/index.js";

/** The account the site's ActivityPub actor moved to (served as `movedTo` on the actor). */
export interface ActivityPubMove {
  actorUri: string;
  handle: string | null;
  movedAt: string;
}

const KEY = "activitypub:moved_to";

export async function getActivityPubMove(db: Database): Promise<ActivityPubMove | null> {
  const row = await db.first<{ value: string }>("SELECT value FROM kv_store WHERE key = ?", [KEY]);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<ActivityPubMove>;
    return typeof parsed.actorUri === "string"
      ? { actorUri: parsed.actorUri, handle: parsed.handle ?? null, movedAt: parsed.movedAt ?? "" }
      : null;
  } catch {
    return null;
  }
}

export async function saveActivityPubMove(db: Database, move: ActivityPubMove | null): Promise<void> {
  if (!move) {
    await db.execute("DELETE FROM kv_store WHERE key = ?", [KEY]);
    return;
  }
  await db.execute("INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, NULL)", [
    KEY,
    JSON.stringify(move),
  ]);
}

/**
 * Whether the site's own ActivityPub actor reaches the fediverse, making Mastodon cross-posting
 * redundant. Not once the account has moved elsewhere: cross-posting takes over then.
 */
export async function fediverseCarriesMastodon(db: Database, activitypubEnabled: boolean): Promise<boolean> {
  return activitypubEnabled && !(await getActivityPubMove(db));
}
