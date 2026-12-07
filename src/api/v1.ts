import type { AppContext } from "../core/context.js";
import { SUMI_VERSION } from "../env.js";
import { hasScope } from "../auth/middleware.js";
import { sanitizeUntrustedHtml } from "../content/safe-html.js";
import { isActivityPubHandleLocked, isValidActivityPubHandle } from "../activitypub/federation.js";
import { MIGRATIONS, runMigrations } from "../db/migrations.js";
import { getSiteSettings, isFreeSubdomainUrl, updateSiteSettings, type SiteSettingsPatch } from "../db/site.js";
import { listProviderSummaries } from "../syndication/credentials.js";
import {
  createPost,
  deletePost,
  getPostById,
  listPosts,
  updatePost,
  type CreatePostInput,
  type PostKind,
  type PostStatus,
  type UpdatePostInput,
} from "../db/posts.js";
import { createBearerToken, getOwnerAuth, listActiveTokens, listPasskeys, revokeToken } from "../db/auth.js";
import { listRecentJobs } from "../db/jobs.js";
import {
  collectCustomThemeExportEntries,
  deleteCustomTheme,
  saveCustomTheme,
  ThemeStorageRequiredError,
  ThemeValidationError,
  type ThemeManifest,
} from "../db/themes.js";
import { normalizeGitHubRepo } from "../github/client.js";
import { isBuiltinThemeId, listAllThemes } from "../themes/registry.js";
import { buildExportBundle } from "../content/export.js";
import { listCollectionItems, listCollections } from "../collections/db.js";
import { buildZipArchive, type ZipEntryInput } from "../content/zip.js";
import { importV2Bundle, type ImportV2Payload } from "../content/import-v2.js";
import { slugify } from "../content/slug.js";
import { renderMarkdown } from "../content/markdown.js";
import { extractMediaKeysFromPost, extractMediaKeysFromText, pruneUnusedMediaKeys } from "../media/cleanup.js";
import { runScheduledTasks, scheduleNextAlarm, triggerPostDeletedHooks, triggerPostPublishedHooks } from "../jobs/runner.js";
import { ensurePdsRelayAnnouncedOnce } from "../pds/repo.js";
import { syncPdsProfileFromSite } from "../pds/bridge.js";

export async function handleHealth(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  return c.json({
    ok: true,
    engineVersion: SUMI_VERSION,
    runtime: runtime.runtime,
  });
}

export async function handleStatus(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const [site, passkeys, owner, apHandleLocked] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listPasskeys(runtime.db),
    getOwnerAuth(runtime.db),
    isActivityPubHandleLocked(runtime.db),
  ]);
  const { configuredMap, bufferFreshness } = await listProviderSummaries(runtime, site);
  const hasPassword = Boolean(owner.passwordHash);
  await ensurePdsRelayAnnouncedOnce(runtime, site, origin).catch(() => {});

  return c.json({
    engineVersion: SUMI_VERSION,
    runtime: runtime.runtime,
    latestMigration: MIGRATIONS[MIGRATIONS.length - 1]?.id ?? null,
    capabilities: {
      mediaEnabled: Boolean(runtime.media),
      r2Enabled: runtime.runtime === "cloudflare" && Boolean(runtime.media),
      imagesEnabled: runtime.images.available,
      collectionsEnabled: true,
      reservationsEnabled: true,
      passkeyCount: passkeys.length,
      hasPassword,
      hasOwnerLogin: passkeys.length > 0 || hasPassword,
      features: site.features,
      configuredSyndicationProviders: configuredMap,
      bufferFreshness,
    },
    site: {
      ...site,
      activitypubHandleLocked: apHandleLocked,
    },
  });
}

export async function handleMigrate(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const result = await runMigrations(runtime.db);
  try {
    const origin = new URL(c.req.url).origin;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
    await ensurePdsRelayAnnouncedOnce(runtime, site, origin);
    await syncPdsProfileFromSite(runtime, site, { fallbackOrigin: origin });
  } catch {
    // Non-fatal: never block schema migrations on external relay availability
  }
  return c.json({ ok: true, ...result });
}

