import type { AppContext } from "../core/context.js";
import { SUMI_VERSION } from "../env.js";
import { hasScope, resolveAuth, type AuthContext } from "../auth/middleware.js";
import { escapeRawHtmlInMarkdown } from "../content/markdown.js";
import { getSiteSettings, updateSiteSettings, type SiteSettingsPatch } from "../db/site.js";
import { syncPdsProfileFromSite } from "../pds/bridge.js";
import {
  createPost,
  findPostBySlug,
  getPostById,
  listPosts,
  updatePost,
  type PostKind,
  type PostStatus,
} from "../db/posts.js";
import {
  listCollectionItems,
  listCollections,
  upsertCollectionItem,
  type CollectionFieldValue,
} from "../collections/db.js";
import { listAllWebmentions, updateWebmentionStatus } from "../webmentions/db.js";
import { getAllBackupsStatus } from "../backups/engine.js";
import { scheduleNextAlarm, triggerPostPublishedHooks } from "../jobs/runner.js";
import { McpServer, mcpJson, mcpText, type McpResourceDefinition, type McpToolDefinition } from "./protocol.js";

interface WebMcpContext {
  c: AppContext;
  auth: AuthContext;
  origin: string;
}

function requireToolScope(auth: AuthContext, scope: string): void {
  if (!hasScope(auth, scope)) {
    throw new Error(`Insufficient permissions: requires '${scope}' scope.`);
  }
}

function asString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function asStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
}

async function resolvePostByIdOrSlug(
  ctx: WebMcpContext,
  idOrSlug: string,
  kind?: PostKind
) {
  const db = ctx.c.get("runtime").db;
  const byId = await getPostById(db, idOrSlug);
  if (byId && byId.status !== "deleted") return byId;

  const kinds: PostKind[] = kind ? [kind] : ["post", "page"];
  for (const k of kinds) {
    const match = await findPostBySlug(db, k, idOrSlug);
    if (match) return match;
  }
  return null;
}

