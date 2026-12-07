import type { Database } from "../ports/index.js";
import { randomId, sha256Hex } from "../auth/crypto.js";
import { renderMarkdown } from "../content/markdown.js";
import { slugify } from "../content/slug.js";

export type CollectionVisibility = "public" | "unlisted";
export type CollectionLayout = "list" | "grid";
export type CollectionSortOrder = "asc" | "desc";
export type CollectionFieldType =
  | "text"
  | "number"
  | "url"
  | "image"
  | "date"
  | "select"
  | "rating"
  | "boolean";

export interface CollectionField {
  key: string;
  label: string;
  type: CollectionFieldType;
  options?: string[];
  showInList?: boolean;
}

export interface CollectionReservationsConfig {
  enabled: boolean;
  defaultRevealDate?: string | null;
}

export interface CollectionRecord {
  name: string;
  title: string;
  description: string | null;
  path: string;
  visibility: CollectionVisibility;
  navigation: boolean;
  layout: CollectionLayout;
  groupBy: string | null;
  sortBy: string | null;
  sortOrder: CollectionSortOrder;
  fields: CollectionField[];
  reservations: CollectionReservationsConfig | null;
  createdAt: string;
  updatedAt: string;
}

export type CollectionFieldValue = string | number | boolean;

export interface CollectionItemRecord {
  id: string;
  collectionName: string;
  slug: string;
  title: string;
  fields: Record<string, CollectionFieldValue>;
  markdown: string;
  html: string;
  status: "published" | "draft";
  createdAt: string;
  updatedAt: string;
}

export interface CollectionReservationRecord {
  id: string;
  collectionName: string;
  slug: string;
  name: string;
  email: string | null;
  revealAt: string | null;
  reservedAt: string;
}

interface CollectionRow {
  name: string;
  title: string;
  description: string | null;
  path: string | null;
  visibility: string;
  navigation: number;
  layout: string;
  group_by: string | null;
  sort_by: string | null;
  sort_order: string;
  fields_json: string;
  reservations_enabled: number;
  default_reveal_date: string | null;
  created_at: string;
  updated_at: string;
}

interface CollectionItemRow {
  id: string;
  collection_name: string;
  slug: string;
  title: string;
  fields_json: string;
  markdown: string;
  html: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface ReservationRow {
  id: string;
  collection_name: string;
  item_slug: string;
  name: string;
  email: string | null;
  reveal_at: string | null;
  cancel_token_hash: string;
  reserved_at: string;
}

export function normalizeCollectionName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "collection";
}

export function normalizeCollectionPath(name: string, rawPath?: string | null): string {
  const base = (rawPath ?? "").trim() || `/${name}/`;
  let out = base.startsWith("/") ? base : `/${base}`;
  if (!out.endsWith("/")) out += "/";
  return out;
}