export async function handleListJobsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const jobs = await listRecentJobs(runtime.db, 50);
  return c.json({ items: jobs });
}

export async function handleRunJobsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const summary = await runScheduledTasks(runtime);
  return c.json({ ok: true, ...summary });
}

export async function handleListPostsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const kindParam = c.req.query("kind");
  const kind: PostKind =
    kindParam === "page" ? "page" : kindParam === "reply" ? "reply" : "post";
  const statusParam = c.req.query("status");
  const status: PostStatus | "all" =
    statusParam === "draft" || statusParam === "scheduled" || statusParam === "published" ? statusParam : "all";
  const limit = Number(c.req.query("limit") ?? 50);
  const offset = Number(c.req.query("offset") ?? 0);
  const category = c.req.query("category");

  const result = await listPosts(runtime.db, { kind, status, limit, offset, category });
  return c.json(result);
}

export async function handleGetPostApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const post = await getPostById(runtime.db, id);
  if (!post || post.status === "deleted") return c.json({ error: "not_found" }, 404);
  return c.json(post);
}

export async function handleCreatePostApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = c.get("auth");
  const isAdmin = Boolean(auth && hasScope(auth, "admin"));
  const body = (await c.req.json()) as CreatePostInput;
  if (typeof body.markdown !== "string") {
    return c.json({ error: "invalid_request", message: "markdown is required." }, 400);
  }
  const safeStatus =
    body.status === "draft" || body.status === "published" || body.status === "scheduled"
      ? body.status
      : undefined;
  const sanitizedInput: CreatePostInput = {
    ...body,
    markdown: isAdmin ? body.markdown : sanitizeUntrustedHtml(body.markdown),
    status: safeStatus,
    ...(isAdmin ? {} : { urlPath: undefined }),
  };
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const created = await createPost(runtime.db, sanitizedInput, site.urlStyle);
  if (created.status === "published") {
    await triggerPostPublishedHooks(created, runtime);
  } else if (created.status === "scheduled") {
    await scheduleNextAlarm(runtime);
  }
  return c.json(created, 201);
}

export async function handleUpdatePostApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = c.get("auth");
  const isAdmin = Boolean(auth && hasScope(auth, "admin"));
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const previous = await getPostById(runtime.db, id);
  if (!previous) return c.json({ error: "not_found" }, 404);
  const prevKeys = extractMediaKeysFromPost(previous);

  const body = (await c.req.json()) as UpdatePostInput;
  if (body.status !== undefined && body.status !== "draft" && body.status !== "published" && body.status !== "scheduled") {
    return c.json({ error: "invalid_status", message: "Status must be draft, published or scheduled." }, 400);
  }
  const sanitizedPatch: UpdatePostInput = {
    ...body,
    ...(typeof body.markdown === "string" && !isAdmin
      ? { markdown: sanitizeUntrustedHtml(body.markdown) }
      : {}),
  };
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const updated = await updatePost(runtime.db, id, sanitizedPatch, site.urlStyle);
  if (!updated) return c.json({ error: "not_found" }, 404);

  const nextKeys = extractMediaKeysFromPost(updated);
  const removedKeys = Array.from(prevKeys).filter((k) => !nextKeys.has(k));
  if (removedKeys.length > 0) {
    await pruneUnusedMediaKeys(runtime, removedKeys);
  }

  if (updated.status === "published") {
    await triggerPostPublishedHooks(updated, runtime);
  } else if (updated.status === "scheduled") {
    await scheduleNextAlarm(runtime);
  }
  return c.json(updated);
}

export async function handleDeletePostApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const previous = await getPostById(runtime.db, id);
  const deleted = await deletePost(runtime.db, id);
  if (!deleted) return c.json({ error: "not_found" }, 404);
  if (previous) {
    await triggerPostDeletedHooks(previous, runtime);
    await pruneUnusedMediaKeys(runtime, extractMediaKeysFromPost(previous));
  }
  return c.body(null, 204);
}

export async function handleGetSiteApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const [site, apHandleLocked] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    isActivityPubHandleLocked(runtime.db),
  ]);
  return c.json({
    ...site,
    activitypubHandleLocked: apHandleLocked,
  });
}

