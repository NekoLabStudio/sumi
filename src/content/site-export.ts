import type { Database, MediaStore } from "../ports/index.js";
import type { SiteSettings } from "../db/site.js";
import { listAllPosts } from "../db/posts.js";
import { listCollectionItems, listCollections } from "../collections/db.js";
import { collectCustomThemeExportEntries } from "../db/themes.js";
import { readMediaBody } from "../media/body.js";
import { buildExportBundle, type ExportBundle } from "./export.js";
import { buildZipArchive, type ZipEntryInput } from "./zip.js";

/** Every post, page, reply and list item on the site as a portable Markdown bundle. */
export async function loadExportBundle(db: Database, site: SiteSettings): Promise<ExportBundle> {
  const [posts, pages, replies, collections] = await Promise.all([
    listAllPosts(db, { kind: "post", status: "all" }),
    listAllPosts(db, { kind: "page", status: "all" }),
    listAllPosts(db, { kind: "reply", status: "all" }),
    listCollections(db),
  ]);
  const collectionsWithItems = await Promise.all(
    collections.map(async (collection) => ({
      collection,
      items: await listCollectionItems(db, collection.name, { includeDrafts: true }),
    }))
  );
  return buildExportBundle(site, posts, pages, replies, collectionsWithItems);
}

/** The full site export as a ZIP: the Markdown bundle, every media file and custom themes. */
export async function buildSiteExportZip(
  runtime: { db: Database; media: MediaStore | null },
  site: SiteSettings
): Promise<{ bytes: Uint8Array; fileCount: number }> {
  const bundle = await loadExportBundle(runtime.db, site);
  const entries: ZipEntryInput[] = bundle.files.map((file) => ({ path: file.path, data: file.content }));

  if (runtime.media?.list) {
    for (const obj of await runtime.media.list("media/")) {
      const loaded = await runtime.media.get(obj.key);
      if (!loaded) continue;
      const zipPath = obj.key.startsWith("media/") ? `content/${obj.key}` : `content/media/${obj.key}`;
      entries.push({ path: zipPath, data: await readMediaBody(loaded.body) });
    }
  }

  entries.push(...(await collectCustomThemeExportEntries(runtime.db, runtime.media)));
  return { bytes: buildZipArchive(entries), fileCount: entries.length };
}