function rowToCollection(row: CollectionRow): CollectionRecord {
  let fields: CollectionField[] = [];
  try {
    const parsed = JSON.parse(row.fields_json);
    if (Array.isArray(parsed)) fields = parsed as CollectionField[];
  } catch {
    fields = [];
  }
  return {
    name: row.name,
    title: row.title,
    description: row.description,
    path: normalizeCollectionPath(row.name, row.path),
    visibility: row.visibility === "unlisted" ? "unlisted" : "public",
    navigation: row.navigation !== 0,
    layout: row.layout === "grid" ? "grid" : "list",
    groupBy: row.group_by,
    sortBy: row.sort_by,
    sortOrder: row.sort_order === "desc" ? "desc" : "asc",
    fields,
    reservations:
      row.reservations_enabled === 1
        ? { enabled: true, defaultRevealDate: row.default_reveal_date }
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToItem(row: CollectionItemRow): CollectionItemRecord {
  let fields: Record<string, CollectionFieldValue> = {};
  try {
    const parsed = JSON.parse(row.fields_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      fields = parsed as Record<string, CollectionFieldValue>;
    }
  } catch {
    fields = {};
  }
  return {
    id: row.id,
    collectionName: row.collection_name,
    slug: row.slug,
    title: row.title,
    fields,
    markdown: row.markdown,
    html: row.html,
    status: row.status === "draft" ? "draft" : "published",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToReservation(row: ReservationRow): CollectionReservationRecord {
  return {
    id: row.id,
    collectionName: row.collection_name,
    slug: row.item_slug,
    name: row.name,
    email: row.email,
    revealAt: row.reveal_at,
    reservedAt: row.reserved_at,
  };
}

/**
 * Returns max allowed simultaneous reservations for an item:
 * - null => unlimited
 * - >= 1 => finite quantity (default 1)
 */
export function parseItemQuantityLimit(fields: Record<string, CollectionFieldValue>): number | null {
  const raw = fields.quantity;
  if (raw === undefined || raw === null) return 1;
  if (typeof raw === "number") {
    const rounded = Math.round(raw);
    return rounded <= 0 ? null : rounded;
  }
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "unlimited" || lower === "infinite" || lower === "any" || lower === "0") {
      return null;
    }
    const parsed = Number.parseInt(lower, 10);
    if (!Number.isNaN(parsed)) {
      return parsed <= 0 ? null : parsed;
    }
  }
  return 1;
}

export async function listCollections(db: Database): Promise<CollectionRecord[]> {
  const rows = await db.query<CollectionRow>("SELECT * FROM collections ORDER BY title COLLATE NOCASE ASC");
  return rows.map(rowToCollection);
}

export async function getCollection(db: Database, name: string): Promise<CollectionRecord | null> {
  const row = await db.first<CollectionRow>("SELECT * FROM collections WHERE name = ?", [name]);
  return row ? rowToCollection(row) : null;
}

export async function getCollectionByPath(db: Database, pathname: string): Promise<CollectionRecord | null> {
  const normalized = pathname.endsWith("/") ? pathname : `${pathname}/`;
  const all = await listCollections(db);
  return all.find((col) => col.path.toLowerCase() === normalized.toLowerCase()) ?? null;
}

export interface SaveCollectionInput {
  name?: string;
  title: string;
  description?: string | null;
  path?: string | null;
  visibility?: CollectionVisibility;
  navigation?: boolean;
  layout?: CollectionLayout;
  groupBy?: string | null;
  sortBy?: string | null;
  sortOrder?: CollectionSortOrder;
  fields?: CollectionField[];
  reservations?: CollectionReservationsConfig | null;
}

export async function upsertCollection(db: Database, input: SaveCollectionInput): Promise<CollectionRecord> {
  const name = normalizeCollectionName(input.name?.trim() || input.title);
  const existing = await getCollection(db, name);
  const now = new Date().toISOString();

  const title = input.title.trim() || existing?.title || name;
  const description = input.description !== undefined ? input.description?.trim() || null : (existing?.description ?? null);
  const path = input.path !== undefined ? normalizeCollectionPath(name, input.path) : (existing?.path ?? normalizeCollectionPath(name));
  const visibility: CollectionVisibility = input.visibility ?? existing?.visibility ?? "public";
  const navigation = input.navigation !== undefined ? input.navigation : (existing?.navigation ?? visibility === "public");
  const layout: CollectionLayout = input.layout ?? existing?.layout ?? "list";
  const groupBy = input.groupBy !== undefined ? input.groupBy?.trim() || null : (existing?.groupBy ?? null);
  const sortBy = input.sortBy !== undefined ? input.sortBy?.trim() || null : (existing?.sortBy ?? null);
  const sortOrder: CollectionSortOrder = input.sortOrder ?? existing?.sortOrder ?? "asc";
  const fields = input.fields !== undefined ? input.fields : (existing?.fields ?? []);
  const reservations = input.reservations !== undefined ? input.reservations : (existing?.reservations ?? null);

  await db.execute(
    `INSERT INTO collections (
      name, title, description, path, visibility, navigation, layout, group_by, sort_by, sort_order,
      fields_json, reservations_enabled, default_reveal_date, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      path = excluded.path,
      visibility = excluded.visibility,
      navigation = excluded.navigation,
      layout = excluded.layout,
      group_by = excluded.group_by,
      sort_by = excluded.sort_by,
      sort_order = excluded.sort_order,
      fields_json = excluded.fields_json,
      reservations_enabled = excluded.reservations_enabled,
      default_reveal_date = excluded.default_reveal_date,
      updated_at = excluded.updated_at`,
    [
      name,
      title,
      description,
      path,
      visibility,
      navigation ? 1 : 0,
      layout,
      groupBy,
      sortBy,
      sortOrder,
      JSON.stringify(fields),
      reservations?.enabled ? 1 : 0,
      reservations?.defaultRevealDate?.trim() || null,
      existing?.createdAt ?? now,
      now,
    ]
  );

  return (await getCollection(db, name))!;
}

export async function deleteCollection(db: Database, name: string): Promise<boolean> {
  const existing = await getCollection(db, name);
  if (!existing) return false;
  await db.batch([
    { sql: "DELETE FROM collection_reservations WHERE collection_name = ?", params: [name] },
    { sql: "DELETE FROM collection_items WHERE collection_name = ?", params: [name] },
    { sql: "DELETE FROM collections WHERE name = ?", params: [name] },
  ]);
  return true;
}

export async function listCollectionItems(
  db: Database,
  collectionName: string,
  options: { includeDrafts?: boolean } = {}
): Promise<CollectionItemRecord[]> {
  const rows = options.includeDrafts
    ? await db.query<CollectionItemRow>(
        "SELECT * FROM collection_items WHERE collection_name = ? ORDER BY updated_at DESC",
        [collectionName]
      )
    : await db.query<CollectionItemRow>(
        "SELECT * FROM collection_items WHERE collection_name = ? AND status = 'published' ORDER BY updated_at DESC",
        [collectionName]
      );
  return rows.map(rowToItem);
}

export async function getCollectionItem(
  db: Database,
  collectionName: string,
  slug: string
): Promise<CollectionItemRecord | null> {
  const row = await db.first<CollectionItemRow>(
    "SELECT * FROM collection_items WHERE collection_name = ? AND slug = ?",
    [collectionName, slug]
  );
  return row ? rowToItem(row) : null;
}

export interface SaveCollectionItemInput {
  slug?: string;
  title: string;
  fields?: Record<string, CollectionFieldValue>;
  markdown?: string;
  status?: "published" | "draft";
}

export async function upsertCollectionItem(
  db: Database,
  collectionName: string,
  input: SaveCollectionItemInput
): Promise<CollectionItemRecord> {
  const now = new Date().toISOString();
  const baseSlug = slugify(input.slug?.trim() || input.title) || "item";
  const existing = input.slug ? await getCollectionItem(db, collectionName, baseSlug) : null;

  let slug = baseSlug;
  if (!existing && !input.slug) {
    let suffix = 2;
    while (await getCollectionItem(db, collectionName, slug)) {
      slug = `${baseSlug}-${suffix++}`;
    }
  }

  const title = input.title.trim() || existing?.title || slug;
  const fields = input.fields !== undefined ? input.fields : (existing?.fields ?? {});
  const markdown = input.markdown !== undefined ? input.markdown : (existing?.markdown ?? "");
  const html = markdown.trim() ? renderMarkdown(markdown).html : "";
  const status: "published" | "draft" = input.status ?? existing?.status ?? "published";

  await db.execute(
    `INSERT INTO collection_items (
      id, collection_name, slug, title, fields_json, markdown, html, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(collection_name, slug) DO UPDATE SET
      title = excluded.title,
      fields_json = excluded.fields_json,
      markdown = excluded.markdown,
      html = excluded.html,
      status = excluded.status,
      updated_at = excluded.updated_at`,
    [
      existing?.id ?? randomId(),
      collectionName,
      slug,
      title,
      JSON.stringify(fields),
      markdown,
      html,
      status,
      existing?.createdAt ?? now,
      now,
    ]
  );

  return (await getCollectionItem(db, collectionName, slug))!;
}

export async function deleteCollectionItem(
  db: Database,
  collectionName: string,
  slug: string
): Promise<boolean> {
  const existing = await getCollectionItem(db, collectionName, slug);
  if (!existing) return false;
  await db.batch([
    {
      sql: "DELETE FROM collection_reservations WHERE collection_name = ? AND item_slug = ?",
      params: [collectionName, slug],
    },
    {
      sql: "DELETE FROM collection_items WHERE collection_name = ? AND slug = ?",
      params: [collectionName, slug],
    },
  ]);
  return true;
}

export interface PublicReservationItemStatus {
  reservedCount: number;
  count: number;
  limit: number | null;
  available: boolean;
  reserved: boolean;
  hidden: boolean;
}

/**
 * Validates and normalises a reveal date value:
 * - undefined => caller did not specify (caller may apply item/collection default)
 * - null / "" => explicitly no reveal date
 * - YYYY-MM-DD or valid ISO timestamp => normalised string
 * - anything else => throws Error("Invalid reveal date.")
 */
export function parseRevealDateInput(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
    if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== trimmed) {
      throw new Error("Invalid reveal date.");
    }
    return trimmed;
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new Error("Invalid reveal date.");
  }
  return new Date(ms).toISOString();
}