export async function handleUpdateSiteApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const body = (await c.req.json()) as SiteSettingsPatch;
  const origin = new URL(c.req.url).origin;
  const previous = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);

  const effectiveSiteUrl = body.url ?? previous.url ?? runtime.config.siteUrl ?? origin;
  if (isFreeSubdomainUrl(effectiveSiteUrl)) {
    if (!previous.features.activitypub && body.features?.activitypub === true) {
      return c.json(
        {
          error: "custom_domain_required",
          message:
            "Connect a custom domain before enabling Fediverse hosting, because your Fediverse identity is tied to your domain.",
        },
        400
      );
    }
    if (!previous.features.atprotoPds && body.features?.atprotoPds === true) {
      return c.json(
        {
          error: "custom_domain_required",
          message:
            "Connect a custom domain before enabling Atmosphere hosting, because your Atmosphere identity is tied to your domain.",
        },
        400
      );
    }
  }

  const apHandleLocked = await isActivityPubHandleLocked(runtime.db);
  const prevHandle = previous.activitypubConfig.handle.trim().toLowerCase();
  const prevDomain = (previous.activitypubConfig.domain ?? "").trim().toLowerCase();
  let handleChanged = false;
  if (body.activitypubConfig?.handle !== undefined) {
    const requestedHandle = body.activitypubConfig.handle.trim().toLowerCase();
    if (requestedHandle && requestedHandle !== prevHandle) {
      if (!isValidActivityPubHandle(requestedHandle)) {
        return c.json(
          {
            error: "invalid_handle",
            message: "Use lowercase letters, numbers, dots, hyphens or underscores for your Fediverse handle.",
          },
          400
        );
      }
      if (apHandleLocked) {
        return c.json(
          {
            error: "handle_locked",
            message:
              "Your Fediverse handle is locked once posts or followers exist, because changing it breaks federation.",
          },
          409
        );
      }
      handleChanged = true;
    }
  }
  if (body.activitypubConfig?.domain !== undefined) {
    const requestedDomain = (body.activitypubConfig.domain ?? "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "");
    if (requestedDomain !== prevDomain) {
      if (apHandleLocked) {
        return c.json(
          {
            error: "handle_locked",
            message:
              "Your Fediverse handle domain is locked once posts or followers exist, because changing it breaks federation.",
          },
          409
        );
      }
      handleChanged = true;
    }
  }

  const nextActivityPub = body.features?.activitypub ?? previous.features.activitypub;
  const nextAtprotoPds = body.features?.atprotoPds ?? previous.features.atprotoPds;
  if (nextActivityPub || nextAtprotoPds) {
    const incomingTargets = body.syndicationConfig?.targets ?? previous.syndicationConfig.targets;
    const filteredTargets = incomingTargets.filter((raw) => {
      const provider = raw.trim().toLowerCase().split(":")[0];
      if (nextActivityPub && provider === "mastodon") return false;
      if (nextAtprotoPds && provider === "bluesky") return false;
      return true;
    });
    if (filteredTargets.length !== incomingTargets.length) {
      body.syndicationConfig = {
        ...previous.syndicationConfig,
        ...body.syndicationConfig,
        targets: filteredTargets,
      };
    }
  }

  const updated = await updateSiteSettings(runtime.db, body, runtime.config.siteUrl ?? origin);
  if (handleChanged && prevHandle && prevHandle !== updated.activitypubConfig.handle) {
    await runtime.db.execute("DELETE FROM activitypub_keys WHERE actor_handle = ?", [prevHandle]);
  }
  if (previous.avatar && previous.avatar !== updated.avatar) {
    await pruneUnusedMediaKeys(runtime, extractMediaKeysFromText(previous.avatar));
  }
  if (updated.features.atprotoPds) {
    try {
      await syncPdsProfileFromSite(runtime, updated, { fallbackOrigin: origin });
    } catch {
      // Non-fatal: site settings are already persisted
    }
  }
  return c.json({
    ...updated,
    activitypubHandleLocked: apHandleLocked,
  });
}

