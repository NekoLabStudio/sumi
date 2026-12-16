import type { AppContext } from "../core/context.js";
import { SUMI_VERSION } from "../env.js";
import { getSiteSettings } from "../db/site.js";
import {
  createPost,
  deletePost,
  getPostByUrlPath,
  listCategories,
  listPosts,
  updatePost,
  type PostPhoto,
  type PostRecord,
  type PostStatus,
  type PostVideo,
} from "../db/posts.js";
import { hasScope } from "../auth/middleware.js";
import { escapeRawHtmlInMarkdown } from "../content/markdown.js";
import { scheduleNextAlarm, triggerPostDeletedHooks, triggerPostPublishedHooks } from "../jobs/runner.js";
import { extractMediaKeysFromPost, pruneUnusedMediaKeys } from "../media/cleanup.js";

function toMicroformat(post: PostRecord, siteUrl: string) {
  return {
    type: ["h-entry"],
    properties: {
      uid: [post.id],
      url: [`${siteUrl}${post.urlPath}`],
      ...(post.title ? { name: [post.title] } : {}),
      content: [post.markdown],
      published: post.publishedAt ? [post.publishedAt] : [],
      category: post.categories,
      photo: post.photos.map((p) => (p.alt ? { value: p.url, alt: p.alt } : p.url)),
      ...(post.videos.length > 0 ? { video: post.videos.map((v) => v.url) } : {}),
      "post-status": [post.status],
    },
  };
}

function normalizePhotos(raw: unknown): PostPhoto[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const photos: PostPhoto[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      photos.push({ url: item.trim() });
    } else if (item && typeof item === "object" && "value" in item) {
      const obj = item as { value?: unknown; alt?: unknown };
      if (typeof obj.value === "string" && obj.value.trim()) {
        photos.push({
          url: obj.value.trim(),
          alt: typeof obj.alt === "string" ? obj.alt : undefined,
        });
      }
    }
  }
  return photos;
}

function normalizeVideos(raw: unknown): PostVideo[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const videos: PostVideo[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      videos.push({ url: item.trim() });
    } else if (item && typeof item === "object" && "value" in item) {
      const obj = item as { value?: unknown; poster?: unknown; alt?: unknown };
      if (typeof obj.value === "string" && obj.value.trim()) {
        videos.push({
          url: obj.value.trim(),
          poster: typeof obj.poster === "string" ? obj.poster : undefined,
          alt: typeof obj.alt === "string" ? obj.alt : undefined,
        });
      }
    }
  }
  return videos;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function stringArray(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return [];
}

export async function handleMicropubGet(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const q = c.req.query("q");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const base = site.url || origin;

  if (q === "config") {
    return c.json({
      ...(runtime.media ? { "media-endpoint": `${base}/media` } : {}),
      "syndicate-to": site.syndicationConfig.targets.map((target) => ({
        uid: target,
        name: target,
      })),
      sumi: {
        version: SUMI_VERSION,
        api: `${base}/api/v1`,
        runtime: runtime.runtime,
        mediaEnabled: Boolean(runtime.media),
        features: site.features,
      },
    });
  }

  if (q === "category") {
    const categories = await listCategories(runtime.db);
    return c.json({ categories: categories.map((cat) => cat.name) });
  }

  if (q === "source") {
    const auth = c.get("auth")!;
    if (!hasScope(auth, "update")) {
      return c.json({ error: "insufficient_scope", error_description: "Missing scope: update" }, 403);
    }
    const targetUrl = c.req.query("url");
    if (targetUrl) {
      let path = targetUrl;
      if (targetUrl.startsWith("http")) {
        try {
          path = new URL(targetUrl).pathname;
        } catch {
          return c.json({ error: "invalid_request" }, 400);
        }
      }
      const post = await getPostByUrlPath(runtime.db, path, true);
      if (!post || post.status === "deleted") return c.json({ error: "not_found" }, 404);
      return c.json(toMicroformat(post, base));
    }
    const limit = Number(c.req.query("limit") ?? 20);
    const offset = Number(c.req.query("offset") ?? 0);
    const { items } = await listPosts(runtime.db, { kind: "post", status: "all", limit, offset });
    return c.json({ items: items.map((p) => toMicroformat(p, base)) });
  }

  return c.json({ error: "invalid_request", error_description: "Unsupported Micropub query." }, 400);
}

