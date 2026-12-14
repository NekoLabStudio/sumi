import { absolutizeHtmlUrls } from "../content/safe-html.js";
import {
  createFederationBuilder,
  getDocumentLoader,
  signRequest,
  type Context,
  type Federation,
  type Message,
} from "@fedify/fedify";
import {
  Accept,
  Create,
  Delete,
  Document,
  Endpoints,
  Follow,
  Image,
  Move,
  Note,
  Person,
  PropertyValue,
  PUBLIC_COLLECTION,
  Reject,
  Tombstone,
  Undo,
  Update,
  type Recipient,
} from "@fedify/fedify/vocab";
import { Temporal } from "temporal-polyfill";
import type { AppContext } from "../core/context.js";
import type { SumiRuntime } from "../ports/index.js";
import { SUMI_VERSION } from "../env.js";
import {
  effectiveSiteAuthor,
  getSiteSettings,
  resolveActivityPubHandleDomain,
  type SiteSettings,
} from "../db/site.js";
import { getPostById, getPostByUrlPath, listPosts, type PostRecord } from "../db/posts.js";
import { inferMimeType } from "../media/dimensions.js";
import { registerJobHandler, registerPostDeletedHook, registerPostPublishedHook } from "../jobs/runner.js";
import { canonicalPostUrl, htmlToPlainText } from "../syndication/text.js";
import { isBskyTargetUrl } from "../syndication/reply-resolver.js";
import { upsertWebmention } from "../webmentions/db.js";
import { ensureActorKeyPairs } from "./keys.js";
import { getActivityPubMove } from "./moved.js";
import { countFollowers, listFollowers, removeFollower, saveFollower } from "./followers.js";
import { SqliteKvStore } from "./kv-store.js";
import { ACTIVITYPUB_TASK_JOB, SqliteAlarmQueue } from "./queue.js";
import { randomId } from "../auth/crypto.js";
import { isSafePublicUrl, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import {
  countPublicFollowing,
  deleteFollowingById,
  getFollowingByTarget,
  listPublicFollowing,
  updateFollowingMovedTarget,
  updateFollowingStatus,
  updateFollowingStatusByActivityId,
} from "../following/db.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toInstant(iso?: string | null): Temporal.Instant {
  try {
    return Temporal.Instant.from(iso ?? new Date().toISOString());
  } catch {
    return Temporal.Instant.fromEpochMilliseconds(Date.now());
  }
}

/**
 * Converts a Sumi post into an ActivityPub Note.
 * - For titled long-form articles: just the title and canonical link (matching syndication).
 * - For untitled notes/photos/videos: full HTML content and image/video attachments.
 */
export function buildNoteForPost(
  ctx: Context<SumiRuntime>,
  site: SiteSettings,
  handle: string,
  post: PostRecord,
  options: { updatedAt?: string } = {}
): Note {
  const canonicalUrl = canonicalPostUrl(site.url, post.urlPath);
  const noteUri = ctx.getObjectUri(Note, { identifier: handle, id: post.id });
  const actorUri = ctx.getActorUri(handle);
  const followersUri = ctx.getFollowersUri(handle);

  let contentHtml: string;
  const attachments: Array<Image | Document> = [];

  if (post.title && post.title.trim()) {
    const safeTitle = escapeHtml(post.title.trim());
    const safeUrl = escapeHtml(canonicalUrl);
    contentHtml = `<p>${safeTitle}</p><p><a href="${safeUrl}">${safeUrl}</a></p>`;
  } else {
    contentHtml = (post.html && absolutizeHtmlUrls(post.html, site.url)) || `<p><a href="${escapeHtml(canonicalUrl)}">${escapeHtml(canonicalUrl)}</a></p>`;
    for (const photo of post.photos) {
      const url = canonicalPostUrl(site.url, photo.url);
      attachments.push(
        new Image({
          url: new URL(url),
          mediaType: inferMimeType(url),
          name: photo.alt ?? undefined,
        })
      );
    }
    for (const video of post.videos) {
      const url = canonicalPostUrl(site.url, video.url);
      attachments.push(
        new Document({
          url: new URL(url),
          mediaType: video.contentType ?? inferMimeType(url),
          name: video.alt ?? undefined,
        })
      );
    }
  }

  let replyTargetUrl: URL | undefined;
  if (post.inReplyTo && /^https?:\/\//i.test(post.inReplyTo)) {
    try {
      replyTargetUrl = new URL(post.inReplyTo);
    } catch {
      replyTargetUrl = undefined;
    }
  }

  return new Note({
    id: noteUri,
    attribution: actorUri,
    to: PUBLIC_COLLECTION,
    cc: followersUri,
    url: new URL(canonicalUrl),
    replyTarget: replyTargetUrl,
    content: contentHtml,
    published: toInstant(post.publishedAt ?? post.updatedAt),
    // Only edits carry `updated`: servers such as Mastodon mark any note that has one as edited
    updated: options.updatedAt ? toInstant(options.updatedAt) : undefined,
    attachments,
  });
}

function activityPubUrlCandidates(rawUrl: string): string[] {
  const candidates = new Set<string>([rawUrl]);
  try {
    const u = new URL(rawUrl);
    const trimmed = `${u.origin}${u.pathname.replace(/\/+$/, "")}${u.search}`;
    candidates.add(trimmed);
    const statusesMatch = /^\/users\/([^/]+)\/statuses\/([^/]+)\/?$/.exec(u.pathname);
    if (statusesMatch) {
      candidates.add(`${u.origin}/@${statusesMatch[1]}/${statusesMatch[2]}`);
    }
    const atMatch = /^\/@([^/]+)\/([^/]+)\/?$/.exec(u.pathname);
    if (atMatch) {
      candidates.add(`${u.origin}/users/${atMatch[1]}/statuses/${atMatch[2]}`);
    }
  } catch {
    // ignore invalid URL
  }
  return Array.from(candidates);
}

