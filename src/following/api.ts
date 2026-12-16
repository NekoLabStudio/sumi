import type { AppContext } from "../core/context.js";
import { listFollowing, renameFollowing, setFollowingBlogroll, type FollowingKind, type FollowingRole } from "./db.js";
import { retryPendingFollow, confirmReaderImport, reconcileFailedImport, followTarget, unfollowById, unfollowByUrl, type FollowRequestInput } from "./service.js";

export async function handleListFollowingApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const kindRaw = c.req.query("kind");
  const kind: FollowingKind | undefined =
    kindRaw === "activitypub" || kindRaw === "atproto" || kindRaw === "rss" ? kindRaw : undefined;
  const roleRaw = c.req.query("role");
  const role: FollowingRole | undefined =
    roleRaw === "standalone" || roleRaw === "lens_only" ? roleRaw : undefined;
  const since = c.req.query("since")?.trim() || undefined;
  const includeRejected = c.req.query("includeRejected") === "true";

  const items = await listFollowing(runtime.db, { kind, role, since, includeRejected });
  return c.json({ items, total: items.length });
}

export async function handleCreateFollowingApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const body = (await c.req.json()) as FollowRequestInput;

  if (!body.url && !body.feedUrl && !body.handle && !body.actorUri && !body.did) {
    return c.json(
      { error: "invalid_request", message: "Provide url, feedUrl, handle, actorUri or did." },
      400
    );
  }

  try {
    const result = await followTarget(runtime, body, origin);
    return c.json(result, result.created > 0 ? 201 : 200);
  } catch (err) {
    return c.json(
      { error: "follow_failed", message: err instanceof Error ? err.message : String(err) },
      400
    );
  }
}

export async function handleUpdateFollowingApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) {
    return c.json({ error: "invalid_request", message: "Missing following id." }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as { inBlogroll?: unknown; displayName?: unknown } | null;
  const name = typeof body?.displayName === "string" ? body.displayName.trim() : "";
  let updated;
  if (name && body?.inBlogroll === undefined) {
    updated = await renameFollowing(runtime.db, id, name);
  } else if (typeof body?.inBlogroll === "boolean" && body.displayName === undefined) {
    updated = await setFollowingBlogroll(runtime.db, id, body.inBlogroll);
  } else {
    return c.json({ error: "invalid_request", message: "Provide a nonempty displayName or a boolean inBlogroll." }, 400);
  }
  if (!updated) {
    return c.json({ error: "not_found", message: "Following entry not found." }, 404);
  }
  return c.json({ item: updated });
}

export async function handleDeleteFollowingByIdApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const id = c.req.param("id");
  if (!id) {
    return c.json({ error: "invalid_request", message: "Missing following id." }, 400);
  }
  const result = await unfollowById(runtime, id, origin);
  if (!result.deleted) {
    return c.json({ error: "not_found", message: "Following entry not found." }, 404);
  }
  return c.json(result);
}

export async function handleDeleteFollowingByUrlApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  let targetUrl = c.req.query("url")?.trim() || c.req.query("feedUrl")?.trim() || "";
  if (!targetUrl) {
    try {
      const body = (await c.req.json()) as { url?: string; feedUrl?: string };
      targetUrl = body.url?.trim() || body.feedUrl?.trim() || "";
    } catch {
      // empty body
    }
  }
  if (!targetUrl) {
    return c.json({ error: "invalid_request", message: "Provide url or feedUrl to unfollow." }, 400);
  }
  const result = await unfollowByUrl(runtime, targetUrl, origin);
  return c.json(result);
}

export async function handleFailedImportApi(c: AppContext): Promise<Response> {
  const id = c.req.param("id");
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!id || typeof body?.feedUrl !== "string" || typeof body.targetId !== "string" ||
      typeof body.updatedAt !== "string" || typeof body.reason !== "string" ||
      !["gone", "missing", "blueskyUnavailable", "blueskyRestricted"].includes(body.reason)) {
    return c.json({ error: "invalid_request" }, 400);
  }
  const deleted = await reconcileFailedImport(c.get("runtime"), new URL(c.req.url).origin,
    id, body.feedUrl, body.targetId, body.reason, body.updatedAt);
  return c.json({ deleted });
}

export async function handleImportReviewApi(c: AppContext): Promise<Response> {
  const id = c.req.param("id");
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!id || typeof body?.feedUrl !== "string" || typeof body.targetId !== "string" ||
      typeof body.updatedAt !== "string" || body.action !== "imported") {
    return c.json({ error: "invalid_request" }, 400);
  }
  const applied = await confirmReaderImport(c.get("runtime"), new URL(c.req.url).origin,
    id, body.targetId, body.feedUrl, body.updatedAt);
  return c.json({ applied });
}

export async function handleRetryFollowApi(c: AppContext): Promise<Response> {
  const id = c.req.param("id");
  if (!id) return c.json({ error: "invalid_request" }, 400);
  try {
    const sent = await retryPendingFollow(c.get("runtime"), id, new URL(c.req.url).origin);
    return sent ? c.json({ sent }) : c.json({ error: "not_pending" }, 409);
  } catch {
    return c.json({ error: "delivery_failed" }, 502);
  }
}
