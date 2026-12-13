import type { AppContext } from "../core/context.js";
import { getSiteSettings, resolveActivityPubHandleDomain, resolvePdsDid, type SiteSettings } from "../db/site.js";
import { getAdjacentPosts, getPostByUrlPath, listCategories, listPosts, listAllPosts } from "../db/posts.js";
import { resolveTheme } from "../themes/registry.js";
import { decodeThemeFileBody, resolveThemePublicMatch, themeFileContentType } from "../themes/files.js";
import { loadMediaVariantMap } from "../media/variants.js";
import {
  orderThreadedWebmentions,
  renderOptionalThemeTemplate,
  renderThemedPage,
  renderThemePublicLiquidPage,
  serializePost,
  serializeWebmention,
} from "./engine.js";
import { renderJsonFeed, renderRssFeed } from "./feeds.js";
import {
  acceptsMarkdown,
  canonicalPathFromMarkdownPath,
  markdownOptionsResponse,
  markdownPathForUrl,
  markdownResponse,
  renderHomeMarkdown,
  renderPostMarkdown,
} from "./markdown-publish.js";
import { listWebmentionsForPost } from "../webmentions/db.js";
import { resolveProviderCredentials } from "../syndication/credentials.js";
import { extractFlickrPhotoId } from "../syndication/replies-sync.js";
import { escapeHtml } from "../content/safe-html.js";
import { categorySlug } from "../content/slug.js";
import {
  serveActivityPubHomeActor,
  serveActivityPubPostNote,
  wantsActivityPub,
} from "../activitypub/federation.js";
import {
  getCollectionByPath,
  listCollectionItems,
  listCollections,
  listPublicReservationStatus,
  type CollectionItemRecord,
  type CollectionRecord,
} from "../collections/db.js";
import { renderCollectionFragment, sortCollectionItems } from "../collections/render.js";
import { hasBlogrollFollowing } from "../following/db.js";
import { getActivityPubMove } from "../activitypub/moved.js";
import type { Database } from "../ports/index.js";

async function discoveryMeta(db: Database, site: SiteSettings, origin: string, postId?: string) {
  const base = (site.url || origin).replace(/\/+$/, "");
  let siteHost = "";
  try {
    siteHost = new URL(base).hostname;
  } catch {
    siteHost = "";
  }

  let activityPubHref: string | undefined;
  let activityPubActorHref: string | undefined;
  let fediverseCreator: string | undefined;
  if (site.features.activitypub && base) {
    const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
    const handleDomain = resolveActivityPubHandleDomain(site, origin);
    activityPubActorHref = `${base}/users/${encodeURIComponent(handle)}`;
    activityPubHref = postId
      ? `${activityPubActorHref}/notes/${encodeURIComponent(postId)}`
      : activityPubActorHref;
    // After a move, link previews credit the new account
    const moved = await getActivityPubMove(db);
    if (moved?.handle) {
      fediverseCreator = `@${moved.handle}`;
    } else if (handleDomain) {
      fediverseCreator = `@${handle}@${handleDomain}`;
    }
  }

  let atprotoPublicationUri: string | undefined;
  if (site.features.atprotoPds) {
    const did = resolvePdsDid(site, origin);
    if (did) {
      atprotoPublicationUri = `at://${did}/site.standard.publication/self`;
    }
  }

  let blogrollHref: string | undefined;
  if (site.features.feedSync && (await hasBlogrollFollowing(db))) {
    blogrollHref = "/blogroll.opml";
  }

  return { activityPubHref, activityPubActorHref, fediverseCreator, atprotoPublicationUri, blogrollHref };
}

export type TemplateCollection = CollectionRecord & {
  items: CollectionItemRecord[];
};

async function loadPublicCollectionsContext(db: Database): Promise<{
  collections: Record<string, TemplateCollection>;
  collectionList: TemplateCollection[];
}> {
  const all = await listCollections(db);
  const publicCols = all.filter((col) => col.visibility === "public");
  if (publicCols.length === 0) {
    return { collections: {}, collectionList: [] };
  }
  const itemsLists = await Promise.all(
    publicCols.map((col) => listCollectionItems(db, col.name, { includeDrafts: false }))
  );
  const collections: Record<string, TemplateCollection> = {};
  const collectionList: TemplateCollection[] = [];
  for (let i = 0; i < publicCols.length; i++) {
    const col = publicCols[i]!;
    const enriched: TemplateCollection = {
      ...col,
      items: sortCollectionItems(col, itemsLists[i] ?? []),
    };
    collections[col.name] = enriched;
    collectionList.push(enriched);
  }
  return { collections, collectionList };
}