export async function resolveTargetPostFromUri(
  runtime: SumiRuntime,
  site: SiteSettings,
  targetUri: URL | null | undefined
): Promise<{ postId: string; targetUrl: string; parentSourceUrl: string | null } | null> {
  if (!targetUri) return null;
  const noteMatch = /\/users\/[^/]+\/notes\/([^/?#]+)$/.exec(targetUri.pathname);
  if (noteMatch) {
    const post = await getPostById(runtime.db, noteMatch[1]!);
    if (post) {
      return {
        postId: post.id,
        targetUrl: canonicalPostUrl(site.url, post.urlPath),
        parentSourceUrl: null,
      };
    }
  }
  const byPath = await getPostByUrlPath(runtime.db, targetUri.pathname);
  if (byPath) {
    return {
      postId: byPath.id,
      targetUrl: canonicalPostUrl(site.url, byPath.urlPath),
      parentSourceUrl: null,
    };
  }

  // Also resolve nested replies targeting an already-stored reply in `webmentions`
  // (e.g. someone on Mastodon replying to another person's reply on our post or reply).
  const candidates = activityPubUrlCandidates(targetUri.href);
  const placeholders = candidates.map(() => "?").join(", ");
  const parentRow = await runtime.db.first<{
    post_id: string | null;
    target_url: string;
    source_url: string;
  }>(
    `SELECT post_id, target_url, source_url FROM webmentions
     WHERE source_url IN (${placeholders}) OR remote_object_uri IN (${placeholders})
     LIMIT 1`,
    [...candidates, ...candidates]
  );
  if (parentRow?.post_id) {
    return {
      postId: parentRow.post_id,
      targetUrl: parentRow.target_url,
      parentSourceUrl: parentRow.source_url,
    };
  }
  return null;
}

function createSharedBuilder() {
  const builder = createFederationBuilder<SumiRuntime>();

  builder
    .setActorDispatcher("/users/{identifier}", async (ctx, identifier) => {
      const runtime = ctx.data;
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      if (!site.features.activitypub) return null;
      const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
      if (identifier.toLowerCase() !== handle) return null;

      const keyPairs = await ctx.getActorKeyPairs(handle);
      const avatarUrl = site.avatar ? canonicalPostUrl(site.url, site.avatar) : null;
      const alsoKnownAs = (site.activitypubConfig.alsoKnownAs ?? [])
        .map((uri) => {
          try {
            return new URL(uri);
          } catch {
            return null;
          }
        })
        .filter((u): u is URL => u !== null);

      const movedTo = await getActivityPubMove(runtime.db);

      const siteHomeUrl = `${site.url.replace(/\/+$/, "")}/`;
      const websiteDisplay = siteHomeUrl.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      const websiteAttachment = new PropertyValue({
        name: "Website",
        value: `<a href="${escapeHtml(siteHomeUrl)}" target="_blank" rel="nofollow noopener noreferrer me"><span class="invisible">https://</span><span>${escapeHtml(websiteDisplay)}</span></a>`,
      });

      return new Person({
        id: ctx.getActorUri(handle),
        preferredUsername: handle,
        name: effectiveSiteAuthor(site),
        summary: site.activitypubConfig.summary ?? site.description ?? undefined,
        url: new URL(siteHomeUrl),
        aliases: alsoKnownAs.length > 0 ? alsoKnownAs : undefined,
        successor: movedTo ? new URL(movedTo.actorUri) : undefined,
        attachments: [websiteAttachment],
        inbox: ctx.getInboxUri(handle),
        outbox: ctx.getOutboxUri(handle),
        followers: ctx.getFollowersUri(handle),
        following: ctx.getFollowingUri(handle),
        endpoints: new Endpoints({
          sharedInbox: ctx.getInboxUri(),
        }),
        icon: avatarUrl ? new Image({ url: new URL(avatarUrl) }) : undefined,
        publicKey: keyPairs[0]?.cryptographicKey,
        assertionMethods: keyPairs.map((kp) => kp.multikey),
      });
    })
    .setKeyPairsDispatcher(async (ctx, identifier) => {
      const runtime = ctx.data;
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
      if (identifier.toLowerCase() !== handle) return [];
      return ensureActorKeyPairs(runtime.db, handle);
    });

  builder
    .setObjectDispatcher(Note, "/users/{identifier}/notes/{id}", async (ctx, values) => {
      const runtime = ctx.data;
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      if (!site.features.activitypub) return null;
      const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
      if (values.identifier.toLowerCase() !== handle) return null;
      const post = await getPostById(runtime.db, values.id);
      if (!post || post.status !== "published") return null;
      return buildNoteForPost(ctx, site, handle, post);
    });

  // Mastodon treats both lists as hidden if either collection lacks a first page.
  const pageSize = 40;
  const networkOwner = async (ctx: Context<SumiRuntime>, identifier: string) => {
    const site = await getSiteSettings(ctx.data.db, ctx.data.config.siteUrl ?? ctx.origin);
    return site.features.activitypub && identifier.toLowerCase() === (site.activitypubConfig.handle || "owner").toLowerCase();
  };
  const firstPage = async (ctx: Context<SumiRuntime>, identifier: string) =>
    await networkOwner(ctx, identifier) ? "0" : null;
  const offsetFor = (cursor: string) => /^(0|[1-9][0-9]{0,9})$/.test(cursor) ? Number(cursor) : null;

  builder
    .setFollowersDispatcher("/users/{identifier}/followers", async (ctx, identifier, cursor) => {
      if (!await networkOwner(ctx, identifier)) return null;
      // Fedify also uses the no-cursor dispatcher for outbound delivery to all followers.
      const offset = cursor == null ? 0 : offsetFor(cursor);
      if (offset == null) return null;
      const followers = await listFollowers(ctx.data.db, cursor == null ? undefined : { limit: pageSize + 1, offset });
      const nextCursor = cursor != null && followers.length > pageSize ? String(offset + pageSize) : null;
      const items: Recipient[] = (nextCursor ? followers.slice(0, pageSize) : followers).map((f) => ({
        id: new URL(f.actorUri),
        inboxId: new URL(f.inboxUri),
        endpoints: f.sharedInboxUri ? { sharedInbox: new URL(f.sharedInboxUri) } : null,
      }));
      return { items, nextCursor };
    })
    .setFirstCursor(firstPage)
    .setCounter(async (ctx, identifier) =>
      await networkOwner(ctx, identifier) ? countFollowers(ctx.data.db) : null);

  builder
    .setFollowingDispatcher("/users/{identifier}/following", async (ctx, identifier, cursor) => {
      if (!await networkOwner(ctx, identifier) || cursor == null) return null;
      const offset = offsetFor(cursor);
      if (offset == null) return null;
      const actors = await listPublicFollowing(ctx.data.db, pageSize + 1, offset);
      const items = actors.slice(0, pageSize).flatMap(id => URL.canParse(id) ? [new URL(id)] : []);
      return { items, nextCursor: actors.length > pageSize ? String(offset + pageSize) : null };
    })
    .setFirstCursor(firstPage)
    .setCounter(async (ctx, identifier) =>
      await networkOwner(ctx, identifier) ? countPublicFollowing(ctx.data.db) : null);

  builder
    .setOutboxDispatcher("/users/{identifier}/outbox", async (ctx, identifier) => {
      const runtime = ctx.data;
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      if (!site.features.activitypub) return null;
      const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
      if (identifier.toLowerCase() !== handle) return null;

      const { items: posts } = await listPosts(runtime.db, {
        kind: "post",
        status: "published",
        limit: 20,
      });

      const activities = posts.map((post) => {
        const note = buildNoteForPost(ctx, site, handle, post);
        return new Create({
          id: new URL(`${note.id!.href}#create`),
          actor: ctx.getActorUri(handle),
          to: PUBLIC_COLLECTION,
          cc: ctx.getFollowersUri(handle),
          object: note,
          published: toInstant(post.publishedAt ?? post.updatedAt),
        });
      });
      return { items: activities };
    })
    .setCounter(async (ctx, identifier) => {
      const runtime = ctx.data;
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
      if (identifier.toLowerCase() !== handle) return null;
      const { total } = await listPosts(runtime.db, { kind: "post", status: "published", limit: 1 });
      return total;
    });

  builder
    .setInboxListeners("/users/{identifier}/inbox", "/inbox")
    .setSharedKeyDispatcher(async (ctx) => {
      const runtime = ctx.data;
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      if (!site.features.activitypub) return null;
      const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
      return { identifier: handle };
    })
    .on(Follow, async (ctx, follow) => {
      const runtime = ctx.data;
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      if (!site.features.activitypub) return;
      const handle = (site.activitypubConfig.handle || "owner").toLowerCase();

      // Verify the Follow actually targets this site's actor
      const localActor = normalizeActorUriForCompare(ctx.getActorUri(handle).href);
      const followTarget = follow.objectId ? normalizeActorUriForCompare(follow.objectId.href) : "";
      if (!followTarget || followTarget !== localActor) return;

      const follower = await follow.getActor(ctx);
      if (!follower?.id || !follower.inboxId) return;
      if (!isSafePublicUrl(follower.inboxId.href)) return;
      const sharedInbox =
        follower.endpoints?.sharedInbox && isSafePublicUrl(follower.endpoints.sharedInbox.href)
          ? follower.endpoints.sharedInbox.href
          : null;

      await saveFollower(runtime.db, {
        actorUri: follower.id.href,
        inboxUri: follower.inboxId.href,
        sharedInboxUri: sharedInbox,
        handle: follower.preferredUsername?.toString() ?? null,
        name: follower.name?.toString() ?? null,
      });

      await ctx.sendActivity(
        { identifier: handle },
        follower,
        new Accept({
          id: new URL(`${ctx.getActorUri(handle).href}#accept-${crypto.randomUUID()}`),
          actor: ctx.getActorUri(handle),
          object: follow,
        })
      );
    })
    .on(Undo, async (ctx, undo) => {
      const runtime = ctx.data;
      const undoActor = undo.actorId?.href;
      if (!undoActor) return;
      const obj = await undo.getObject(ctx);
      if (obj instanceof Follow) {
        if (obj.actorId && normalizeActorUriForCompare(obj.actorId.href) !== normalizeActorUriForCompare(undoActor)) {
          return;
        }
        await removeFollower(runtime.db, undoActor);
      }
    })
    // An explicit Follow ID from a prior attempt must not update a newer
    // request. Fall back to the actor for peers that omit the Follow ID.
    .on(Accept, async (ctx, accept) => {
      const runtime = ctx.data;
      const actorId = accept.actorId?.href;
      if (!actorId) return;
      const objId = accept.objectId?.href;
      if (objId) {
        const updated = await updateFollowingStatusByActivityId(runtime.db, objId, "accepted", actorId);
        if (updated || objId.includes("#follow-")) return;
      }
      await updateFollowingStatus(runtime.db, "activitypub", actorId, "accepted");
    })
    .on(Reject, async (ctx, reject) => {
      const runtime = ctx.data;
      const actorId = reject.actorId?.href;
      if (!actorId) return;
      const objId = reject.objectId?.href;
      if (objId) {
        const updated = await updateFollowingStatusByActivityId(runtime.db, objId, "rejected", actorId);
        if (updated || objId.includes("#follow-")) return;
      }
      await updateFollowingStatus(runtime.db, "activitypub", actorId, "rejected");
    })
    .on(Move, async (ctx, move) => {
      const actorUri = move.actorId?.href;
      const objectUri = move.objectId?.href;
      const targetUri = move.targetId?.href;
      if (!actorUri || !objectUri || !targetUri) return;
      await handleIncomingActivityPubMove(ctx.data, {
        actorUri,
        objectUri,
        targetUri,
        fallbackOrigin: ctx.origin,
      });
    })
    .on(Create, async (ctx, create) => {
      const runtime = ctx.data;
      const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? ctx.origin);
      const createActorId = create.actorId;
      if (!createActorId) return;

      const obj = await create.getObject(ctx);
      if (!(obj instanceof Note) || !obj.id) return;

      // Prevent cross-origin / forged attribution reply overwrites
      if (obj.id.origin !== createActorId.origin) return;
      if (
        obj.attributionId &&
        normalizeActorUriForCompare(obj.attributionId.href) !== normalizeActorUriForCompare(createActorId.href)
      ) {
        return;
      }

      const replyTarget = await resolveTargetPostFromUri(runtime, site, obj.replyTargetId);
      if (!replyTarget) return;

      const actor = await create.getActor(ctx);
      let authorPhoto: string | null = null;
      if (actor) {
        try {
          const icon = await actor.getIcon({
            documentLoader: ctx.documentLoader,
            suppressError: true,
          });
          if (icon?.url instanceof URL) {
            authorPhoto = icon.url.href;
          } else if (icon?.id instanceof URL) {
            authorPhoto = icon.id.href;
          } else if (actor.iconId instanceof URL) {
            authorPhoto = actor.iconId.href;
          }
        } catch {
          authorPhoto = actor.iconId instanceof URL ? actor.iconId.href : null;
        }
      }
      const publishedAt = obj.published ? obj.published.toString() : null;
      const rawHtml = obj.content?.toString() ?? "";
      const sourceUrl =
        obj.url instanceof URL && obj.url.origin === createActorId.origin ? obj.url.href : obj.id.href;
      const authorUrl =
        actor?.url instanceof URL && actor.url.origin === createActorId.origin
          ? actor.url.href
          : createActorId.href;
      await upsertWebmention(runtime.db, {
        postId: replyTarget.postId,
        targetUrl: replyTarget.targetUrl,
        sourceUrl,
        remoteObjectUri: obj.id.href,
        parentSourceUrl: replyTarget.parentSourceUrl,
        sourceProvider: "activitypub",
        kind: "reply",
        authorName: actor?.name?.toString() ?? actor?.preferredUsername?.toString() ?? null,
        authorUrl,
        authorPhoto,
        contentText: htmlToPlainText(rawHtml).slice(0, 600) || null,
        contentHtml: rawHtml || null,
        publishedAt,
        status: "approved",
      });
    })
    .on(Delete, async (ctx, del) => {
      const runtime = ctx.data;
      const actorId = del.actorId?.href;
      const objectId = del.objectId?.href;
      if (!actorId || !objectId) return;
      let actorUrlObj: URL;
      let objectUrlObj: URL;
      try {
        actorUrlObj = new URL(actorId);
        objectUrlObj = new URL(objectId);
      } catch {
        return;
      }
      if (actorUrlObj.origin !== objectUrlObj.origin) return;

      // Require that the deleting actor owns the stored reply (prevents same-instance cross-user deletion)
      const authorCandidates = new Set<string>([
        actorId,
        normalizeActorUriForCompare(actorId),
      ]);
      const usersMatch = /^\/users\/([^/]+)\/?$/.exec(actorUrlObj.pathname);
      if (usersMatch) {
        authorCandidates.add(`${actorUrlObj.origin}/@${usersMatch[1]}`);
      }
      let actorUsername: string | null = null;
      try {
        const actor = await del.getActor(ctx);
        if (actor?.url instanceof URL && actor.url.origin === actorUrlObj.origin) {
          authorCandidates.add(actor.url.href);
          authorCandidates.add(normalizeActorUriForCompare(actor.url.href));
        }
        const username = actor?.preferredUsername?.toString()?.trim();
        if (username) {
          actorUsername = username;
          authorCandidates.add(`${actorUrlObj.origin}/@${username}`);
        }
      } catch {
        // Proceed with actorId-derived candidates
      }

      const sourceCandidateSet = new Set<string>(activityPubUrlCandidates(objectId));
      // Mastodon 4.4+ sends Delete for `/ap/users/<numericId>/statuses/<statusId>`,
      // while pre-migration rows stored only the HTML `source_url` (`/@<username>/<statusId>`).
      const apStatusMatch = /^\/(?:ap\/)?users\/[^/]+\/statuses\/([^/]+)\/?$/.exec(objectUrlObj.pathname);
      if (apStatusMatch && actorUsername) {
        const statusId = apStatusMatch[1]!;
        sourceCandidateSet.add(`${objectUrlObj.origin}/@${actorUsername}/${statusId}`);
        sourceCandidateSet.add(`${objectUrlObj.origin}/users/${actorUsername}/statuses/${statusId}`);
      }
      const sourceCandidates = Array.from(sourceCandidateSet);
      const authorList = Array.from(authorCandidates);
      const sourcePlaceholders = sourceCandidates.map(() => "?").join(", ");
      const authorPlaceholders = authorList.map(() => "?").join(", ");
      await runtime.db.execute(
        `DELETE FROM webmentions
         WHERE (source_url IN (${sourcePlaceholders}) OR remote_object_uri IN (${sourcePlaceholders}))
           AND author_url IN (${authorPlaceholders})`,
        [...sourceCandidates, ...sourceCandidates, ...authorList]
      );
    });

  builder.setNodeInfoDispatcher("/nodeinfo/2.1", async (ctx) => {
    const runtime = ctx.data;
    const { total } = await listPosts(runtime.db, { kind: "post", status: "published", limit: 1 });
    return {
      protocols: ["activitypub"],
      software: {
        name: "sumi",
        version: SUMI_VERSION,
        homepage: new URL("https://oss.nekolab.studio/sumi"),
        repository: new URL("https://github.com/NekoLabStudio/sumi"),
      },
      usage: {
        users: { total: 1, activeHalfyear: 1, activeMonth: 1 },
        localPosts: total,
        localComments: 0,
      },
    };
  });

  return builder;
}

const SHARED_BUILDER = createSharedBuilder();

export async function buildFederationForSite(
  runtime: SumiRuntime,
  site: SiteSettings,
  fallbackOrigin: string
): Promise<Federation<SumiRuntime>> {
  const webOrigin = (site.url || fallbackOrigin).replace(/\/+$/, "");
  const handleHost = resolveActivityPubHandleDomain(site, fallbackOrigin, { includePort: true }) || new URL(fallbackOrigin).host;

  const makeRuntimeDocumentLoader =
    (identity?: { keyId: URL; privateKey: CryptoKey }) => async (url: string) => {
      const maxRedirects = 4;
      let currentUrl = url.split("#")[0] || url;

      for (let hop = 0; hop <= maxRedirects; hop++) {
        if (!isSafePublicUrl(currentUrl)) {
          throw new Error(`Blocked unsafe ActivityPub document URL: ${currentUrl}`);
        }
        let req = new Request(currentUrl, {
          headers: {
            accept:
              'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams", application/json',
          },
        });
        if (identity) {
          req = await signRequest(req, identity.privateKey, identity.keyId);
        }
        const res = await safePublicFetch(
          runtime,
          req.url,
          { method: req.method, headers: req.headers, redirect: "manual" },
          { timeoutMs: 10_000, maxRedirects: 0 }
        );
        const isRedirect =
          res.status === 301 ||
          res.status === 302 ||
          res.status === 303 ||
          res.status === 307 ||
          res.status === 308;
        if (isRedirect) {
          if (hop >= maxRedirects) {
            throw new Error(`Too many redirects fetching ActivityPub document ${url}`);
          }
          const location = res.headers.get("location");
          if (!location) {
            throw new Error(`Failed to fetch remote ActivityPub document ${url} (${res.status})`);
          }
          currentUrl = new URL(location, currentUrl).toString().split("#")[0]!;
          continue;
        }
        if (!res.ok) {
          throw new Error(`Failed to fetch remote ActivityPub document ${url} (${res.status})`);
        }
        const text = await readResponseTextWithLimit(res, 2 * 1024 * 1024);
        return {
          contextUrl: null,
          documentUrl: res.url || currentUrl,
          document: JSON.parse(text),
        };
      }

      throw new Error(`Too many redirects fetching ActivityPub document ${url}`);
    };

  return SHARED_BUILDER.build({
    kv: new SqliteKvStore(runtime.db),
    queue: new SqliteAlarmQueue(runtime.db, runtime.alarms),
    origin: {
      webOrigin,
      handleHost,
    },
    manuallyStartQueue: true,
    documentLoaderFactory: () => makeRuntimeDocumentLoader(),
    authenticatedDocumentLoaderFactory: (identity) => makeRuntimeDocumentLoader(identity),
    contextLoaderFactory: () => getDocumentLoader({ allowPrivateAddress: false }),
  });
}

/**
 * Fetches an ActivityPub JSON-LD document, HTTP-signing the GET request with
 * this site's ActivityPub actor key when ActivityPub is enabled so Authorized
 * Fetch servers (such as mastodon.social) accept the request.
 */
export async function fetchSignedActivityPubDocument(
  runtime: SumiRuntime,
  url: string,
  fallbackOrigin?: string
): Promise<Record<string, unknown> | null> {
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? fallbackOrigin ?? "");
  const origin = (site.url || fallbackOrigin || "").replace(/\/+$/, "");
  if (!site.features.activitypub || !origin) return null;
  const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
  const federation = await buildFederationForSite(runtime, site, origin);
  const ctx = federation.createContext(new URL(origin), runtime);
  const documentLoader = await ctx.getDocumentLoader({ identifier: handle });
  const loaded = await documentLoader(url);
  if (!loaded.document || typeof loaded.document !== "object") return null;
  return loaded.document as Record<string, unknown>;
}

