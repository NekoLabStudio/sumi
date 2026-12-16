import type { AppContext } from "../core/context.js";
import { sha256Hex } from "../auth/crypto.js";
import { claimAuthAttempt } from "../db/auth.js";
import { getSiteSettings } from "../db/site.js";
import { clientIp, isSameOriginRequest } from "../auth/middleware.js";
import { extractMediaKeysFromCollectionItem, pruneUnusedMediaKeys } from "../media/cleanup.js";
import {
  cancelReservationByToken,
  clearOwnerReservation,
  createCollectionReservation,
  deleteCollection,
  deleteCollectionItem,
  getCollection,
  getCollectionItem,
  getPublicReservationItemStatus,
  isCollectionItemReserved,
  listCollectionItems,
  listCollections,
  listPublicReservationStatus,
  listRevealedReservations,
  parseRevealDateInput,
  upsertCollection,
  upsertCollectionItem,
  type SaveCollectionInput,
  type SaveCollectionItemInput,
} from "./db.js";

// --- Owner Collection CRUD (/api/v1/collections) ---

export async function handleListCollectionsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const items = await listCollections(runtime.db);
  return c.json({ items, total: items.length });
}

export async function handleGetCollectionApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col) return c.json({ error: "not_found" }, 404);
  const items = await listCollectionItems(runtime.db, col.name, { includeDrafts: true });
  return c.json({ collection: col, items });
}

export async function handleCreateCollectionApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const body = (await c.req.json()) as Partial<SaveCollectionInput>;
  if (!body.title?.trim()) {
    return c.json({ error: "invalid_request", message: "title is required." }, 400);
  }
  if (body.reservations?.defaultRevealDate) {
    try {
      parseRevealDateInput(body.reservations.defaultRevealDate);
    } catch {
      return c.json({ error: "invalid_request", message: "defaultRevealDate must be a valid YYYY-MM-DD date." }, 400);
    }
  }
  const saved = await upsertCollection(runtime.db, {
    ...body,
    title: body.title.trim(),
  });
  return c.json(saved, 201);
}

export async function handleUpdateCollectionApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const existing = await getCollection(runtime.db, name);
  if (!existing) return c.json({ error: "not_found" }, 404);
  const body = (await c.req.json()) as Partial<SaveCollectionInput>;
  if (body.reservations?.defaultRevealDate) {
    try {
      parseRevealDateInput(body.reservations.defaultRevealDate);
    } catch {
      return c.json({ error: "invalid_request", message: "defaultRevealDate must be a valid YYYY-MM-DD date." }, 400);
    }
  }
  const saved = await upsertCollection(runtime.db, {
    ...body,
    name: existing.name,
    title: body.title?.trim() || existing.title,
  });
  return c.json(saved);
}

export async function handleDeleteCollectionApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const existingItems = await listCollectionItems(runtime.db, name, { includeDrafts: true });
  const ok = await deleteCollection(runtime.db, name);
  if (!ok) return c.json({ error: "not_found" }, 404);
  if (existingItems.length > 0) {
    const candidateKeys = new Set<string>();
    for (const item of existingItems) {
      for (const k of extractMediaKeysFromCollectionItem(item)) candidateKeys.add(k);
    }
    await pruneUnusedMediaKeys(runtime, candidateKeys);
  }
  return c.body(null, 204);
}

// --- Owner Collection Items CRUD (/api/v1/collections/:name/items) ---

export async function handleListCollectionItemsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col) return c.json({ error: "not_found" }, 404);
  const items = await listCollectionItems(runtime.db, col.name, { includeDrafts: true });
  return c.json({ items, total: items.length });
}

export async function handleCreateCollectionItemApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col) return c.json({ error: "not_found" }, 404);
  const body = (await c.req.json()) as Partial<SaveCollectionItemInput>;
  if (!body.title?.trim()) {
    return c.json({ error: "invalid_request", message: "title is required." }, 400);
  }
  const previous = body.slug?.trim() ? await getCollectionItem(runtime.db, col.name, body.slug.trim()) : null;
  const saved = await upsertCollectionItem(runtime.db, col.name, {
    ...body,
    title: body.title.trim(),
  });
  if (previous) {
    const prevKeys = extractMediaKeysFromCollectionItem(previous);
    const nextKeys = extractMediaKeysFromCollectionItem(saved);
    const removed = Array.from(prevKeys).filter((k) => !nextKeys.has(k));
    if (removed.length > 0) await pruneUnusedMediaKeys(runtime, removed);
  }
  return c.json(saved, 201);
}

export async function handleUpdateCollectionItemApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const slug = c.req.param("slug") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col) return c.json({ error: "not_found" }, 404);
  const existing = await getCollectionItem(runtime.db, col.name, slug);
  if (!existing) return c.json({ error: "not_found" }, 404);
  const body = (await c.req.json()) as Partial<SaveCollectionItemInput>;
  const saved = await upsertCollectionItem(runtime.db, col.name, {
    ...body,
    slug: existing.slug,
    title: body.title?.trim() || existing.title,
  });
  const prevKeys = extractMediaKeysFromCollectionItem(existing);
  const nextKeys = extractMediaKeysFromCollectionItem(saved);
  const removed = Array.from(prevKeys).filter((k) => !nextKeys.has(k));
  if (removed.length > 0) await pruneUnusedMediaKeys(runtime, removed);
  return c.json(saved);
}

export async function handleDeleteCollectionItemApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const slug = c.req.param("slug") ?? "";
  const existing = await getCollectionItem(runtime.db, name, slug);
  const ok = await deleteCollectionItem(runtime.db, name, slug);
  if (!ok) return c.json({ error: "not_found" }, 404);
  if (existing) {
    await pruneUnusedMediaKeys(runtime, extractMediaKeysFromCollectionItem(existing));
  }
  return c.body(null, 204);
}

// --- Public Wishlist Reservation Endpoints (/_sumi/collections/:name/...) ---

export async function handlePublicCollectionStatus(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col || !col.reservations?.enabled) {
    return c.json({ error: "not_found" }, 404);
  }
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? new URL(c.req.url).origin);
  const items = await listPublicReservationStatus(runtime.db, col.name, Date.now(), site.timezone);
  // Match only the visitor's supplied tokens. Neither tokens nor stored hashes
  // belong in the public page, a GET URL or the status response.
  let matches: (string | null)[] | undefined;
  if (c.req.method === "POST") {
    if (!isSameOriginRequest(c, true)) return c.json({ error: "forbidden" }, 403);
    const tokens: unknown = await c.req.json().catch(() => null);
    if (!Array.isArray(tokens) || tokens.length > 100 ||
        tokens.some((token) => typeof token !== "string" || token.length > 128)) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const hashes = await Promise.all(tokens.map((token) => sha256Hex(token)));
    const rows = await runtime.db.query<{ item_slug: string; cancel_token_hash: string }>(
      `SELECT item_slug, cancel_token_hash FROM collection_reservations
       WHERE collection_name = ? AND cancel_token_hash IN (SELECT value FROM json_each(?))`,
      [col.name, JSON.stringify(hashes)]
    );
    const byHash = new Map(rows.filter((row) => Object.hasOwn(items, row.item_slug))
      .map((row) => [row.cancel_token_hash, row.item_slug]));
    matches = hashes.map((hash) => byHash.get(hash) ?? null);
  }
  return c.json({ collection: col.name, items, matches }, 200, { "cache-control": "no-store" });
}

export async function handlePublicCreateReservation(c: AppContext): Promise<Response> {
  if (!isSameOriginRequest(c, true)) {
    return c.json({ error: "forbidden", message: "Cross-origin reservations are not allowed." }, 403);
  }
  const runtime = c.get("runtime");
  const ip = clientIp(c);
  const rateKey = `wishlist:ip:${ip}`;
  const rate = await claimAuthAttempt(runtime.db, rateKey, 30);
  if (!rate.allowed) {
    return c.json({ error: "rate_limited", message: "Too many reservation requests. Try again later." }, 429);
  }

  const name = c.req.param("name") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col || !col.reservations?.enabled) {
    return c.json({ error: "not_found" }, 404);
  }
  const body = (await c.req.json().catch(() => null)) as {
    slug?: string;
    name?: string;
    email?: string;
    revealAt?: string | null;
    hideIdentity?: boolean;
    website?: string;
  } | null;
  if (!body || typeof body !== "object") {
    return c.json({ error: "invalid_request", message: "Invalid JSON body." }, 400);
  }
  // Honeypot trap
  if (typeof body.website === "string" && body.website.trim()) {
    return c.json({ error: "invalid_request", message: "Could not reserve this item." }, 400);
  }
  const slug = body.slug?.trim() ?? "";
  const reserverName = body.name?.trim() ?? "";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!slug || !reserverName) {
    return c.json({ error: "invalid_request", message: "Please provide a name." }, 400);
  }
  if (reserverName.length > 120) {
    return c.json({ error: "invalid_request", message: "Name is too long." }, 400);
  }
  if (email.length > 200) {
    return c.json({ error: "invalid_request", message: "Email address is too long." }, 400);
  }
  let parsedReveal: string | null | undefined;
  try {
    parsedReveal = parseRevealDateInput(body.revealAt);
  } catch {
    return c.json({ error: "invalid_request", message: "Invalid reveal date." }, 400);
  }
  if (body.hideIdentity === true && !parsedReveal) {
    return c.json(
      { error: "invalid_request", message: "Choose a reveal date when keeping your reservation a surprise." },
      400
    );
  }
  const item = await getCollectionItem(runtime.db, col.name, slug);
  if (!item || item.status !== "published") {
    return c.json({ error: "not_found", message: "Item not found." }, 404);
  }
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? new URL(c.req.url).origin);
  let created: Awaited<ReturnType<typeof createCollectionReservation>>;
  try {
    created = await createCollectionReservation(runtime.db, col, item, {
      name: reserverName,
      email: email || undefined,
      revealAt: body.revealAt,
      timeZone: site.timezone,
    });
  } catch (err) {
    console.error(err);
    return c.json({ error: "server_error", message: "Could not reserve this item. Please try again." }, 500);
  }
  if (!created) {
    return c.json({ error: "already_reserved", message: "This item is already reserved." }, 409);
  }
  return c.json(
    {
      ok: true,
      reserved: created.status.reserved,
      id: created.reservation.id,
      slug: created.reservation.slug,
      cancelToken: created.cancelToken,
      count: created.status.count,
      reservedCount: created.status.reservedCount,
      limit: created.status.limit,
      available: created.status.available,
      hidden: created.status.hidden,
    },
    201,
    { "cache-control": "no-store" }
  );
}

