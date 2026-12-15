import type { CreatePostInput, PostPhoto, PostVideo, UpdatePostInput } from "../db/posts.js";
import { escapeRawHtmlInMarkdown } from "./markdown.js";

/**
 * Post input from clients without the `admin` scope (Micropub apps, MCP
 * agents and tokens limited to create/update) is reduced to the fields a
 * writing app needs, and any raw HTML in its Markdown is shown as text.
 * Owner-only fields such as `urlPath`, `syndication`, `meta` and `replyTarget`
 * are dropped so a narrow token cannot place script on the site or steer
 * server-side fetches.
 */

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === "string");
}

function photoList(value: unknown): PostPhoto[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const photos: PostPhoto[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.url !== "string") continue;
    photos.push({
      url: raw.url,
      ...(typeof raw.alt === "string" ? { alt: raw.alt } : {}),
    });
  }
  return photos;
}

function videoList(value: unknown): PostVideo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const videos: PostVideo[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.url !== "string") continue;
    videos.push({
      url: raw.url,
      ...(typeof raw.poster === "string" ? { poster: raw.poster } : {}),
      ...(typeof raw.alt === "string" ? { alt: raw.alt } : {}),
    });
  }
  return videos;
}

function statusOf(value: unknown): CreatePostInput["status"] {
  return value === "draft" || value === "published" || value === "scheduled" ? value : undefined;
}

function withoutUndefined<T extends object>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as T;
}

export function limitUntrustedCreateInput(input: Record<string, unknown>): CreatePostInput {
  const kind = input.kind === "page" || input.kind === "reply" ? input.kind : "post";
  return withoutUndefined<CreatePostInput>({
    kind,
    slug: optionalString(input.slug),
    title: nullableString(input.title),
    markdown: escapeRawHtmlInMarkdown(typeof input.markdown === "string" ? input.markdown : ""),
    status: statusOf(input.status),
    publishedAt: nullableString(input.publishedAt),
    categories: stringList(input.categories),
    photos: photoList(input.photos),
    videos: videoList(input.videos),
    poster: nullableString(input.poster),
    inReplyTo: nullableString(input.inReplyTo),
    syndicateTo: stringList(input.syndicateTo),
  });
}

/** `existingMarkdown` is the post's current Markdown, whose own raw HTML may be kept. */
export function limitUntrustedUpdateInput(input: Record<string, unknown>, existingMarkdown: string): UpdatePostInput {
  return withoutUndefined<UpdatePostInput>({
    syndicateTo: stringList(input.syndicateTo),
    slug: optionalString(input.slug),
    title: nullableString(input.title),
    markdown: typeof input.markdown === "string" ? escapeRawHtmlInMarkdown(input.markdown, existingMarkdown) : undefined,
    status: statusOf(input.status),
    publishedAt: nullableString(input.publishedAt),
    categories: stringList(input.categories),
    photos: photoList(input.photos),
    videos: videoList(input.videos),
    poster: nullableString(input.poster),
  });
}