export async function handleListThemesApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const themes = await listAllThemes(runtime.db);
  return c.json({ items: themes });
}

export async function handlePutThemeApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const rawId = c.req.param("id");
  if (!rawId) return c.json({ error: "invalid_request" }, 400);
  const id = slugify(rawId);
  if (!id || isBuiltinThemeId(id)) {
    return c.json({ error: "invalid_request", message: "Choose a custom theme id." }, 400);
  }

  const body = (await c.req.json()) as {
    name?: string;
    manifest?: Partial<ThemeManifest>;
    files?: Record<string, string>;
    source?: "custom" | "github";
    githubRepo?: string | null;
    githubBranch?: string | null;
  };

  if (!body.files || typeof body.files !== "object") {
    return c.json({ error: "invalid_request", message: "Theme files map is required." }, 400);
  }

  const name = body.name?.trim() || body.manifest?.name?.trim() || id;
  const manifest: ThemeManifest = {
    id,
    name,
    description: body.manifest?.description,
    author: body.manifest?.author,
    version: body.manifest?.version ?? "1.0.0",
    navigation: body.manifest?.navigation ?? true,
    settings: body.manifest?.settings ?? [],
    ...(body.manifest?.collections ? { collections: body.manifest.collections } : {}),
  };

  if (!runtime.media) {
    return c.json(
      {
        error: "media_storage_not_configured",
        message: "Custom themes require media storage (Cloudflare R2 on Cloudflare Workers).",
      },
      503
    );
  }

  let normalizedRepo: string | null = null;
  if (body.githubRepo) {
    normalizedRepo = normalizeGitHubRepo(body.githubRepo);
    if (!normalizedRepo) {
      return c.json({ error: "invalid_request", message: "Invalid GitHub repository format." }, 400);
    }
  }

  try {
    const saved = await saveCustomTheme(runtime.db, runtime.media, {
      id,
      name,
      source: body.source ?? "custom",
      manifest,
      files: body.files,
      githubRepo: normalizedRepo,
      githubBranch: body.githubBranch ?? null,
    });
    return c.json(saved);
  } catch (err) {
    if (err instanceof ThemeValidationError) {
      return c.json({ error: err.code, message: err.message }, 400);
    }
    throw err;
  }
}

export async function handleDeleteThemeApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const removed = await deleteCustomTheme(runtime.db, runtime.media, id);
  if (!removed) return c.json({ error: "not_found" }, 404);
  return c.body(null, 204);
}

export async function handleListTokensApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const tokens = await listActiveTokens(runtime.db);
  return c.json({ items: tokens });
}

export async function handleCreateTokenApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const body = (await c.req.json()) as { name?: string; scopes?: string[] };
  const name = body.name?.trim() || "App token";
  const scopes =
    Array.isArray(body.scopes) && body.scopes.length > 0 ? body.scopes : ["admin", "create", "update", "delete", "media"];
  const created = await createBearerToken(runtime.db, { name, scopes });
  return c.json(created, 201);
}

export async function handleRevokeTokenApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const revoked = await revokeToken(runtime.db, id);
  if (!revoked) return c.json({ error: "not_found" }, 404);
  return c.body(null, 204);
}

export async function handleExportApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const [site, postsRes, pagesRes, repliesRes, collections] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listPosts(runtime.db, { kind: "post", status: "all", limit: 500 }),
    listPosts(runtime.db, { kind: "page", status: "all", limit: 500 }),
    listPosts(runtime.db, { kind: "reply", status: "all", limit: 500 }),
    listCollections(runtime.db),
  ]);
  const collectionsWithItems = await Promise.all(
    collections.map(async (collection) => ({
      collection,
      items: await listCollectionItems(runtime.db, collection.name, { includeDrafts: true }),
    }))
  );

  const bundle = buildExportBundle(site, postsRes.items, pagesRes.items, repliesRes.items, collectionsWithItems);
  return c.json(bundle);
}

