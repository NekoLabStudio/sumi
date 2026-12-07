import type { PostRecord } from "../db/posts.js";
import type { SiteSettings } from "../db/site.js";
import type { CollectionItemRecord, CollectionRecord } from "../collections/db.js";

function yamlString(value: string): string {
  if (/[:#\[\]{}&*!|>'"%@`\n]/.test(value) || value.trim() !== value || value === "") {
    return JSON.stringify(value);
  }
  return value;
}

export function postToMarkdownFile(post: PostRecord): { path: string; content: string } {
  const lines: string[] = ["---"];
  if (post.title) lines.push(`title: ${yamlString(post.title)}`);
  if (post.publishedAt) lines.push(`date: ${post.publishedAt}`);
  lines.push(`slug: ${post.slug}`);
  if (post.status !== "published") lines.push(`status: ${post.status}`);
  if (post.categories.length > 0) {
    lines.push("categories:");
    for (const cat of post.categories) {
      lines.push(`  - ${yamlString(cat)}`);
    }
  }
  if (post.photos.length > 0) {
    lines.push("photos:");
    for (const photo of post.photos) {
      lines.push(`  - ${yamlString(photo.url)}`);
    }
  }
  if (post.videos.length > 0) {
    lines.push("videos:");
    for (const video of post.videos) {
      lines.push(`  - ${yamlString(video.url)}`);
    }
  }
  if (post.poster) {
    lines.push(`poster: ${yamlString(post.poster)}`);
  }
  if (post.inReplyTo) {
    if (post.replyTarget && (post.replyTarget.title || post.replyTarget.author || post.replyTarget.id || post.replyTarget.uri)) {
      lines.push("in_reply_to:");
      lines.push(`  url: ${yamlString(post.inReplyTo)}`);
      if (post.replyTarget.title) lines.push(`  title: ${yamlString(post.replyTarget.title)}`);
      if (post.replyTarget.author) lines.push(`  author: ${yamlString(post.replyTarget.author)}`);
      if (post.replyTarget.id) lines.push(`  id: ${yamlString(post.replyTarget.id)}`);
      if (post.replyTarget.uri) lines.push(`  uri: ${yamlString(post.replyTarget.uri)}`);
      if (post.replyTarget.cid) lines.push(`  cid: ${yamlString(post.replyTarget.cid)}`);
    } else {
      lines.push(`in_reply_to: ${yamlString(post.inReplyTo)}`);
    }
  }
  if (Object.keys(post.syndication).length > 0) {
    lines.push("syndication:");
    for (const [target, entry] of Object.entries(post.syndication)) {
      lines.push(`  ${yamlString(target)}:`);
      lines.push(`    status: ${yamlString(entry.status)}`);
      if (entry.url) lines.push(`    url: ${yamlString(entry.url)}`);
      if (entry.error) lines.push(`    error: ${yamlString(entry.error)}`);
      if (entry.publishedAt) lines.push(`    publishedAt: ${yamlString(entry.publishedAt)}`);
    }
  }
  lines.push("---", "", post.markdown.trimEnd(), "");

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
    content: lines.join("\n"),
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
  const lines: string[] = ["---", `title: ${yamlString(item.title)}`];
  if (item.status !== "published") lines.push(`status: ${item.status}`);
  lines.push(`updated: ${item.updatedAt}`);
  for (const [key, value] of Object.entries(item.fields)) {
    if (typeof value === "boolean") lines.push(`${key}: ${value ? "true" : "false"}`);
    else if (typeof value === "number") lines.push(`${key}: ${value}`);
    else lines.push(`${key}: ${yamlString(value)}`);
  }
  lines.push("---");
  if (item.markdown.trim()) {
    lines.push("", item.markdown.trimEnd());
  }
  lines.push("");
  return {
    path: `content/collections/${item.collectionName}/${item.slug}.md`,
    content: lines.join("\n"),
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