function computeItemReservationStatus(
  item: CollectionItemRecord,
  entries: Array<{ reveal_at: string | null }>,
  nowMs: number,
  timeZone?: string
): PublicReservationItemStatus {
  const reservedCount = entries.length;
  const limit = parseItemQuantityLimit(item.fields);
  const reserved = limit !== null && reservedCount >= limit;
  const available = !reserved;
  const hidden =
    reserved &&
    entries.length > 0 &&
    entries.every((e) => Boolean(e.reveal_at && e.reveal_at.trim()) && isRevealDateReached(e.reveal_at, nowMs, timeZone));
  return { reservedCount, count: reservedCount, limit, available, reserved, hidden };
}

export async function getPublicReservationItemStatus(
  db: Database,
  collectionName: string,
  item: CollectionItemRecord,
  nowMs = Date.now(),
  timeZone?: string
): Promise<PublicReservationItemStatus> {
  const rows = await db.query<{ reveal_at: string | null }>(
    "SELECT reveal_at FROM collection_reservations WHERE collection_name = ? AND item_slug = ?",
    [collectionName, item.slug]
  );
  return computeItemReservationStatus(item, rows, nowMs, timeZone);
}

// --- Reservations ---

const MAX_RESERVATIONS_PER_ITEM = 200;

export async function createCollectionReservation(
  db: Database,
  collection: CollectionRecord,
  item: CollectionItemRecord,
  input: { name: string; email?: string | null; revealAt?: string | null; timeZone?: string }
): Promise<{
  reservation: CollectionReservationRecord;
  cancelToken: string;
  status: PublicReservationItemStatus;
}> {
  const limit = parseItemQuantityLimit(item.fields);
  const effectiveCap = limit !== null ? Math.min(limit, MAX_RESERVATIONS_PER_ITEM) : MAX_RESERVATIONS_PER_ITEM;

  const parsedReveal = parseRevealDateInput(input.revealAt);
  const revealAt =
    parsedReveal !== undefined
      ? parsedReveal
      : (typeof item.fields.reveal_at === "string" ? item.fields.reveal_at.trim() : null) ||
        collection.reservations?.defaultRevealDate?.trim() ||
        null;

  const id = randomId();
  const cancelToken = randomId() + randomId();
  const cancelTokenHash = await sha256Hex(cancelToken);
  const now = new Date().toISOString();

  // Atomically enforce quantity limit in a single SQL statement to prevent race-condition over-booking
  const insertRes = await db.execute(
    `INSERT INTO collection_reservations (
      id, collection_name, item_slug, name, email, reveal_at, cancel_token_hash, reserved_at
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM collection_reservations WHERE collection_name = ? AND item_slug = ?) < ?`,
    [
      id,
      collection.name,
      item.slug,
      input.name.trim(),
      input.email?.trim() || null,
      revealAt,
      cancelTokenHash,
      now,
      collection.name,
      item.slug,
      effectiveCap,
    ]
  );
  if (insertRes.changes !== 1) {
    throw new Error("This item is already reserved.");
  }

  const status = await getPublicReservationItemStatus(db, collection.name, item, Date.now(), input.timeZone);

  return {
    reservation: {
      id,
      collectionName: collection.name,
      slug: item.slug,
      name: input.name.trim(),
      email: input.email?.trim() || null,
      revealAt,
      reservedAt: now,
    },
    cancelToken,
    status,
  };
}