let apHooksRegistered = false;

export function registerActivityPubHooks(): void {
  if (apHooksRegistered) return;
  apHooksRegistered = true;

  registerPostPublishedHook(async (post, runtime) => {
    if ((post.kind !== "post" && post.kind !== "reply") || post.status !== "published") return;
    if (post.kind === "reply" && post.meta.privateReply === true) return;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    if (!site.features.activitypub || !site.url) return;

    const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
    const federation = await buildFederationForSite(runtime, site, site.url);
    const ctx = federation.createContext(new URL(site.url), runtime);
    // A post that already federated gets an Update: servers ignore a repeated Create for a known object
    const existing = await runtime.db.first<{ object_uri: string }>(
      "SELECT object_uri FROM activitypub_objects WHERE post_id = ?",
      [post.id]
    );
    let activity: Create | Update;
    if (existing) {
      const built = buildNoteForPost(ctx, site, handle, post, { updatedAt: post.updatedAt });
      const note = existing.object_uri === built.id?.href ? built : built.clone({ id: new URL(existing.object_uri) });
      activity = new Update({
        id: new URL(`${note.id!.href}#update-${Date.parse(post.updatedAt) || Date.now()}`),
        actor: ctx.getActorUri(handle),
        to: PUBLIC_COLLECTION,
        cc: ctx.getFollowersUri(handle),
        object: note,
        updated: toInstant(post.updatedAt),
      });
    } else {
      const note = buildNoteForPost(ctx, site, handle, post);
      activity = new Create({
        id: new URL(`${note.id!.href}#create`),
        actor: ctx.getActorUri(handle),
        to: PUBLIC_COLLECTION,
        cc: ctx.getFollowersUri(handle),
        object: note,
        published: toInstant(post.publishedAt ?? post.updatedAt),
      });
      await runtime.db.execute(
        `INSERT OR REPLACE INTO activitypub_objects (post_id, object_uri, published_at)
         VALUES (?, ?, ?)`,
        [post.id, note.id!.href, new Date().toISOString()]
      );
    }

    if (post.kind === "reply") {
      if (!post.inReplyTo || !/^https?:\/\//i.test(post.inReplyTo) || isBskyTargetUrl(post.inReplyTo)) {
        return;
      }
      // Once moved, replies come from the new account (through cross-posting), not this one
      if (await getActivityPubMove(runtime.db)) return;
      try {
        const documentLoader = await ctx.getDocumentLoader({ identifier: handle });
        const remoteObj = await ctx.lookupObject(new URL(post.inReplyTo), { documentLoader });
        if (remoteObj && "getAttribution" in remoteObj && typeof remoteObj.getAttribution === "function") {
          const author = await remoteObj.getAttribution({ documentLoader });
          if (author && "inboxId" in author && author.inboxId) {
            await ctx.sendActivity({ identifier: handle }, author as Recipient, activity);
          }
        }
      } catch {
        // Remote target may be a plain blog (not an AP object); Webmention handles it.
      }
      return;
    }

    const followerCount = await countFollowers(runtime.db);
    if (followerCount === 0) return;

    await ctx.sendActivity({ identifier: handle }, "followers", activity, {
      preferSharedInbox: true,
    });
  });

  registerPostDeletedHook(async (post, runtime) => {
    if (post.kind !== "post" && post.kind !== "reply") return;
    if (post.kind === "reply" && post.meta.privateReply === true) return;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    if (!site.features.activitypub || !site.url) return;

    const existingObj = await runtime.db.first<{ object_uri: string }>(
      "SELECT object_uri FROM activitypub_objects WHERE post_id = ?",
      [post.id]
    );
    if (!existingObj && post.status !== "published") return;

    await runtime.db.execute("DELETE FROM activitypub_objects WHERE post_id = ?", [post.id]);

    const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
    const federation = await buildFederationForSite(runtime, site, site.url);
    const ctx = federation.createContext(new URL(site.url), runtime);
    const noteUri = existingObj?.object_uri
      ? new URL(existingObj.object_uri)
      : ctx.getObjectUri(Note, { identifier: handle, id: post.id });
    const nowInstant = toInstant(new Date().toISOString());
    const tombstone = new Tombstone({
      id: noteUri,
      formerType: Note,
      deleted: nowInstant,
    });
    const delActivity = new Delete({
      id: new URL(`${noteUri.href}#delete-${randomId()}`),
      actor: ctx.getActorUri(handle),
      to: PUBLIC_COLLECTION,
      cc: ctx.getFollowersUri(handle),
      object: tombstone,
      published: nowInstant,
    });

    if (post.kind === "reply") {
      if (!post.inReplyTo || !/^https?:\/\//i.test(post.inReplyTo) || isBskyTargetUrl(post.inReplyTo)) {
        return;
      }
      // Once moved, replies come from the new account (through cross-posting), not this one
      if (await getActivityPubMove(runtime.db)) return;
      try {
        const documentLoader = await ctx.getDocumentLoader({ identifier: handle });
        const remoteObj = await ctx.lookupObject(new URL(post.inReplyTo), { documentLoader });
        if (remoteObj && "getAttribution" in remoteObj && typeof remoteObj.getAttribution === "function") {
          const author = await remoteObj.getAttribution({ documentLoader });
          if (author && "inboxId" in author && author.inboxId) {
            await ctx.sendActivity({ identifier: handle }, author as Recipient, delActivity);
          }
        }
      } catch {
        // Remote target may not be an ActivityPub object.
      }
      return;
    }

    const followerCount = await countFollowers(runtime.db);
    if (followerCount === 0) return;

    await ctx.sendActivity({ identifier: handle }, "followers", delActivity, {
      preferSharedInbox: true,
    });
  });

  registerJobHandler(ACTIVITYPUB_TASK_JOB, async (job, runtime) => {
    const message = job.payload.message as Message | undefined;
    if (!message) return;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    if (!site.url) return;
    const federation = await buildFederationForSite(runtime, site, site.url);
    await federation.processQueuedTask(runtime, message);
  });
}