const WEB_MCP_TOOLS: McpToolDefinition<WebMcpContext>[] = [
  {
    name: "site_info",
    description: "Read the website's current title, URL, author, description, active theme, categories and post counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (_args, ctx) => {
      const runtime = ctx.c.get("runtime");
      const [site, posts, pages, drafts] = await Promise.all([
        getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin),
        listPosts(runtime.db, { kind: "post", status: "published", limit: 1 }),
        listPosts(runtime.db, { kind: "page", status: "published", limit: 1 }),
        listPosts(runtime.db, { kind: "post", status: "draft", limit: 1 }),
      ]);
      return mcpJson({
        engineVersion: SUMI_VERSION,
        runtime: runtime.runtime,
        site: {
          title: site.title,
          url: site.url,
          author: site.author,
          description: site.description,
          lang: site.lang,
          themeId: site.themeId,
          urlStyle: site.urlStyle,
          postsPerPage: site.postsPerPage,
          categories: site.categories,
          navigation: site.navigation,
        },
        counts: {
          publishedPosts: posts.total,
          publishedPages: pages.total,
          drafts: drafts.total,
        },
      });
    },
  },
  {
    name: "site_update",
    description: "Update website settings such as title, description (about), author, active theme or categories.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Website title." },
        description: { type: "string", description: "Short description shown on the site and profiles." },
        author: { type: "string", description: "Optional author display name; defaults to the site name when blank." },
        themeId: { type: "string", description: "Active theme ID (e.g. 'editorial', 'minimal' or a custom theme ID)." },
        categories: {
          type: "array",
          items: { type: "string" },
          description: "Ordered list of site categories.",
        },
      },
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: async (args, ctx) => {
      requireToolScope(ctx.auth, "admin");
      const runtime = ctx.c.get("runtime");
      const patch: SiteSettingsPatch = {};
      if (asString(args.title) !== undefined) patch.title = asString(args.title);
      if (typeof args.description === "string") patch.description = args.description;
      if (asString(args.author) !== undefined) patch.author = asString(args.author);
      if (asString(args.themeId) !== undefined) patch.themeId = asString(args.themeId);
      const categories = asStringArray(args.categories);
      if (categories !== undefined) patch.categories = categories;

      if (Object.keys(patch).length === 0) {
        return mcpText("Provide at least one setting to update.", true);
      }

      const updated = await updateSiteSettings(runtime.db, patch, runtime.config.siteUrl ?? ctx.origin);
      if (updated.features.atprotoPds) {
        try {
          await syncPdsProfileFromSite(runtime, updated, { fallbackOrigin: ctx.origin });
        } catch {
          // Non-fatal
        }
      }
      return mcpJson({
        title: updated.title,
        description: updated.description,
        author: updated.author,
        themeId: updated.themeId,
        categories: updated.categories,
      });
    },
  },
  {
    name: "posts_list",
    description: "List posts or static pages on the site, optionally filtered by status, category or search query.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["post", "page"], description: "Entry kind. Defaults to 'post'." },
        status: {
          type: "string",
          enum: ["all", "published", "draft", "scheduled"],
          description: "Status filter. Defaults to 'all'.",
        },
        category: { type: "string", description: "Optional category name filter." },
        query: { type: "string", description: "Optional case-insensitive substring filter on title and body." },
        limit: { type: "number", description: "Maximum number of results (1-100). Defaults to 20." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (args, ctx) => {
      const runtime = ctx.c.get("runtime");
      const kind: PostKind = args.kind === "page" ? "page" : "post";
      const isAdmin = hasScope(ctx.auth, "admin");
      const requestedStatus: PostStatus | "all" =
        args.status === "published" || args.status === "draft" || args.status === "scheduled" ? args.status : "all";
      const status: PostStatus | "all" = isAdmin ? requestedStatus : "published";
      const limit = Math.max(1, Math.min(100, typeof args.limit === "number" ? Math.floor(args.limit) : 20));
      const category = asString(args.category);
      const query = asString(args.query)?.toLowerCase();

      const listed = await listPosts(runtime.db, {
        kind,
        status,
        category,
        limit: query ? 100 : limit,
      });

      const filtered = query
        ? listed.items.filter(
            (p) =>
              (p.title ?? "").toLowerCase().includes(query) ||
              p.slug.toLowerCase().includes(query) ||
              p.markdown.toLowerCase().includes(query)
          )
        : listed.items;

      return mcpJson({
        total: query ? filtered.length : listed.total,
        items: filtered.slice(0, limit).map((p) => ({
          id: p.id,
          kind: p.kind,
          slug: p.slug,
          urlPath: p.urlPath,
          title: p.title,
          status: p.status,
          publishedAt: p.publishedAt,
          categories: p.categories,
          excerpt: p.markdown.replace(/\s+/g, " ").slice(0, 180),
        })),
      });
    },
  },
  {
    name: "posts_get",
    description: "Fetch the full Markdown content and metadata of a post or page by its ID or slug.",
    inputSchema: {
      type: "object",
      properties: {
        idOrSlug: { type: "string", description: "Post/page ID or slug." },
      },
      required: ["idOrSlug"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (args, ctx) => {
      const idOrSlug = asString(args.idOrSlug);
      if (!idOrSlug) return mcpText("idOrSlug is required.", true);
      const post = await resolvePostByIdOrSlug(ctx, idOrSlug);
      if (!post || (!hasScope(ctx.auth, "admin") && post.status !== "published")) {
        return mcpText(`No post or page found for '${idOrSlug}'.`, true);
      }
      return mcpJson({
        id: post.id,
        kind: post.kind,
        slug: post.slug,
        urlPath: post.urlPath,
        title: post.title,
        status: post.status,
        publishedAt: post.publishedAt,
        updatedAt: post.updatedAt,
        categories: post.categories,
        markdown: post.markdown,
      });
    },
  },
  {
    name: "posts_create",
    description:
      "Create a new blog post or static page. Defaults to status 'draft' for safety; set status to 'published' or 'scheduled' only when explicitly asked.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["post", "page"], description: "Entry kind. Defaults to 'post'." },
        title: { type: "string", description: "Optional title (omit for short microblog notes)." },
        markdown: { type: "string", description: "Markdown body of the post or page." },
        slug: { type: "string", description: "Optional custom URL slug." },
        status: {
          type: "string",
          enum: ["draft", "published", "scheduled"],
          description: "Defaults to 'draft'.",
        },
        publishedAt: { type: "string", description: "Optional ISO-8601 date/time (required for scheduled posts)." },
        categories: {
          type: "array",
          items: { type: "string" },
          description: "Optional category names.",
        },
      },
      required: ["markdown"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      requireToolScope(ctx.auth, "create");
      const runtime = ctx.c.get("runtime");
      const rawMarkdown = typeof args.markdown === "string" ? args.markdown : "";
      if (!rawMarkdown.trim()) return mcpText("markdown body is required.", true);
      const markdown = hasScope(ctx.auth, "admin") ? rawMarkdown : escapeRawHtmlInMarkdown(rawMarkdown);

      const kind: PostKind = args.kind === "page" ? "page" : "post";
      const status: PostStatus =
        args.status === "published" || args.status === "scheduled" ? args.status : "draft";
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);

      const created = await createPost(
        runtime.db,
        {
          kind,
          title: asString(args.title) ?? null,
          slug: asString(args.slug),
          markdown,
          status,
          publishedAt: asString(args.publishedAt),
          categories: asStringArray(args.categories) ?? [],
        },
        site.urlStyle,
        site.timezone
      );

      if (created.status === "published") {
        await triggerPostPublishedHooks(created, runtime, { firstPublish: true });
      } else if (created.status === "scheduled") {
        await scheduleNextAlarm(runtime);
      }

      return mcpJson({
        id: created.id,
        kind: created.kind,
        slug: created.slug,
        urlPath: created.urlPath,
        url: `${site.url || ctx.origin}${created.urlPath}`,
        title: created.title,
        status: created.status,
        publishedAt: created.publishedAt,
      });
    },
  },
  {
    name: "posts_update",
    description: "Update an existing post or page by ID or slug (title, markdown, status, categories or publishedAt).",
    inputSchema: {
      type: "object",
      properties: {
        idOrSlug: { type: "string", description: "Post/page ID or slug." },
        title: { type: "string", description: "Updated title." },
        markdown: { type: "string", description: "Updated Markdown body." },
        status: { type: "string", enum: ["draft", "published", "scheduled"], description: "Updated status." },
        publishedAt: { type: "string", description: "Updated ISO-8601 publish date." },
        categories: {
          type: "array",
          items: { type: "string" },
          description: "Updated category list.",
        },
      },
      required: ["idOrSlug"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      requireToolScope(ctx.auth, "update");
      const runtime = ctx.c.get("runtime");
      const idOrSlug = asString(args.idOrSlug);
      if (!idOrSlug) return mcpText("idOrSlug is required.", true);
      const existing = await resolvePostByIdOrSlug(ctx, idOrSlug);
      if (!existing) return mcpText(`No post or page found for '${idOrSlug}'.`, true);

      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      const updated = await updatePost(
        runtime.db,
        existing.id,
        {
          ...(typeof args.title === "string" ? { title: args.title.trim() || null } : {}),
          ...(typeof args.markdown === "string"
            ? { markdown: hasScope(ctx.auth, "admin") ? args.markdown : escapeRawHtmlInMarkdown(args.markdown, existing.markdown) }
            : {}),
          ...(args.status === "draft" || args.status === "published" || args.status === "scheduled"
            ? { status: args.status }
            : {}),
          ...(asString(args.publishedAt) ? { publishedAt: asString(args.publishedAt) } : {}),
          ...(asStringArray(args.categories) !== undefined ? { categories: asStringArray(args.categories) } : {}),
        },
        site.urlStyle,
        site.timezone
      );
      if (!updated) return mcpText("Failed to update post.", true);

      if (updated.status === "published") {
        await triggerPostPublishedHooks(updated, runtime, { firstPublish: existing.status !== "published" });
      } else if (updated.status === "scheduled") {
        await scheduleNextAlarm(runtime);
      }

      return mcpJson({
        id: updated.id,
        slug: updated.slug,
        urlPath: updated.urlPath,
        title: updated.title,
        status: updated.status,
        publishedAt: updated.publishedAt,
      });
    },
  },
  {
    name: "lists_list",
    description: "List all curated lists (collections) on the site, such as reading lists, wishlists or bookmarks.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (_args, ctx) => {
      const isAdmin = hasScope(ctx.auth, "admin");
      const lists = (await listCollections(ctx.c.get("runtime").db)).filter(
        (l) => isAdmin || l.visibility === "public"
      );
      return mcpJson(
        lists.map((l) => ({
          name: l.name,
          title: l.title,
          description: l.description,
          path: l.path,
          visibility: l.visibility,
          fields: l.fields,
        }))
      );
    },
  },
  {
    name: "lists_items",
    description: "List items inside a specific curated list (collection).",
    inputSchema: {
      type: "object",
      properties: {
        listName: { type: "string", description: "Collection name (e.g. 'books')." },
      },
      required: ["listName"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (args, ctx) => {
      const listName = asString(args.listName);
      if (!listName) return mcpText("listName is required.", true);
      const isAdmin = hasScope(ctx.auth, "admin");
      if (!isAdmin) {
        const allLists = await listCollections(ctx.c.get("runtime").db);
        const col = allLists.find((l) => l.name === listName);
        if (!col || col.visibility !== "public") {
          return mcpText(`List '${listName}' not found.`, true);
        }
      }
      const items = await listCollectionItems(ctx.c.get("runtime").db, listName, {
        includeDrafts: isAdmin,
      });
      return mcpJson(
        items.map((i) => ({
          slug: i.slug,
          title: i.title,
          status: i.status,
          fields: i.fields,
          markdown: i.markdown,
        }))
      );
    },
  },
  {
    name: "lists_add_item",
    description: "Add an item to an existing curated list (collection).",
    inputSchema: {
      type: "object",
      properties: {
        listName: { type: "string", description: "Target list name (e.g. 'books')." },
        title: { type: "string", description: "Item title." },
        markdown: { type: "string", description: "Optional notes in Markdown." },
        fields: {
          type: "object",
          description: "Optional structured field values matching the list schema (e.g. author, url, status).",
        },
        status: { type: "string", enum: ["published", "draft"], description: "Defaults to 'published'." },
      },
      required: ["listName", "title"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      requireToolScope(ctx.auth, "admin");
      const listName = asString(args.listName);
      const title = asString(args.title);
      if (!listName || !title) return mcpText("listName and title are required.", true);
      const fields: Record<string, CollectionFieldValue> = {};
      if (args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)) {
        for (const [k, v] of Object.entries(args.fields as Record<string, unknown>)) {
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
            fields[k] = v;
          }
        }
      }
      const created = await upsertCollectionItem(ctx.c.get("runtime").db, listName, {
        title,
        markdown: typeof args.markdown === "string" ? args.markdown : "",
        fields,
        status: args.status === "draft" ? "draft" : "published",
      });
      return mcpJson({
        slug: created.slug,
        title: created.title,
        status: created.status,
        fields: created.fields,
      });
    },
  },
  {
    name: "replies_list",
    description: "List incoming webmentions, comments and social replies for moderation.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["all", "pending", "approved", "rejected"],
          description: "Filter by moderation status. Defaults to 'pending'.",
        },
        limit: { type: "number", description: "Maximum number of replies to return (1-100). Defaults to 25." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (args, ctx) => {
      requireToolScope(ctx.auth, "admin");
      const status =
        args.status === "all" || args.status === "approved" || args.status === "rejected" ? args.status : "pending";
      const limit = Math.max(1, Math.min(100, typeof args.limit === "number" ? Math.floor(args.limit) : 25));
      const items = await listAllWebmentions(
        ctx.c.get("runtime").db,
        status === "all" ? undefined : status
      );
      return mcpJson(
        items.slice(0, limit).map((m) => ({
          id: m.id,
          postId: m.postId,
          kind: m.kind,
          status: m.status,
          authorName: m.authorName,
          authorUrl: m.authorUrl,
          sourceUrl: m.sourceUrl,
          contentText: m.contentText,
          publishedAt: m.publishedAt,
        }))
      );
    },
  },
  {
    name: "replies_moderate",
    description: "Approve or reject an incoming reply or webmention by ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Reply/webmention ID." },
        status: { type: "string", enum: ["approved", "rejected"], description: "New moderation status." },
      },
      required: ["id", "status"],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    handler: async (args, ctx) => {
      requireToolScope(ctx.auth, "admin");
      const id = asString(args.id);
      if (!id) return mcpText("id is required.", true);
      if (args.status !== "approved" && args.status !== "rejected") {
        return mcpText("status must be 'approved' or 'rejected'.", true);
      }
      const ok = await updateWebmentionStatus(ctx.c.get("runtime").db, id, args.status);
      if (!ok) return mcpText(`Reply '${id}' not found.`, true);
      return mcpJson({ id, status: args.status });
    },
  },
  {
    name: "backup_status",
    description: "Check encrypted backup recovery key status and S3 / Google Drive schedule and last run results.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (_args, ctx) => {
      requireToolScope(ctx.auth, "admin");
      const status = await getAllBackupsStatus(ctx.c.get("runtime").db);
      return mcpJson(status);
    },
  },
];