export async function cancelReservationByToken(
  db: Database,
  collectionName: string,
  slug: string,
  cancelToken: string
): Promise<boolean> {
  const hash = await sha256Hex(cancelToken.trim());
  const res = await db.execute(
    `DELETE FROM collection_reservations
     WHERE collection_name = ? AND item_slug = ? AND cancel_token_hash = ?`,
    [collectionName, slug, hash]
  );
  return res.changes > 0;
}

export async function listPublicReservationStatus(
  db: Database,
  collectionName: string,
  nowMs = Date.now(),
  timeZone?: string
): Promise<Record<string, PublicReservationItemStatus>> {
  const [items, rows] = await Promise.all([
    listCollectionItems(db, collectionName, { includeDrafts: false }),
    db.query<{ item_slug: string; reveal_at: string | null }>(
      "SELECT item_slug, reveal_at FROM collection_reservations WHERE collection_name = ?",
      [collectionName]
    ),
  ]);
  const bySlug = new Map<string, Array<{ reveal_at: string | null }>>();
  for (const r of rows) {
    const list = bySlug.get(r.item_slug) ?? [];
    list.push({ reveal_at: r.reveal_at });
    bySlug.set(r.item_slug, list);
  }

  const out: Record<string, PublicReservationItemStatus> = {};
  for (const item of items) {
    out[item.slug] = computeItemReservationStatus(item, bySlug.get(item.slug) ?? [], nowMs, timeZone);
  }
  return out;
}

