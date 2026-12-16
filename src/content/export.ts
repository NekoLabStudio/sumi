import type { PostRecord } from "../db/posts.js";
import { RESERVED_COLLECTION_ITEM_KEYS, stringifyFrontmatter } from "./frontmatter.js";
import type { SiteSettings } from "../db/site.js";
import type { CollectionItemRecord, CollectionRecord } from "../collections/db.js";

export function postToMarkdownFile(post: PostRecord): { path: string; content: string } {
  const replyTarget = post.replyTarget;
  const hasReplyContext =
    post.inReplyTo && replyTarget && (replyTarget.title || replyTarget.author || replyTarget.id || replyTarget.uri);
  const syndication = Object.entries(post.syndication);

  const meta: Record<string, unknown> = {
    title: post.title || undefined,
    date: post.publishedAt || undefined,
    slug: post.slug,
    lastmod: post.updatedAt,
    status: post.status !== "published" ? post.status : undefined,
    categories: post.categories.length > 0 ? post.categories : undefined,
    photos: post.photos.length > 0 ? post.photos.map((photo) => photo.url) : undefined,
    videos: post.videos.length > 0 ? post.videos.map((video) => video.url) : undefined,
    poster: post.poster || undefined,
    in_reply_to: hasReplyContext
      ? {
          url: post.inReplyTo,
          title: replyTarget.title || undefined,
          author: replyTarget.author || undefined,
          id: replyTarget.id || undefined,
          uri: replyTarget.uri || undefined,
          cid: replyTarget.cid || undefined,
        }
      : post.inReplyTo || undefined,
    syndication:
      syndication.length > 0
        ? Object.fromEntries(
            syndication.map(([target, entry]) => [
              target,
              {
                status: entry.status,
                id: entry.id,
                uri: entry.uri,
                cid: entry.cid,
                url: entry.url || undefined,
                error: entry.error || undefined,
                publishedAt: entry.publishedAt || undefined,
              },
            ])
          )
        : undefined,
  };

  const datePrefix = post.publishedAt ? post.publishedAt.slice(0, 10) : "draft";
  const folder =
    post.kind === "page"
      ? "content/pages"
      : post.kind === "reply"
        ? "content/replies"
        : "content/posts";
  const filename = post.kind === "page" ? `${post.slug}.md` : `${datePrefix}-${post.slug}.md`;

  return {
    path: `${folder}/${filename}`,
    content: stringifyFrontmatter(meta, post.markdown),
  };
}

export interface ExportBundle {
  exportedAt: string;
  site: SiteSettings;
  files: { path: string; content: string }[];
}

export function collectionItemToMarkdownFile(
  item: CollectionItemRecord
): { path: string; content: string } {
  const meta: Record<string, unknown> = {
    title: item.title,
    status: item.status !== "published" ? item.status : undefined,
    updated: item.updatedAt,
    ...Object.fromEntries(Object.entries(item.fields).filter(([key]) => !RESERVED_COLLECTION_ITEM_KEYS.has(key))),
  };
  return {
    path: `content/collections/${item.collectionName}/${item.slug}.md`,
    content: stringifyFrontmatter(meta, item.markdown),
  };
}

export function buildExportBundle(
  site: SiteSettings,
  posts: PostRecord[],
  pages: PostRecord[],
  replies: PostRecord[] = [],
  collections: Array<{ collection: CollectionRecord; items: CollectionItemRecord[] }> = []
): ExportBundle {
  const collectionsConfig: Record<string, unknown> = {};
  const collectionFiles: { path: string; content: string }[] = [];
  for (const { collection, items } of collections) {
    collectionsConfig[collection.name] = {
      title: collection.title,
      ...(collection.description ? { description: collection.description } : {}),
      path: collection.path,
      visibility: collection.visibility,
      navigation: collection.navigation,
      layout: collection.layout,
      ...(collection.groupBy ? { groupBy: collection.groupBy } : {}),
      ...(collection.sortBy ? { sortBy: collection.sortBy, sortOrder: collection.sortOrder } : {}),
      ...(collection.fields.length > 0 ? { fields: collection.fields } : {}),
      ...(collection.reservations?.enabled ? { reservations: collection.reservations } : {}),
    };
    for (const item of items) {
      collectionFiles.push(collectionItemToMarkdownFile(item));
    }
  }

  const siteWithCollections =
    Object.keys(collectionsConfig).length > 0 ? { ...site, collections: collectionsConfig } : site;

  const files: { path: string; content: string }[] = [
    {
      path: "sumi.json",
      content: `${JSON.stringify(siteWithCollections, null, 2)}\n`,
    },
    ...posts.map(postToMarkdownFile),
    ...pages.map(postToMarkdownFile),
    ...replies.map(postToMarkdownFile),
    ...collectionFiles,
  ];

  return {
    exportedAt: new Date().toISOString(),
    site,
    files,
  };
}