function defaultFeeds(site: SiteSettings) {
  return [
    { type: "application/rss+xml", title: `${site.title} RSS`, href: "/feed.xml" },
    { type: "application/feed+json", title: `${site.title} JSON Feed`, href: "/feed.json" },
  ];
}

function buildPagination(current: number, totalItems: number, perPage: number, basePrefix: string) {
  const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
  const pageUrl = (n: number) => {
    if (n <= 1) return basePrefix || "/";
    return `${basePrefix}/page/${n}/`;
  };
  return {
    current,
    total: totalPages,
    previousUrl: current > 1 ? pageUrl(current - 1) : null,
    nextUrl: current < totalPages ? pageUrl(current + 1) : null,
  };
}

function htmlResponse(html: string, status = 200, varyAccept = false): Response {
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": status === 200 ? "public, max-age=60, stale-while-revalidate=300" : "no-store",
  };
  if (varyAccept) {
    headers["vary"] = "Accept";
  }
  return new Response(html, {
    status,
    headers,
  });
}

export async function handleThemeAsset(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const themeId = c.req.param("themeId");
  const versionParam = c.req.param("version");
  const assetPath = c.req.param("asset");
  if (!themeId || !assetPath || assetPath.toLowerCase().endsWith(".liquid")) return c.notFound();

  const isVersioned = Boolean(versionParam);
  const cacheControl = isVersioned
    ? "public, max-age=31536000, immutable"
    : "public, max-age=3600, stale-while-revalidate=86400";

  const theme = await resolveTheme(runtime.db, themeId);

  const staticMeta = Object.hasOwn(theme.staticFiles, assetPath) ? theme.staticFiles[assetPath] : undefined;
  if (staticMeta) {
    if (!runtime.media) return c.notFound();
    const obj = await runtime.media.get(staticMeta.storageKey);
    if (!obj) return c.notFound();
    const body = obj.body instanceof Uint8Array ? obj.body.slice().buffer : obj.body;
    return new Response(c.req.method === "HEAD" ? null : body, {
      headers: {
        "content-type": staticMeta.contentType || obj.contentType || themeFileContentType(assetPath),
        "content-length": String(obj.size),
        etag: obj.etag,
        "cache-control": cacheControl,
        "x-sumi-edge-cache": "1",
      },
    });
  }

  const content = Object.hasOwn(theme.files, assetPath) ? theme.files[assetPath] : undefined;
  if (content === undefined) return c.notFound();

  const decoded = decodeThemeFileBody(content);
  const body = decoded instanceof Uint8Array ? decoded.slice().buffer : decoded;
  return new Response(c.req.method === "HEAD" ? null : body, {
    headers: {
      "content-type": themeFileContentType(assetPath),
      "cache-control": cacheControl,
      "x-sumi-edge-cache": "1",
    },
  });
}

export function handleMarkdownOptions(): Response {
  return markdownOptionsResponse();
}

export async function handleHomeMarkdown(c: AppContext, varyAccept = false): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const [site, postResult] = await Promise.all([
    getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin),
    listPosts(runtime.db, { kind: "post", status: "published", limit: 25, offset: 0 }),
  ]);
  return markdownResponse(renderHomeMarkdown(site, postResult.items), {
    varyAccept,
    method: c.req.method,
  });
}