const WEB_MCP_RESOURCES: McpResourceDefinition<WebMcpContext>[] = [
  {
    uri: "sumi://site/info",
    name: "Site information",
    description: "Current website title, author, description, active theme and categories.",
    mimeType: "application/json",
    read: async (ctx) => {
      const runtime = ctx.c.get("runtime");
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      return {
        mimeType: "application/json",
        text: JSON.stringify(
          {
            title: site.title,
            url: site.url,
            author: site.author,
            description: site.description,
            themeId: site.themeId,
            categories: site.categories,
          },
          null,
          2
        ),
      };
    },
  },
  {
    uri: "sumi://site/recent-posts",
    name: "Recent published posts",
    description: "The 15 most recently published posts on this site.",
    mimeType: "application/json",
    read: async (ctx) => {
      const runtime = ctx.c.get("runtime");
      const listed = await listPosts(runtime.db, { kind: "post", status: "published", limit: 15 });
      return {
        mimeType: "application/json",
        text: JSON.stringify(
          listed.items.map((p) => ({
            id: p.id,
            title: p.title,
            slug: p.slug,
            urlPath: p.urlPath,
            publishedAt: p.publishedAt,
            categories: p.categories,
          })),
          null,
          2
        ),
      };
    },
  },
];

const webMcpServer = new McpServer<WebMcpContext>({
  name: "sumi-site",
  version: SUMI_VERSION,
  instructions:
    "Connected to a live Sumi personal website. Use posts_create with status 'draft' unless the owner explicitly asks to publish immediately.",
  tools: WEB_MCP_TOOLS,
  resources: WEB_MCP_RESOURCES,
});