export async function handleMicropubPost(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = c.get("auth")!;
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const base = site.url || origin;
  const contentType = c.req.header("content-type") ?? "";

  if (contentType.includes("application/json")) {
    const body = (await c.req.json()) as Record<string, unknown>;
    const action = typeof body.action === "string" ? body.action : "create";

    if (action === "delete") {
      if (!hasScope(auth, "delete")) return c.json({ error: "insufficient_scope" }, 403);
      const url = typeof body.url === "string" ? body.url : "";
      if (!url) return c.json({ error: "invalid_request" }, 400);
      const path = url.startsWith("http") ? new URL(url).pathname : url;
      const existing = await getPostByUrlPath(runtime.db, path, true);
      if (!existing) return c.json({ error: "not_found" }, 404);
      const deleted = await deletePost(runtime.db, existing.id);
      if (deleted) {
        await triggerPostDeletedHooks(deleted, runtime);
        await pruneUnusedMediaKeys(runtime, extractMediaKeysFromPost(deleted));
      }
      return c.body(null, 204);
    }

    if (action === "update") {
      if (!hasScope(auth, "update")) return c.json({ error: "insufficient_scope" }, 403);
      const url = typeof body.url === "string" ? body.url : "";
      if (!url) return c.json({ error: "invalid_request" }, 400);
      const path = url.startsWith("http") ? new URL(url).pathname : url;
      const existing = await getPostByUrlPath(runtime.db, path, true);
      if (!existing) return c.json({ error: "not_found" }, 404);
      const prevKeys = extractMediaKeysFromPost(existing);

      const replace = (body.replace as Record<string, unknown> | undefined) ?? {};
      const rawStatus = "post-status" in replace ? firstString(replace["post-status"]) : undefined;
      const safeStatus: PostStatus | undefined =
        rawStatus === "draft" || rawStatus === "published" || rawStatus === "scheduled"
          ? rawStatus
          : undefined;
      const rawContent = "content" in replace ? firstString(replace.content) : undefined;
      const safeContent =
        rawContent !== undefined && !hasScope(auth, "admin")
          ? escapeRawHtmlInMarkdown(rawContent, existing.markdown)
          : rawContent;
      const updated = await updatePost(
        runtime.db,
        existing.id,
        {
          title: "name" in replace ? firstString(replace.name) ?? null : undefined,
          markdown: safeContent,
          categories: "category" in replace ? stringArray(replace.category) : undefined,
          photos: "photo" in replace ? normalizePhotos(replace.photo) : undefined,
          videos: "video" in replace ? normalizeVideos(replace.video) : undefined,
          status: safeStatus,
        },
        site.urlStyle,
        site.timezone
      );
      if (!updated) return c.json({ error: "not_found" }, 404);
      const nextKeys = extractMediaKeysFromPost(updated);
      const removedKeys = Array.from(prevKeys).filter((k) => !nextKeys.has(k));
      if (removedKeys.length > 0) {
        await pruneUnusedMediaKeys(runtime, removedKeys);
      }
      if (updated.status === "published") {
        await triggerPostPublishedHooks(updated, runtime, { firstPublish: existing.status !== "published" });
      }
      return c.body(null, 204);
    }

    if (!hasScope(auth, "create")) return c.json({ error: "insufficient_scope" }, 403);
    const props = (body.properties as Record<string, unknown> | undefined) ?? {};
    const contentRaw = props.content;
    const rawMarkdown =
      firstString(contentRaw) ??
      (Array.isArray(contentRaw) && contentRaw[0] && typeof contentRaw[0] === "object" && "html" in contentRaw[0]
        ? String((contentRaw[0] as { html: unknown }).html)
        : "");
    const markdown = hasScope(auth, "admin") ? rawMarkdown : escapeRawHtmlInMarkdown(rawMarkdown);
    const title = firstString(props.name) ?? null;
    const slug = firstString(props["mp-slug"]);
    const publishedAt = firstString(props.published);
    const statusRaw = firstString(props["post-status"]);
    const status: PostStatus = statusRaw === "draft" ? "draft" : "published";
    const syndicateTo = "mp-syndicate-to" in props ? stringArray(props["mp-syndicate-to"]) : undefined;
    const inReplyTo = firstString(props["in-reply-to"]) ?? null;
    const kind = inReplyTo && !title ? "reply" : "post";

    const created = await createPost(
      runtime.db,
      {
        kind,
        title,
        markdown,
        slug,
        publishedAt,
        status,
        inReplyTo,
        syndicateTo,
        categories: stringArray(props.category),
        photos: normalizePhotos(props.photo),
        videos: normalizeVideos(props.video),
      },
      site.urlStyle,
      site.timezone
    );

    if (created.status === "published") {
      await triggerPostPublishedHooks(created, runtime, { firstPublish: true });
    } else if (created.status === "scheduled") {
      await scheduleNextAlarm(runtime);
    }

    const location = `${base}${created.urlPath}`;
    return new Response(JSON.stringify({ id: created.id, url: location }), {
      status: 201,
      headers: {
        "content-type": "application/json; charset=utf-8",
        location,
      },
    });
  }

  // Form-encoded Micropub
  const form = await c.req.parseBody({ all: true });
  const action = firstString(form.action) ?? "create";
  if (action === "delete") {
    if (!hasScope(auth, "delete")) return c.json({ error: "insufficient_scope" }, 403);
    const url = firstString(form.url) ?? "";
    if (!url) return c.json({ error: "invalid_request" }, 400);
    const path = url.startsWith("http") ? new URL(url).pathname : url;
    const existing = await getPostByUrlPath(runtime.db, path, true);
    if (!existing) return c.json({ error: "not_found" }, 404);
    const deleted = await deletePost(runtime.db, existing.id);
    if (deleted) {
      await triggerPostDeletedHooks(deleted, runtime);
      await pruneUnusedMediaKeys(runtime, extractMediaKeysFromPost(deleted));
    }
    return c.body(null, 204);
  }

  if (!hasScope(auth, "create")) return c.json({ error: "insufficient_scope" }, 403);
  const title = firstString(form.name) ?? null;
  const rawFormMarkdown = firstString(form.content) ?? "";
  const markdown = hasScope(auth, "admin") ? rawFormMarkdown : escapeRawHtmlInMarkdown(rawFormMarkdown);
  const slug = firstString(form["mp-slug"]);
  const publishedAt = firstString(form.published);
  const statusRaw = firstString(form["post-status"]);
  const status: PostStatus = statusRaw === "draft" ? "draft" : "published";
  const inReplyTo = firstString(form["in-reply-to"]) ?? null;
  const syndicateTo = "mp-syndicate-to" in form || "mp-syndicate-to[]" in form
    ? [...stringArray(form["mp-syndicate-to"]), ...stringArray(form["mp-syndicate-to[]"])]
    : undefined;
  const kind = inReplyTo && !title ? "reply" : "post";
  const categories = [...stringArray(form.category), ...stringArray(form["category[]"])];
  const photos = normalizePhotos(form.photo ?? form["photo[]"]);
  const videos = normalizeVideos(form.video ?? form["video[]"]);

  const created = await createPost(
    runtime.db,
    { kind, title, markdown, slug, publishedAt, status, inReplyTo, syndicateTo, categories, photos, videos },
    site.urlStyle,
    site.timezone
  );

  if (created.status === "published") {
    await triggerPostPublishedHooks(created, runtime, { firstPublish: true });
  } else if (created.status === "scheduled") {
    await scheduleNextAlarm(runtime);
  }

  const location = `${base}${created.urlPath}`;
  return new Response(JSON.stringify({ id: created.id, url: location }), {
    status: 201,
    headers: {
      "content-type": "application/json; charset=utf-8",
      location,
    },
  });
}