function formatDateInTimeZone(nowMs: number, timeZone?: string): string {
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(nowMs));
    } catch {
      // Fall back to UTC
    }
  }
  return new Date(nowMs).toISOString().slice(0, 10);
}

function isRevealDateReached(revealAt: string | null, nowMs: number, timeZone?: string): boolean {
  if (!revealAt || !revealAt.trim()) return true;
  const raw = revealAt.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const todayInTz = formatDateInTimeZone(nowMs, timeZone);
    return raw <= todayInTz;
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return true;
  return parsed <= nowMs;
}

/**
 * Owner endpoint: returns ONLY reservations whose revealAt has passed (or had no revealAt),
 * grouped by item slug so surprises stay hidden until their reveal date.
 */
export async function listRevealedReservations(
  db: Database,
  collectionName: string,
  nowMs = Date.now(),
  timeZone?: string
): Promise<Record<string, CollectionReservationRecord[]>> {
  const rows = await db.query<ReservationRow>(
    "SELECT * FROM collection_reservations WHERE collection_name = ? ORDER BY reserved_at ASC",
    [collectionName]
  );
  const grouped: Record<string, CollectionReservationRecord[]> = {};
  for (const row of rows) {
    if (!isRevealDateReached(row.reveal_at, nowMs, timeZone)) continue;
    const rec = rowToReservation(row);
    (grouped[rec.slug] ??= []).push(rec);
  }
  return grouped;
}

/**
 * Live guard check when the owner edits/deletes an item: reports whether
 * any active reservation exists without revealing who or when.
 */
export async function isCollectionItemReserved(
  db: Database,
  collectionName: string,
  slug: string
): Promise<boolean> {
  const row = await db.first<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM collection_reservations WHERE collection_name = ? AND item_slug = ?",
    [collectionName, slug]
  );
  return Number(row?.cnt ?? 0) > 0;
}

export async function clearOwnerReservation(
  db: Database,
  collectionName: string,
  slug: string,
  reservationId?: string | null
): Promise<number> {
  if (reservationId && reservationId.trim()) {
    const res = await db.execute(
      "DELETE FROM collection_reservations WHERE collection_name = ? AND item_slug = ? AND id = ?",
      [collectionName, slug, reservationId.trim()]
    );
    return res.changes;
  }
  const res = await db.execute(
    "DELETE FROM collection_reservations WHERE collection_name = ? AND item_slug = ?",
    [collectionName, slug]
  );
  return res.changes;
}