export async function handleHomePage(c: AppContext, pageNumber = 1): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (pageNumber === 1 && site.features.activitypub && wantsActivityPub(c.req.raw)) {
    return serveActivityPubHomeActor(c, site);
  }
  if (pageNumber === 1 && acceptsMarkdown(c.req.header("accept"))) {
    return handleHomeMarkdown(c, true);
  }
  const theme = await resolveTheme(runtime.db, site.themeId);

  const offset = (pageNumber - 1) * site.postsPerPage;
  const [postResult, articleResult, pageResult, categories, publicCols] = await Promise.all([
    listPosts(runtime.db, { kind: "post", status: "published", limit: site.postsPerPage, offset }),
    listPosts(runtime.db, { kind: "post", status: "published", titledOnly: true, limit: Math.max(site.postsPerPage, 20), offset: 0 }),
    listPosts(runtime.db, { kind: "page", status: "published", limit: 50, offset: 0 }),
    listCategories(runtime.db),
    loadPublicCollectionsContext(runtime.db),
  ]);

  const totalPages = Math.max(1, Math.ceil(postResult.total / site.postsPerPage));
  if (pageNumber > totalPages) {
    return handleNotFound(c);
  }

  const mediaVariants = await loadMediaVariantMap(runtime.db, [...postResult.items, ...articleResult.items]);

  const html = await renderThemedPage(theme, "home", {
    site,
    meta: {
      title: pageNumber > 1 ? `${site.title} (Page ${pageNumber})` : site.title,
      description: site.description,
      canonicalUrl: pageNumber > 1 ? `${site.url}/page/${pageNumber}/` : `${site.url}/`,
      markdownUrl: pageNumber === 1 ? "/index.md" : undefined,
      feedAlternates: defaultFeeds(site),
      ...(await discoveryMeta(runtime.db, site, origin)),
    },
    posts: postResult.items.map((p) => serializePost(p, site, mediaVariants)),
    articles: articleResult.items.map((p) => serializePost(p, site, mediaVariants)),
    pages: pageResult.items.map((p) => serializePost(p, site)),
    categories,
    collections: publicCols.collections,
    collectionList: publicCols.collectionList,
    pagination: buildPagination(pageNumber, postResult.total, site.postsPerPage, ""),
  });

  return htmlResponse(html, 200, pageNumber === 1 || Boolean(site.features.activitypub));
}

export async function handleCategoryPage(c: AppContext, pageNumber = 1): Promise<Response> {
  const runtime = c.get("runtime");
  const rawSlug = c.req.param("slug");
  if (!rawSlug) return handleNotFound(c);

  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const theme = await resolveTheme(runtime.db, site.themeId);
  const slug = categorySlug(rawSlug);

  const offset = (pageNumber - 1) * site.postsPerPage;
  const [postResult, pageResult, categories, publicCols] = await Promise.all([
    listPosts(runtime.db, { kind: "post", status: "published", category: slug, limit: site.postsPerPage, offset }),
    listPosts(runtime.db, { kind: "page", status: "published", limit: 50, offset: 0 }),
    listCategories(runtime.db),
    loadPublicCollectionsContext(runtime.db),
  ]);

  const matched = categories.find((cat) => cat.slug === slug);
  if (!matched || postResult.total === 0) {
    return handleNotFound(c);
  }

  const mediaVariants = await loadMediaVariantMap(runtime.db, postResult.items);

  const html = await renderThemedPage(theme, "category", {
    site,
    meta: {
      title: `#${matched.name} | ${site.title}`,
      description: `Posts filed under ${matched.name} on ${site.title}.`,
      canonicalUrl: `${site.url}/categories/${slug}/`,
      feedAlternates: [
        { type: "application/rss+xml", title: `${site.title} #${matched.name} RSS`, href: `/categories/${slug}/feed.xml` },
        { type: "application/feed+json", title: `${site.title} #${matched.name} JSON Feed`, href: `/categories/${slug}/feed.json` },
      ],
    },
    category: matched,
    posts: postResult.items.map((p) => serializePost(p, site, mediaVariants)),
    pages: pageResult.items.map((p) => serializePost(p, site)),
    collections: publicCols.collections,
    collectionList: publicCols.collectionList,
    pagination: buildPagination(pageNumber, postResult.total, site.postsPerPage, `/categories/${slug}`),
  });

  return htmlResponse(html);
}

