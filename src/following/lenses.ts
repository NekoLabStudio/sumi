import type { AppContext } from "../core/context.js";
import type { Database } from "../ports/index.js";

export interface ReaderLensRecord {
  id: string;
  title: string;
  sourceFeedUrls: string[];
  keywords: string[];
  paused: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ReaderLensRow {
  id: string;
  title: string;
  source_feed_urls_json: string;
  keywords_json: string;
  paused: number;
  created_at: string;
  updated_at: string;
}

function rowToLens(row: ReaderLensRow): ReaderLensRecord {
  const parseList = (raw: string): string[] => {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  };
  return {
    id: row.id,
    title: row.title,
    sourceFeedUrls: parseList(row.source_feed_urls_json),
    keywords: parseList(row.keywords_json),
    paused: row.paused === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listReaderLenses(db: Database, since?: string): Promise<ReaderLensRecord[]> {
  const rows = since
    ? await db.query<ReaderLensRow>(
        "SELECT * FROM reader_lenses WHERE updated_at > ? ORDER BY title COLLATE NOCASE ASC",
        [since]
      )
    : await db.query<ReaderLensRow>("SELECT * FROM reader_lenses ORDER BY title COLLATE NOCASE ASC");
  return rows.map(rowToLens);
}

export async function upsertReaderLens(
  db: Database,
  input: {
    id: string;
    title: string;
    sourceFeedUrls: string[];
    keywords?: string[];
    paused?: boolean;
  }
): Promise<ReaderLensRecord> {
  const now = new Date().toISOString();
  const existing = await db.first<ReaderLensRow>("SELECT * FROM reader_lenses WHERE id = ?", [input.id]);
  const urls = Array.from(new Set(input.sourceFeedUrls.map((u) => u.trim()).filter(Boolean)));
  const keywords = Array.from(new Set((input.keywords ?? []).map((k) => k.trim()).filter(Boolean)));

  await db.execute(
    `INSERT INTO reader_lenses (
      id, title, source_feed_urls_json, keywords_json, paused, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      source_feed_urls_json = excluded.source_feed_urls_json,
      keywords_json = excluded.keywords_json,
      paused = excluded.paused,
      updated_at = excluded.updated_at`,
    [
      input.id,
      input.title.trim(),
      JSON.stringify(urls),
      JSON.stringify(keywords),
      input.paused ? 1 : 0,
      existing?.created_at ?? now,
      now,
    ]
  );

  const saved = await db.first<ReaderLensRow>("SELECT * FROM reader_lenses WHERE id = ?", [input.id]);
  return rowToLens(saved!);
}

export async function deleteReaderLens(db: Database, id: string): Promise<boolean> {
  const res = await db.execute("DELETE FROM reader_lenses WHERE id = ?", [id]);
  return res.changes > 0;
}

export async function handleListLensesApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const since = c.req.query("since")?.trim() || undefined;
  const items = await listReaderLenses(runtime.db, since);
  return c.json({ items, total: items.length });
}

export async function handlePutLensApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id")?.trim() ?? "";
  if (!id) return c.json({ error: "invalid_request", message: "Missing lens id." }, 400);
  const body = (await c.req.json()) as {
    title?: string;
    sourceFeedUrls?: string[];
    keywords?: string[];
    paused?: boolean;
  };
  if (!body.title?.trim()) {
    return c.json({ error: "invalid_request", message: "title is required." }, 400);
  }
  const saved = await upsertReaderLens(runtime.db, {
    id,
    title: body.title.trim(),
    sourceFeedUrls: Array.isArray(body.sourceFeedUrls) ? body.sourceFeedUrls : [],
    keywords: Array.isArray(body.keywords) ? body.keywords : [],
    paused: Boolean(body.paused),
  });
  return c.json(saved);
}

export async function handleDeleteLensApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id")?.trim() ?? "";
  if (!id) return c.json({ error: "invalid_request" }, 400);
  const deleted = await deleteReaderLens(runtime.db, id);
  if (!deleted) return c.json({ error: "not_found" }, 404);
  return c.json({ deleted: true, id });
}