export async function handleActivityPubRequest(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const reqUrl = new URL(c.req.url);
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? reqUrl.origin);
  if (!site.features.activitypub) {
    return c.notFound();
  }

  const federation = await buildFederationForSite(runtime, site, reqUrl.origin);
  return federation.fetch(c.req.raw, {
    contextData: runtime,
    onNotFound: async () => c.notFound(),
    onNotAcceptable: async () =>
      new Response("Not Acceptable", { status: 406, headers: { "content-type": "text/plain" } }),
  });
}

export function isValidActivityPubHandle(raw: string): boolean {
  const clean = raw.trim().toLowerCase();
  return /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(clean);
}

/**
 * Returns true once this site has any federated ActivityPub activity
 * (followers, federated posts/replies, or followed ActivityPub accounts).
 * Changing the handle after that point breaks remote actor/note URIs and
 * strands followers, so Sumi locks the handle once any of these exist.
 */
export async function isActivityPubHandleLocked(db: SumiRuntime["db"]): Promise<boolean> {
  const [followers, objects, following] = await Promise.all([
    db.first<{ n: number }>("SELECT COUNT(*) AS n FROM activitypub_followers"),
    db.first<{ n: number }>("SELECT COUNT(*) AS n FROM activitypub_objects"),
    db.first<{ n: number }>("SELECT COUNT(*) AS n FROM following WHERE kind = 'activitypub'"),
  ]);
  return Number(followers?.n ?? 0) > 0 || Number(objects?.n ?? 0) > 0 || Number(following?.n ?? 0) > 0;
}