export async function handleRssFeed(c: AppContext, category?: string): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const { items } = await listPosts(runtime.db, {
    kind: "post",
    status: "published",
    category,
    limit: site.feedLimit ?? 30,
  });

  const slug = category ? categorySlug(category) : undefined;
  const feedPath = slug ? `/categories/${slug}/feed.xml` : "/feed.xml";
  const homePath = slug ? `/categories/${slug}/` : "/";
  const feedTitle = slug ? `${site.title} (#${slug})` : site.title;

  const theme = await resolveTheme(runtime.db, site.themeId);
  const customXml = await renderOptionalThemeTemplate(theme, "feed.xml", {
    site,
    feed: {
      title: feedTitle,
      url: `${site.url.replace(/\/+$/, "")}${feedPath}`,
      homeUrl: `${site.url.replace(/\/+$/, "")}${homePath}`,
      presentationScriptSrc: "/_sumi/feed.js",
    },
    posts: items.map((p) => serializePost(p, site)),
  });

  const blogrollPath =
    !slug && site.features.feedSync && (await hasBlogrollFollowing(runtime.db)) ? "/blogroll.opml" : undefined;

  const xml =
    customXml ??
    renderRssFeed(site, items, {
      title: feedTitle,
      feedPath,
      homePath,
      blogrollPath,
    });

  return new Response(xml, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

export async function handleJsonFeed(c: AppContext, category?: string): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const { items } = await listPosts(runtime.db, {
    kind: "post",
    status: "published",
    category,
    limit: site.feedLimit ?? 30,
  });

  const slug = category ? categorySlug(category) : undefined;
  const feedPath = slug ? `/categories/${slug}/feed.json` : "/feed.json";
  const homePath = slug ? `/categories/${slug}/` : "/";
  const feedTitle = slug ? `${site.title} (#${slug})` : site.title;

  const theme = await resolveTheme(runtime.db, site.themeId);
  const customJson = await renderOptionalThemeTemplate(theme, "feed.json", {
    site,
    feed: {
      title: feedTitle,
      url: `${site.url.replace(/\/+$/, "")}${feedPath}`,
      homeUrl: `${site.url.replace(/\/+$/, "")}${homePath}`,
    },
    posts: items.map((p) => serializePost(p, site)),
  });

  const body =
    customJson ??
    JSON.stringify(
      renderJsonFeed(site, items, {
        title: feedTitle,
        feedPath,
        homePath,
      }),
      null,
      2
    );

  return new Response(body, {
    headers: {
      "content-type": "application/feed+json; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

export async function handleSitemap(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const base = (site.url || origin).replace(/\/+$/, "");
  // A sitemap lists every published entry, however large the site
  const [posts, pages, collections, theme] = await Promise.all([
    listAllPosts(runtime.db, { kind: "post", status: "published" }),
    listAllPosts(runtime.db, { kind: "page", status: "published" }),
    listCollections(runtime.db),
    resolveTheme(runtime.db, site.themeId),
  ]);
  const articles = posts.filter((p) => p.title && p.title.trim());

  const publicCollections = collections.filter((col) => col.visibility === "public");
  const customXml = await renderOptionalThemeTemplate(theme, "sitemap.xml", {
    site,
    base,
    posts: posts.map((p) => serializePost(p, site)),
    articles: articles.map((p) => serializePost(p, site)),
    pages: pages.map((p) => serializePost(p, site)),
    collections: publicCollections,
  });

  const urls = [
    `${base}/`,
    ...pages.map((p) => `${base}${p.urlPath}`),
    ...publicCollections.map((col) => `${base}${col.path}`),
    ...posts.map((p) => `${base}${p.urlPath}`),
  ];
  const xml =
    customXml ??
    `<?xml version="1.0" encoding="utf-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${u.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</loc></url>`).join("\n")}
</urlset>
`;
  return new Response(xml, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

export async function handleEntryOrNotFound(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const url = new URL(c.req.url);
  const entry = await getPostByUrlPath(runtime.db, url.pathname);
  if (!entry || (entry.kind === "reply" && entry.meta.privateReply === true)) {
    const mdTargetPath = canonicalPathFromMarkdownPath(url.pathname);
    if (mdTargetPath) {
      if (mdTargetPath === "/") {
        return handleHomeMarkdown(c, false);
      }
      const mdEntry = await getPostByUrlPath(runtime.db, mdTargetPath);
      if (mdEntry && (mdEntry.kind === "post" || mdEntry.kind === "page")) {
        return markdownResponse(renderPostMarkdown(mdEntry), { method: c.req.method });
      }
    }

    const collection = await getCollectionByPath(runtime.db, url.pathname);
    if (collection) {
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? url.origin);
      const [rawItems, reservationStatus, theme, pageResult, publicCols] = await Promise.all([
        listCollectionItems(runtime.db, collection.name, { includeDrafts: false }),
        collection.reservations?.enabled
          ? listPublicReservationStatus(runtime.db, collection.name)
          : Promise.resolve({}),
        resolveTheme(runtime.db, site.themeId),
        listPosts(runtime.db, { kind: "page", status: "published", limit: 50 }),
        loadPublicCollectionsContext(runtime.db),
      ]);
      const items = sortCollectionItems(collection, rawItems);
      const template = "collection.liquid" in theme.files
        ? "collection.liquid"
        : { html: renderCollectionFragment(site, collection, items, reservationStatus, theme.manifest.feedAccentColor) };
      let html = await renderThemePublicLiquidPage(theme, template, {
        site,
        meta: {
          title: `${collection.title} | ${site.title}`,
          description: collection.description || site.description,
          canonicalUrl: `${site.url}${collection.path}`,
          feedAlternates: defaultFeeds(site),
          ...(await discoveryMeta(runtime.db, site, url.origin)),
        },
        pages: pageResult.items.map((p) => serializePost(p, site)),
        collection,
        items,
        reservationStatus,
        collections: publicCols.collections,
        collectionList: publicCols.collectionList,
      });
      // Drive swaps only the navigation root. A reservation page needs a
      // fresh document so its inline controls initialise for this list.
      const head = [
        collection.visibility === "unlisted" ? '<meta name="robots" content="noindex, nofollow">' : "",
        typeof template !== "string" && collection.reservations?.enabled
          ? `<link rel="self" data-sumi-track href="${escapeHtml(collection.path)}">`
          : "",
      ].join("");
      if (head) {
        html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, () => head + "</head>") : head + html;
      }
      return htmlResponse(html, 200, false);
    }

    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? url.origin);
    const theme = await resolveTheme(runtime.db, site.themeId);
    const allPublicKeys: Record<string, unknown> = { ...theme.files, ...theme.staticFiles };
    const publicMatch = resolveThemePublicMatch(allPublicKeys, url.pathname);
    if (publicMatch) {
      if (publicMatch.kind === "static") {
        const contentType = themeFileContentType(publicMatch.fileKey);
        const isHtml = contentType.startsWith("text/html");
        const cacheControl = isHtml
          ? "public, max-age=60, stale-while-revalidate=300"
          : "public, max-age=3600, stale-while-revalidate=86400";

        const staticMeta = theme.staticFiles[publicMatch.fileKey];
        if (staticMeta) {
          if (!runtime.media) return handleNotFound(c);
          const obj = await runtime.media.get(staticMeta.storageKey);
          if (!obj) return handleNotFound(c);
          const body = obj.body instanceof Uint8Array ? obj.body.slice().buffer : obj.body;
          return new Response(c.req.method === "HEAD" ? null : body, {
            status: 200,
            headers: {
              "content-type": staticMeta.contentType || contentType,
              "content-length": String(obj.size),
              etag: obj.etag,
              "cache-control": cacheControl,
              "x-sumi-edge-cache": "1",
            },
          });
        }

        const stored = theme.files[publicMatch.fileKey];
        if (stored === undefined) return handleNotFound(c);
        const decoded = decodeThemeFileBody(stored);
        const body = decoded instanceof Uint8Array ? decoded.slice().buffer : decoded;
        return new Response(c.req.method === "HEAD" ? null : body, {
          status: 200,
          headers: {
            "content-type": contentType,
            "cache-control": cacheControl,
            "x-sumi-edge-cache": "1",
          },
        });
      }

      const [postResult, articleResult, pageResult, categories, publicCols] = await Promise.all([
        listPosts(runtime.db, { kind: "post", status: "published", limit: 200, offset: 0 }),
        listPosts(runtime.db, { kind: "post", status: "published", titledOnly: true, limit: 200, offset: 0 }),
        listPosts(runtime.db, { kind: "page", status: "published", limit: 50, offset: 0 }),
        listCategories(runtime.db),
        loadPublicCollectionsContext(runtime.db),
      ]);
      const mediaVariants = await loadMediaVariantMap(runtime.db, [...postResult.items, ...articleResult.items]);
      const serializedPosts = postResult.items.map((p) => serializePost(p, site, mediaVariants));
      const serializedArticles = articleResult.items.map((p) => serializePost(p, site, mediaVariants));
      const photoPosts = serializedPosts.filter((p) => Boolean(p.firstImage));
      const canonicalPath = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
      const html = await renderThemePublicLiquidPage(theme, publicMatch.fileKey, {
        site,
        meta: {
          title: site.title,
          description: site.description,
          canonicalUrl: `${site.url}${canonicalPath}`,
          feedAlternates: defaultFeeds(site),
          ...(await discoveryMeta(runtime.db, site, url.origin)),
        },
        posts: serializedPosts,
        articles: serializedArticles,
        photoPosts,
        pages: pageResult.items.map((p) => serializePost(p, site)),
        categories,
        collections: publicCols.collections,
        collectionList: publicCols.collectionList,
      });
      return htmlResponse(html, 200, false);
    }

    if (
      (url.pathname === "/favicon.ico" || url.pathname === "/apple-touch-icon.png") &&
      site.avatar?.trim()
    ) {
      return new Response(null, {
        status: 302,
        headers: {
          location: site.avatar.trim(),
          "cache-control": "public, max-age=3600",
        },
      });
    }

    return handleNotFound(c);
  }

  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? url.origin);
  if (
    site.features.activitypub &&
    (entry.kind === "post" || entry.kind === "reply") &&
    wantsActivityPub(c.req.raw)
  ) {
    return serveActivityPubPostNote(c, site, entry.id);
  }
  if ((entry.kind === "post" || entry.kind === "page") && acceptsMarkdown(c.req.header("accept"))) {
    return markdownResponse(renderPostMarkdown(entry), {
      varyAccept: true,
      method: c.req.method,
    });
  }
  const [theme, mediaVariants, metaDiscovery, pdsPost, flickrEndpoint] = await Promise.all([
    resolveTheme(runtime.db, site.themeId),
    loadMediaVariantMap(runtime.db, [entry]),
    discoveryMeta(
      runtime.db,
      site,
      url.origin,
      entry.kind === "post" || entry.kind === "reply" ? entry.id : undefined
    ),
    (entry.kind === "post" || entry.kind === "reply") && site.features.atprotoPds
      ? (async (): Promise<{ uri: string; url: string } | null> => {
          const [pdsAccount, pdsRow] = await Promise.all([
            runtime.db.first<{ did: string; handle: string }>(
              "SELECT did, handle FROM pds_account WHERE id = 1"
            ),
            runtime.db.first<{ rkey: string }>(
              "SELECT rkey FROM pds_records WHERE collection = 'app.bsky.feed.post' AND post_id = ? LIMIT 1",
              [entry.id]
            ),
          ]);
          if (!pdsAccount?.did || !pdsRow?.rkey) return null;
          const uri = `at://${pdsAccount.did}/app.bsky.feed.post/${pdsRow.rkey}`;
          const webUrl = pdsAccount.handle
            ? `https://bsky.app/profile/${encodeURIComponent(pdsAccount.handle)}/post/${encodeURIComponent(pdsRow.rkey)}`
            : `https://bsky.app/profile/${encodeURIComponent(pdsAccount.did)}/post/${encodeURIComponent(pdsRow.rkey)}`;
          return { uri, url: webUrl };
        })()
      : Promise.resolve(null),
    entry.kind === "post" &&
    entry.syndication.flickr?.status === "published" &&
    Boolean(extractFlickrPhotoId(entry.syndication.flickr.id || entry.syndication.flickr.url))
      ? (async (): Promise<string | null> => {
          const resolved = await resolveProviderCredentials(runtime, site, "flickr");
          return (resolved.credentials.consumerKey ?? "").trim()
            ? `/_sumi/comments/flickr/${encodeURIComponent(entry.id)}`
            : null;
        })()
      : Promise.resolve(null),
  ]);
  const serialized = serializePost(entry, site, mediaVariants, {
    pdsPost,
    flickrCommentsEndpoint: flickrEndpoint,
    fediverseHandle: entry.kind === "post" || entry.kind === "reply" ? metaDiscovery.fediverseCreator ?? null : null,
  });
  const canonicalUrl = `${site.url}${serialized.urlPath}`;
  const [pageResult, rawWebmentions, adjacent, allPostsForPage, allArticlesForPage, publicCols] = await Promise.all([
    listPosts(runtime.db, { kind: "page", status: "published", limit: 50 }),
    entry.kind === "post" || entry.kind === "reply"
      ? listWebmentionsForPost(runtime.db, entry.id, canonicalUrl)
      : Promise.resolve([]),
    entry.kind === "post" ? getAdjacentPosts(runtime.db, entry) : Promise.resolve({ previous: null, next: null }),
    entry.kind === "page"
      ? listPosts(runtime.db, { kind: "post", status: "published", limit: 200, offset: 0 })
      : Promise.resolve({ items: [], total: 0 }),
    entry.kind === "page"
      ? listPosts(runtime.db, { kind: "post", status: "published", titledOnly: true, limit: 200, offset: 0 })
      : Promise.resolve({ items: [], total: 0 }),
    loadPublicCollectionsContext(runtime.db),
  ]);
  const webmentions = orderThreadedWebmentions(
    rawWebmentions.map((wm) => serializeWebmention(wm, site, entry, Boolean(pdsPost)))
  );

  if (entry.kind === "post") {
    serialized.previous = adjacent.previous
      ? { urlPath: adjacent.previous.urlPath, displayTitle: serializePost(adjacent.previous, site).displayTitle }
      : null;
    serialized.next = adjacent.next
      ? { urlPath: adjacent.next.urlPath, displayTitle: serializePost(adjacent.next, site).displayTitle }
      : null;
  }

  let pagePosts: ReturnType<typeof serializePost>[] = [];
  let pageArticles: ReturnType<typeof serializePost>[] = [];
  let pagePhotoPosts: ReturnType<typeof serializePost>[] = [];
  if (entry.kind === "page" && (allPostsForPage.items.length > 0 || allArticlesForPage.items.length > 0)) {
    const pagePostVariants = await loadMediaVariantMap(runtime.db, [...allPostsForPage.items, ...allArticlesForPage.items]);
    pagePosts = allPostsForPage.items.map((p) => serializePost(p, site, pagePostVariants));
    pageArticles = allArticlesForPage.items.map((p) => serializePost(p, site, pagePostVariants));
    pagePhotoPosts = pagePosts.filter((p) => Boolean(p.firstImage));
  }

  const html = await renderThemedPage(theme, entry.kind === "page" ? "page" : "post", {
    site,
    meta: {
      title: `${serialized.displayTitle} | ${site.title}`,
      description: site.description,
      canonicalUrl,
      markdownUrl: entry.kind === "post" || entry.kind === "page" ? markdownPathForUrl(serialized.urlPath) : undefined,
      feedAlternates: defaultFeeds(site),
      ...metaDiscovery,
    },
    post: serialized,
    page: serialized,
    posts: pagePosts,
    articles: pageArticles,
    photoPosts: pagePhotoPosts,
    pages: pageResult.items.map((p) => serializePost(p, site)),
    collections: publicCols.collections,
    collectionList: publicCols.collectionList,
    webmentions,
  });

  return htmlResponse(html, 200, entry.kind === "post" || entry.kind === "page" || Boolean(site.features.activitypub));
}

export async function handleNotFound(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const theme = await resolveTheme(runtime.db, site.themeId);
  const [pageResult, publicCols] = await Promise.all([
    listPosts(runtime.db, { kind: "page", status: "published", limit: 50 }),
    loadPublicCollectionsContext(runtime.db),
  ]);

  const html = await renderThemedPage(theme, "404", {
    site,
    meta: {
      title: `Page not found | ${site.title}`,
      feedAlternates: defaultFeeds(site),
    },
    pages: pageResult.items.map((p) => serializePost(p, site)),
    collections: publicCols.collections,
    collectionList: publicCols.collectionList,
  });

  return htmlResponse(html, 404);
}
