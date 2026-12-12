import { Move, Update } from "@fedify/fedify/vocab";
import type { SumiRuntime } from "../ports/index.js";
import type { AppContext } from "../core/context.js";
import { getSiteSettings, type SiteSettings } from "../db/site.js";
import { listFollowing } from "../following/db.js";
import { randomId } from "../auth/crypto.js";
import { countFollowers } from "./followers.js";
import {
  buildFederationForSite,
  extractActorAliases,
  fetchSignedActivityPubDocument,
  normalizeActorUriForCompare,
} from "./federation.js";
import { resolveActivityPubActorUri } from "./migrate.js";
import { getActivityPubMove, saveActivityPubMove, type ActivityPubMove } from "./moved.js";

export class ActivityPubMoveError extends Error {}

function handleFromActor(actor: Record<string, unknown>, actorUri: string): string | null {
  const username = typeof actor.preferredUsername === "string" ? actor.preferredUsername.trim() : "";
  if (!username) return null;
  try {
    return `${username}@${new URL(actorUri).host.toLowerCase()}`;
  } catch {
    return null;
  }
}

/**
 * Moves the site's ActivityPub account to another one (Mastodon's "Move to a different account"):
 * checks the new account lists this one as an alias, serves `movedTo` on the actor and sends a
 * `Move` to followers, whose servers then follow the new account instead.
 */
export async function moveActivityPubAccount(
  runtime: SumiRuntime,
  site: SiteSettings,
  target: string,
  fallbackOrigin: string
): Promise<ActivityPubMove> {
  if (!site.features.activitypub) {
    throw new ActivityPubMoveError("Turn on the Fediverse before moving your account.");
  }
  const origin = (site.url || fallbackOrigin).replace(/\/+$/, "");
  const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
  const federation = await buildFederationForSite(runtime, site, origin);
  const ctx = federation.createContext(new URL(origin), runtime);
  const selfUri = ctx.getActorUri(handle).href;

  let targetUri: string;
  try {
    targetUri = await resolveActivityPubActorUri(runtime, target);
  } catch {
    throw new ActivityPubMoveError("Couldn't find that account. Check the address, such as @you@mastodon.social.");
  }
  if (normalizeActorUriForCompare(targetUri) === normalizeActorUriForCompare(selfUri)) {
    throw new ActivityPubMoveError("That's this account. Enter the account you're moving to.");
  }
  const actor = await fetchSignedActivityPubDocument(runtime, targetUri, fallbackOrigin).catch(() => null);
  if (!actor) {
    throw new ActivityPubMoveError("Couldn't load that account. Try again in a moment.");
  }
  // Servers only follow a move the new account has agreed to by listing this one as an alias
  const aliases = extractActorAliases(actor).map(normalizeActorUriForCompare);
  if (!aliases.includes(normalizeActorUriForCompare(selfUri))) {
    const selfHandle = `@${handle}@${new URL(selfUri).host}`;
    throw new ActivityPubMoveError(
      `Add ${selfHandle} as an alias on the new account first (in Mastodon: Preferences, Account, Moving from a different account).`
    );
  }
  const actorUri = typeof actor.id === "string" ? actor.id : targetUri;

  const move: ActivityPubMove = {
    actorUri,
    handle: handleFromActor(actor, actorUri),
    movedAt: new Date().toISOString(),
  };
  await saveActivityPubMove(runtime.db, move);

  if ((await countFollowers(runtime.db)) > 0) {
    await ctx.sendActivity(
      { identifier: handle },
      "followers",
      new Move({
        id: new URL(`${selfUri}#move-${randomId()}`),
        actor: new URL(selfUri),
        object: new URL(selfUri),
        target: new URL(actorUri),
      }),
      { preferSharedInbox: true }
    );
  }
  return move;
}

/**
 * Clears the move so the actor no longer points elsewhere. Followers who already moved stay with
 * the new account; the rest see the profile without the redirect once their servers refresh it.
 */
export async function undoActivityPubMove(runtime: SumiRuntime, site: SiteSettings, fallbackOrigin: string): Promise<void> {
  if (!(await getActivityPubMove(runtime.db))) return;
  await saveActivityPubMove(runtime.db, null);
  if (!site.features.activitypub || (await countFollowers(runtime.db)) === 0) return;

  const origin = (site.url || fallbackOrigin).replace(/\/+$/, "");
  const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
  const federation = await buildFederationForSite(runtime, site, origin);
  const ctx = federation.createContext(new Request(origin), runtime);
  const actor = await ctx.getActor(handle);
  if (!actor) return;
  await ctx.sendActivity(
    { identifier: handle },
    "followers",
    new Update({
      id: new URL(`${actor.id!.href}#update-${randomId()}`),
      actor: actor.id,
      object: actor,
    }),
    { preferSharedInbox: true }
  );
}

/** The accounts this site follows on the fediverse, in Mastodon's `following_accounts.csv` import format. */
export async function buildFollowingCsv(runtime: SumiRuntime): Promise<string> {
  const following = await listFollowing(runtime.db, { kind: "activitypub", includeRejected: false });
  const rows = following
    .map((entry) => entry.handle?.trim().replace(/^@/, ""))
    .filter((address): address is string => Boolean(address && address.includes("@")))
    .map((address) => `${address},true,false,`);
  return ["Account address,Show boosts,Notify on new posts,Languages", ...rows].join("\n") + "\n";
}

// --- Owner API (/api/v1/activitypub/move, requireAuth("admin")) ---

export async function handleGetActivityPubMoveApi(c: AppContext): Promise<Response> {
  return c.json({ movedTo: await getActivityPubMove(c.get("runtime").db) });
}

export async function handleMoveActivityPubApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const body = (await c.req.json().catch(() => null)) as { target?: unknown } | null;
  const target = typeof body?.target === "string" ? body.target.trim() : "";
  if (!target) {
    return c.json({ error: "invalid_request", message: "Enter the account you're moving to." }, 400);
  }
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  try {
    const movedTo = await moveActivityPubAccount(runtime, site, target, origin);
    return c.json({ movedTo });
  } catch (err) {
    if (err instanceof ActivityPubMoveError) {
      return c.json({ error: "move_failed", message: err.message }, 400);
    }
    throw err;
  }
}

export async function handleUndoActivityPubMoveApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  await undoActivityPubMove(runtime, site, origin);
  return c.json({ movedTo: null });
}

export async function handleFollowingCsvApi(c: AppContext): Promise<Response> {
  return c.body(await buildFollowingCsv(c.get("runtime")), 200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": 'attachment; filename="following_accounts.csv"',
  });
}