export async function handleListFollowersApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const items = await listFollowers(runtime.db);
  return c.json({ items, total: items.length, software: `sumi/${SUMI_VERSION}` });
}

export async function prepareActivityPubFollow(
  runtime: SumiRuntime,
  site: SiteSettings,
  target: { actorUri: string; inboxUri: string },
  fallbackOrigin: string
): Promise<{ activityId: string; send: () => Promise<void> }> {
  const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
  const origin = (site.url || fallbackOrigin).replace(/\/+$/, "");
  const federation = await buildFederationForSite(runtime, site, origin);
  const ctx = federation.createContext(new URL(origin), runtime);
  const actorUri = ctx.getActorUri(handle);
  const activityId = `${actorUri.href}#follow-${randomId()}`;

  const follow = new Follow({
    id: new URL(activityId),
    actor: actorUri,
    object: new URL(target.actorUri),
  });

  // The caller must persist the activity ID before delivery can trigger a reply.
  return {
    activityId,
    async send() {
      await ctx.sendActivity(
        { identifier: handle },
        { id: new URL(target.actorUri), inboxId: new URL(target.inboxUri) },
        follow
      );
    },
  };
}

export async function sendActivityPubUndoFollow(
  runtime: SumiRuntime,
  site: SiteSettings,
  target: { actorUri: string; inboxUri: string; activityId?: string | null },
  fallbackOrigin: string
): Promise<void> {
  const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
  const origin = (site.url || fallbackOrigin).replace(/\/+$/, "");
  const federation = await buildFederationForSite(runtime, site, origin);
  const ctx = federation.createContext(new URL(origin), runtime);
  const actorUri = ctx.getActorUri(handle);

  const originalFollow = new Follow({
    id: target.activityId ? new URL(target.activityId) : new URL(`${actorUri.href}#follow-undo`),
    actor: actorUri,
    object: new URL(target.actorUri),
  });
  const undo = new Undo({
    id: new URL(`${actorUri.href}#undo-${randomId()}`),
    actor: actorUri,
    object: originalFollow,
  });

  await ctx.sendActivity(
    { identifier: handle },
    {
      id: new URL(target.actorUri),
      inboxId: new URL(target.inboxUri),
    },
    undo
  );
}