export async function handlePublicCancelReservation(c: AppContext): Promise<Response> {
  if (!isSameOriginRequest(c, true)) {
    return c.json({ error: "forbidden", message: "Cross-origin requests are not allowed." }, 403);
  }
  const runtime = c.get("runtime");
  const ip = clientIp(c);
  const rateKey = `wishlist:ip:${ip}`;
  const rate = await claimAuthAttempt(runtime.db, rateKey, 30);
  if (!rate.allowed) {
    return c.json({ error: "rate_limited", message: "Too many reservation requests. Try again later." }, 429);
  }

  const name = c.req.param("name") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col || !col.reservations?.enabled) {
    return c.json({ error: "not_found" }, 404);
  }
  const body = (await c.req.json().catch(() => null)) as { slug?: string; cancelToken?: string } | null;
  if (!body || !body.slug?.trim() || !body.cancelToken?.trim()) {
    return c.json({ error: "invalid_request", message: "slug and cancelToken are required." }, 400);
  }
  const slug = body.slug.trim();
  const cancelled = await cancelReservationByToken(
    runtime.db,
    col.name,
    slug,
    body.cancelToken.trim()
  );
  if (!cancelled) {
    return c.json({ error: "not_found", message: "Reservation not found or invalid token." }, 404);
  }
  const item = await getCollectionItem(runtime.db, col.name, slug);
  const status = item
    ? await getPublicReservationItemStatus(runtime.db, col.name, item)
    : { reservedCount: 0, count: 0, limit: 1, available: true, reserved: false, hidden: false };
  return c.json(
    {
      ok: true,
      cancelled: true,
      count: status.count,
      reservedCount: status.reservedCount,
      limit: status.limit,
      available: status.available,
      reserved: status.reserved,
      hidden: status.hidden,
    },
    200,
    { "cache-control": "no-store" }
  );
}

// --- Owner Reservation Endpoints (/_sumi/collections/:name/reservations, requireAuth("admin")) ---

export async function handleOwnerListRevealedReservations(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col) return c.json({ error: "not_found" }, 404);
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? new URL(c.req.url).origin);
  const reservations = await listRevealedReservations(runtime.db, col.name, Date.now(), site.timezone);
  return c.json({ reservations });
}

export async function handleOwnerReservationStatus(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const slug = c.req.param("slug") ?? "";
  const col = await getCollection(runtime.db, name);
  if (!col) return c.json({ error: "not_found" }, 404);
  const reserved = await isCollectionItemReserved(runtime.db, col.name, slug);
  return c.json({ reserved });
}

export async function handleOwnerClearReservation(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const name = c.req.param("name") ?? "";
  const slug = c.req.param("slug") ?? "";
  const reservationId = c.req.query("id")?.trim() || null;
  const col = await getCollection(runtime.db, name);
  if (!col) return c.json({ error: "not_found" }, 404);
  const removed = await clearOwnerReservation(runtime.db, col.name, slug, reservationId);
  return c.json({ cleared: removed });
}