function setCorsHeaders(c: AppContext): void {
  c.header("access-control-allow-origin", "*");
  c.header("access-control-allow-methods", "POST, GET, DELETE, OPTIONS");
  c.header("access-control-allow-headers", "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id");
  c.header("access-control-expose-headers", "WWW-Authenticate, MCP-Protocol-Version");
}

export function handleMcpOptions(c: AppContext): Response {
  setCorsHeaders(c);
  return c.body(null, 204);
}

export function handleMcpMethodNotAllowed(c: AppContext): Response {
  setCorsHeaders(c);
  c.header("allow", "POST, OPTIONS");
  return c.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Stateless MCP server: send JSON-RPC requests via POST /mcp." },
    },
    405
  );
}

export async function handleMcpPost(c: AppContext): Promise<Response> {
  setCorsHeaders(c);
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const base = (site.url || origin).replace(/\/+$/, "");

  // Remote MCP uses Bearer tokens only (no session cookie CSRF surface)
  const auth = await resolveAuth(c, { allowCookie: false });
  if (!auth) {
    c.header("www-authenticate", `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
    return c.json(
      {
        error: "unauthorized",
        error_description: "Authentication required. Connect via OAuth 2.1 or pass a Bearer token.",
      },
      401
    );
  }

  const contentType = (c.req.header("content-type") ?? "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Unsupported Media Type: expected application/json." },
      },
      415
    );
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: expected valid JSON." },
      },
      400
    );
  }

  const ctx: WebMcpContext = { c, auth, origin };

  // JSON-RPC batch support (bounded to prevent request amplification)
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch." } },
        400
      );
    }
    if (body.length > 20) {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch exceeds maximum of 20 requests." } },
        400
      );
    }
    const responses = [];
    for (const item of body) {
      const res = await webMcpServer.handleMessage(item, ctx);
      if (res !== null) responses.push(res);
    }
    if (responses.length === 0) {
      return c.body(null, 202);
    }
    return c.json(responses, 200);
  }

  const response = await webMcpServer.handleMessage(body, ctx);
  if (response === null) {
    return c.body(null, 202);
  }
  return c.json(response, 200);
}