export function normalizeActorUriForCompare(uri: string): string {
  return uri.trim().replace(/\/+$/, "");
}

export function extractActorAliases(raw: Record<string, unknown>): string[] {
  const aka = raw.alsoKnownAs;
  if (typeof aka === "string") return [aka];
  if (Array.isArray(aka)) {
    return aka.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  }
  return [];
}

function extractProfileUrlFromActorJson(raw: Record<string, unknown>): string | null {
  const u = raw.url;
  if (typeof u === "string" && /^https?:\/\//i.test(u)) return u;
  if (Array.isArray(u)) {
    for (const item of u) {
      if (typeof item === "string" && /^https?:\/\//i.test(item)) return item;
      if (item && typeof item === "object" && typeof (item as { href?: unknown }).href === "string") {
        const href = (item as { href: string }).href;
        if (/^https?:\/\//i.test(href)) return href;
      }
    }
  } else if (u && typeof u === "object" && typeof (u as { href?: unknown }).href === "string") {
    const href = (u as { href: string }).href;
    if (/^https?:\/\//i.test(href)) return href;
  }
  return typeof raw.id === "string" ? raw.id : null;
}

/**
 * Handles an incoming ActivityPub `Move` activity from an account we follow:
 * verifies bidirectional proof (`actor == object` and target actor's `alsoKnownAs`
 * contains the old actor URI), follows the new actor, unfollows the old actor
 * and updates our `following` table in place.
 */
export async function handleIncomingActivityPubMove(
  runtime: SumiRuntime,
  input: {
    actorUri: string;
    objectUri: string;
    targetUri: string;
    fallbackOrigin: string;
  }
): Promise<{
  moved: boolean;
  reason?: string;
  newTargetId?: string;
  newHandle?: string | null;
}> {
  const oldNorm = normalizeActorUriForCompare(input.actorUri);
  const objNorm = normalizeActorUriForCompare(input.objectUri);
  const targetNorm = normalizeActorUriForCompare(input.targetUri);

  if (!/^https?:\/\//i.test(oldNorm) || !/^https?:\/\//i.test(targetNorm)) {
    return { moved: false, reason: "invalid_uri" };
  }
  if (oldNorm !== objNorm) {
    return { moved: false, reason: "actor_object_mismatch" };
  }
  if (oldNorm === targetNorm) {
    return { moved: false, reason: "same_actor" };
  }

  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? input.fallbackOrigin);
  if (!site.features.activitypub) {
    return { moved: false, reason: "activitypub_disabled" };
  }

  const existing =
    (await getFollowingByTarget(runtime.db, "activitypub", input.actorUri)) ??
    (await getFollowingByTarget(runtime.db, "activitypub", oldNorm));
  if (!existing) {
    return { moved: false, reason: "not_following" };
  }

  // Fetch the new target actor with a signed GET so Authorized Fetch instances
  // (such as mastodon.social) accept the request, then verify bidirectional `alsoKnownAs`.
  let targetJson: Record<string, unknown>;
  try {
    const loaded = await fetchSignedActivityPubDocument(runtime, input.targetUri, input.fallbackOrigin);
    if (!loaded) {
      return { moved: false, reason: "target_fetch_failed" };
    }
    targetJson = loaded;
  } catch {
    return { moved: false, reason: "target_fetch_failed" };
  }

  const aliases = extractActorAliases(targetJson).map(normalizeActorUriForCompare);
  if (!aliases.includes(oldNorm)) {
    return { moved: false, reason: "missing_also_known_as" };
  }

  const newActorUri =
    typeof targetJson.id === "string" && isSafePublicUrl(targetJson.id)
      ? targetJson.id
      : input.targetUri;
  const newInboxUri =
    typeof targetJson.inbox === "string" && isSafePublicUrl(targetJson.inbox)
      ? targetJson.inbox
      : null;
  if (!newInboxUri) {
    return { moved: false, reason: "missing_target_inbox" };
  }

  const preferredUsername =
    typeof targetJson.preferredUsername === "string" && targetJson.preferredUsername.trim()
      ? targetJson.preferredUsername.trim()
      : null;
  let newHandle: string | null = null;
  let newFeedUrl: string | null = null;
  try {
    const newUrlObj = new URL(newActorUri);
    if (preferredUsername) {
      newHandle = `${preferredUsername}@${newUrlObj.host.toLowerCase()}`;
      newFeedUrl = `${newUrlObj.origin}/@${preferredUsername}.rss`;
    }
  } catch {
    // ignore malformed URL
  }
  const newDisplayName =
    typeof targetJson.name === "string" && targetJson.name.trim()
      ? targetJson.name.trim()
      : null;
  const newProfileUrl = extractProfileUrlFromActorJson(targetJson);

  // Check if we already follow the destination actor
  const alreadyFollowingNew = await getFollowingByTarget(runtime.db, "activitypub", newActorUri);
  if (alreadyFollowingNew) {
    await deleteFollowingById(runtime.db, existing.id);
  } else {
    const follow = await prepareActivityPubFollow(
      runtime, site, { actorUri: newActorUri, inboxUri: newInboxUri }, input.fallbackOrigin
    );
    await updateFollowingMovedTarget(runtime.db, existing.id, {
      targetId: newActorUri,
      handle: newHandle,
      displayName: newDisplayName,
      profileUrl: newProfileUrl,
      siteUrl: existing.siteUrl,
      feedUrl: newFeedUrl,
      inboxUri: newInboxUri,
      activityId: follow.activityId,
      status: "pending",
    });
    try {
      await follow.send();
    } catch {
      // Preserve the verified move. Delivery can be retried from Following.
    }
  }

  // Best-effort Undo(Follow) to the old server
  if (existing.inboxUri) {
    await sendActivityPubUndoFollow(
      runtime,
      site,
      {
        actorUri: existing.targetId,
        inboxUri: existing.inboxUri,
        activityId: existing.activityId,
      },
      input.fallbackOrigin
    ).catch(() => {});
  }

  return {
    moved: true,
    newTargetId: newActorUri,
    newHandle,
  };
}

/**
 * Returns true if the HTTP request prefers ActivityPub JSON over HTML.
 */
export function wantsActivityPub(req: Request): boolean {
  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  if (!accept) return false;
  const apIdx = accept.indexOf("application/activity+json");
  const ldIdx = accept.indexOf("application/ld+json");
  const hasAp = apIdx !== -1 || (ldIdx !== -1 && accept.includes("activitystreams"));
  if (!hasAp) return false;
  const htmlIdx = accept.indexOf("text/html");
  if (htmlIdx === -1) return true;
  const bestApIdx = apIdx !== -1 ? apIdx : ldIdx;
  return bestApIdx < htmlIdx;
}

export async function serveActivityPubHomeActor(
  c: AppContext,
  site: SiteSettings
): Promise<Response> {
  const runtime = c.get("runtime");
  const reqUrl = new URL(c.req.url);
  const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
  const federation = await buildFederationForSite(runtime, site, reqUrl.origin);
  const rewritten = new Request(new URL(`/users/${encodeURIComponent(handle)}`, reqUrl.origin), {
    method: "GET",
    headers: { accept: "application/activity+json" },
  });
  const res = await federation.fetch(rewritten, {
    contextData: runtime,
    onNotFound: async () => c.notFound(),
  });
  const headers = new Headers(res.headers);
  headers.set("vary", "Accept");
  return new Response(res.body, { status: res.status, headers });
}

export async function serveActivityPubPostNote(
  c: AppContext,
  site: SiteSettings,
  postId: string
): Promise<Response> {
  const runtime = c.get("runtime");
  const reqUrl = new URL(c.req.url);
  const handle = (site.activitypubConfig.handle || "owner").toLowerCase();
  const federation = await buildFederationForSite(runtime, site, reqUrl.origin);
  const rewritten = new Request(
    new URL(`/users/${encodeURIComponent(handle)}/notes/${encodeURIComponent(postId)}`, reqUrl.origin),
    {
      method: "GET",
      headers: { accept: "application/activity+json" },
    }
  );
  const res = await federation.fetch(rewritten, {
    contextData: runtime,
    onNotFound: async () => c.notFound(),
  });
  const headers = new Headers(res.headers);
  headers.set("vary", "Accept");
  return new Response(res.body, { status: res.status, headers });
}