async function readMediaBytes(body: ReadableStream<Uint8Array> | Uint8Array): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function handleExportZipApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const [site, postsRes, pagesRes, repliesRes, collections] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listPosts(runtime.db, { kind: "post", status: "all", limit: 500 }),
    listPosts(runtime.db, { kind: "page", status: "all", limit: 500 }),
    listPosts(runtime.db, { kind: "reply", status: "all", limit: 500 }),
    listCollections(runtime.db),
  ]);

  const collectionsWithItems = await Promise.all(
    collections.map(async (collection) => ({
      collection,
      items: await listCollectionItems(runtime.db, collection.name, { includeDrafts: true }),
    }))
  );

  const bundle = buildExportBundle(site, postsRes.items, pagesRes.items, repliesRes.items, collectionsWithItems);
  const entries: ZipEntryInput[] = bundle.files.map((file) => ({
    path: file.path,
    data: file.content,
  }));

  if (runtime.media?.list) {
    const objects = await runtime.media.list("media/");
    for (const obj of objects) {
      const loaded = await runtime.media.get(obj.key);
      if (!loaded) continue;
      const zipPath = obj.key.startsWith("media/") ? `content/${obj.key}` : `content/media/${obj.key}`;
      entries.push({
        path: zipPath,
        data: await readMediaBytes(loaded.body),
      });
    }
  }

  const themeEntries = await collectCustomThemeExportEntries(runtime.db, runtime.media);
  for (const entry of themeEntries) {
    entries.push(entry);
  }

  const archive = buildZipArchive(entries);
  const buf = archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) as ArrayBuffer;
  return new Response(buf, {
    status: 200,
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="sumi-backup-${new Date().toISOString().slice(0, 10)}.zip"`,
      "cache-control": "no-store",
    },
  });
}

export async function handleImportApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const body = (await c.req.json()) as Partial<ImportV2Payload>;
  if (!Array.isArray(body.files)) {
    return c.json({ error: "invalid_request", message: "Expected { files: [...] }" }, 400);
  }
  const summary = await importV2Bundle(runtime, { files: body.files }, origin);
  return c.json(summary, 200);
}

export async function isOnboardingCompleted(db: AppContext["var"]["runtime"]["db"]): Promise<boolean> {
  const row = await db.first<{ value: string }>(
    "SELECT value FROM kv_store WHERE key = 'sumi:onboarding_completed'"
  );
  if (row) return row.value === "true";
  return false;
}

export async function setOnboardingCompleted(
  db: AppContext["var"]["runtime"]["db"],
  completed: boolean
): Promise<void> {
  await db.execute(
    `INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('sumi:onboarding_completed', ?, NULL)`,
    [completed ? "true" : "false"]
  );
}

export async function handleCompleteOnboardingApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  let patch: SiteSettingsPatch = {};
  try {
    patch = (await c.req.json()) as SiteSettingsPatch;
  } catch {
    patch = {};
  }
  const existingSite = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const onboardingSiteUrl = patch.url ?? existingSite.url ?? runtime.config.siteUrl ?? origin;
  if (isFreeSubdomainUrl(onboardingSiteUrl) && patch.features) {
    patch = {
      ...patch,
      features: {
        ...patch.features,
        ...(patch.features.activitypub === true && !existingSite.features.activitypub
          ? { activitypub: false }
          : {}),
        ...(patch.features.atprotoPds === true && !existingSite.features.atprotoPds
          ? { atprotoPds: false }
          : {}),
      },
    };
  }
  const site = Object.keys(patch).length > 0
    ? await updateSiteSettings(runtime.db, patch, runtime.config.siteUrl ?? origin)
    : existingSite;
  if (site.features.atprotoPds) {
    try {
      await syncPdsProfileFromSite(runtime, site, { fallbackOrigin: origin });
    } catch {
      // Non-fatal
    }
  }
  await setOnboardingCompleted(runtime.db, true);
  return c.json({ ok: true, site });
}

export async function handlePreviewMarkdownApi(c: AppContext): Promise<Response> {
  const body = (await c.req.json()) as { markdown?: string };
  const rendered = renderMarkdown(typeof body.markdown === "string" ? body.markdown : "");
  return c.json({ html: rendered.html });
}
