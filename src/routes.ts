import { handlePostDelivery, handleRetryDelivery } from "./syndication/delivery.js";
import { handleSyndicationPreview } from "./syndication/preview.js";
import { registerWebsiteCleanup } from "./following/service.js";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { SumiRuntime } from "./ports/index.js";
import type { AppEnv } from "./core/context.js";
import { ensureMigrated } from "./db/migrations.js";
import { getSiteSettings, resolveActivityPubHandleDomain } from "./db/site.js";
import { requireAuth } from "./auth/middleware.js";
import {
  handleAuthorizeGet,
  handleAuthorizePost,
  handleBootstrapSession,
  handleIndieAuthMetadata,
  handleLogout,
  handleOAuthProtectedResourceMetadata,
  handleOAuthRegisterPost,
  handlePasskeyLoginOptions,
  handlePasskeyLoginVerify,
  handlePasskeyRegisterOptions,
  handlePasskeyRegisterVerify,
  handleRevokePost,
  handleTokenPost,
} from "./auth/indieauth.js";
import { handleMcpMethodNotAllowed, handleMcpOptions, handleMcpPost } from "./mcp/web.js";
import {
  handleApplyUpdateApi,
  handleCheckUpdatesApi,
  handleGetUpdatesApi,
  handlePutUpdatesApi,
} from "./updates/api.js";
import { handleMediaServe, handleMediaUpload } from "./api/media.js";
import {
  handleAdminHandoffApi,
  handleAdminPasskeySetupGet,
  handleAdminPasskeySetupStart,
  handleAdminRecoverGet,
  handleAdminRecoverPost,
  handleDeletePasskeyApi,
  handleGetSecurityApi,
  handlePasswordLoginPost,
  handlePasswordTotpPost,
  handleRecoveryClaimApi,
  handleRemovePasswordApi,
  handleSetPasswordApi,
  handleTotpConfirmApi,
  handleTotpDisableApi,
  handleTotpRegenerateRecoveryCodesApi,
  handleTotpSetupApi,
} from "./auth/security.js";
import { handleMicropubGet, handleMicropubPost } from "./api/micropub.js";
import {
  handleDeleteGitHubIntegrationApi,
  handleGetGitHubIntegrationApi,
  handleInstallGitHubThemeApi,
  handleListGitHubReposApi,
  handlePatchThemeApi,
  handlePutGitHubIntegrationApi,
  handleSyncGitHubThemeApi,
} from "./github/api.js";
import { portableBackup } from "./backups/portable.js";
import {
  handleDeleteBackupSnapshotApi,
  handleDeleteBackupTargetApi,
  handleDownloadEncryptedSnapshotApi,
  handleGenerateBackupKeyApi,
  handleGetBackupsApi,
  handleGoogleDriveOAuthCallback,
  handleListBackupSnapshotsApi,
  handlePutBackupTargetApi,
  handleRestoreBackupTargetApi,
  handleRestoreEncryptedUploadApi,
  handleRunBackupTargetApi,
  handleStartGoogleDriveOAuthApi,
} from "./backups/api.js";
import {
  handleCompleteOnboardingApi,
  handleCreatePostApi,
  handleCreateTokenApi,
  handleDeletePostApi,
  handleDeleteThemeApi,
  handleExportApi,
  handleExportZipApi,
  handleGetPostApi,
  handleGetSiteApi,
  handleHealth,
  handleImportApi,
  handleListJobsApi,
  handleListPostsApi,
  handleListThemesApi,
  handleListTokensApi,
  handleMigrate,
  handlePreviewMarkdownApi,
  handlePutThemeApi,
  handleRevokeTokenApi,
  handleRunJobsApi,
  handleStatus,
  handleUpdatePostApi,
  handleUpdateSiteApi,
} from "./api/v1.js";
import {
  handleAdminAppearance,
  handleAdminEditor,
  handleAdminFollowing,
  handleFollowingIcon,
  handleAdminListDetail,
  handleAdminLists,
  handleAdminLoginPage,
  handleAdminOnboarding,
  handleAdminPages,
  handleAdminPosts,
  handleAdminReplies,
  handleAdminSettings,
  handleAdminSocial,
  handlePublicBlogrollOpml,
} from "./admin/admin.js";
import {
  handleCategoryPage,
  handleEntryOrNotFound,
  handleHomeMarkdown,
  handleHomePage,
  handleJsonFeed,
  handleMarkdownOptions,
  handleRssFeed,
  handleSitemap,
  handleThemeAsset,
} from "./render/public.js";
import { serveSumiRuntime } from "./render/runtime.js";
import { serveSumiComments } from "./render/comments.js";
import { serveFeedPresentationScript } from "./render/feeds.js";
import { handleTriggerSyndicationApi, registerSyndicationHooks } from "./syndication/jobs.js";
import {
  handleDeleteSyndicationProviderApi,
  handleListBufferChannelsApi,
  handleListSyndicationProvidersApi,
  handlePutSyndicationProviderApi,
  handleStartSyndicationOAuthApi,
  handleSyndicationOAuthCallback,
  handleTestSyndicationProviderApi,
} from "./syndication/credentials.js";
import {
  handleListFlickrCommentsApi,
  handlePublicFlickrComments,
  handleSyndicationManifest,
  handleSyncRepliesApi,
} from "./syndication/replies-sync.js";
import { registerOutboundWebmentionHooks } from "./webmentions/discover.js";
import {
  handleDeleteWebmentionApi,
  handleListWebmentionsApi,
  handleReceiveWebmention,
  handleUpdateWebmentionApi,
  registerInboundWebmentionHooks,
} from "./webmentions/receive.js";
import {
  handleActivityPubRequest,
  handleListFollowersApi,
  registerActivityPubHooks,
} from "./activitypub/federation.js";
import {
  handleFollowingCsvApi,
  handleGetActivityPubMoveApi,
  handleMoveActivityPubApi,
  handleUndoActivityPubMoveApi,
} from "./activitypub/move-out.js";
import {
  handleMastodonMigrateOAuthCallback,
  handleMigrateMastodonApi,
  handleMigrateMastodonZipApi,
  handleStartMastodonMigrateOAuthApi,
  handleUnlinkMastodonAliasApi,
} from "./activitypub/migrate.js";
import {
  handleCreateFollowingApi,
  handleFailedImportApi,
  handleRetryFollowApi,
  handleImportReviewApi,
  handleDeleteFollowingByIdApi,
  handleDeleteFollowingByUrlApi,
  handleListFollowingApi,
  handleUpdateFollowingApi,
} from "./following/api.js";
import { handleDeleteLensApi, handleListLensesApi, handlePutLensApi } from "./following/lenses.js";
import {
  handleCreateCollectionApi,
  handleCreateCollectionItemApi,
  handleDeleteCollectionApi,
  handleDeleteCollectionItemApi,
  handleGetCollectionApi,
  handleListCollectionItemsApi,
  handleListCollectionsApi,
  handleOwnerClearReservation,
  handleOwnerListRevealedReservations,
  handleOwnerReservationStatus,
  handlePublicCancelReservation,
  handlePublicCollectionStatus,
  handlePublicCreateReservation,
  handleUpdateCollectionApi,
  handleUpdateCollectionItemApi,
} from "./collections/api.js";
import {
  handleMigrateBlueskyImportApi,
  handleMigrateBlueskyPlcRequestApi,
  handleMigrateBlueskyPlcSubmitApi,
} from "./pds/migrate.js";
import { registerPdsRoutes } from "./pds/xrpc.js";

function isFederationHostPath(pathname: string): boolean {
  return (
    pathname === "/.well-known/webfinger" ||
    pathname === "/.well-known/nodeinfo" ||
    pathname.startsWith("/nodeinfo/") ||
    pathname === "/.well-known/atproto-did" ||
    pathname === "/.well-known/did.json" ||
    pathname === "/inbox" ||
    pathname.startsWith("/users/") ||
    pathname.startsWith("/ap/") ||
    pathname.startsWith("/xrpc/")
  );
}

export interface CreateAppOptions {
  registerExtraRoutes?: (app: Hono<AppEnv>) => void;
}

/**
 * Returns the canonical redirect target URL if `reqUrl` hits the `www.` / apex
 * counterpart of `canonicalSiteUrl` (for example `www.example.com` when the site
 * lives at `example.com`, or vice versa). Returns null otherwise.
 */
export function resolveCanonicalWwwRedirect(
  reqUrl: URL,
  canonicalSiteUrl: string | undefined | null
): string | null {
  if (!canonicalSiteUrl) return null;
  let canonical: URL;
  try {
    canonical = new URL(canonicalSiteUrl);
  } catch {
    return null;
  }
  const reqHost = reqUrl.hostname.toLowerCase();
  const siteHost = canonical.hostname.toLowerCase();
  if (!reqHost || !siteHost || reqHost === siteHost) return null;
  const isWwwToApex = reqHost === `www.${siteHost}`;
  const isApexToWww = `www.${reqHost}` === siteHost;
  if (!isWwwToApex && !isApexToWww) return null;
  // When a site lives on www.<domain>, serve ActivityPub/WebFinger/ATProto discovery
  // directly on the naked domain so @handle@<domain> works without a redirect hop.
  if (isApexToWww && isFederationHostPath(reqUrl.pathname)) return null;
  return `${canonical.origin}${reqUrl.pathname}${reqUrl.search}`;
}

export function createApp(runtime: SumiRuntime, options: CreateAppOptions = {}): Hono<AppEnv> {
  registerSyndicationHooks();
  registerOutboundWebmentionHooks();
  registerInboundWebmentionHooks();
  registerActivityPubHooks();
  registerWebsiteCleanup();

  const app = new Hono<AppEnv>();

  // Handlers read bodies with c.req.json(); a malformed body is the client's mistake, not a server error
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof SyntaxError && (c.req.header("content-type") ?? "").toLowerCase().includes("json")) {
      return c.json({ error: "invalid_request", message: "The request body isn't valid JSON." }, 400);
    }
    console.error(err);
    return c.text("Internal Server Error", 500);
  });

  // Inject runtime, auto-apply SQLite migrations and attach baseline security headers
  app.use("*", async (c, next) => {
    c.set("runtime", runtime);
    await ensureMigrated(runtime.db);
    await next();
    const res = c.res;
    if (res) {
      if (!res.headers.has("x-content-type-options")) {
        res.headers.set("x-content-type-options", "nosniff");
      }
      const requestUrl = new URL(c.req.url);
      // Only sent over HTTPS (browsers ignore it otherwise); subdomains are left alone
      if (requestUrl.protocol === "https:" && !res.headers.has("strict-transport-security")) {
        res.headers.set("strict-transport-security", "max-age=31536000");
      }
      const pathname = requestUrl.pathname;
      const isSensitive =
        pathname === "/admin" ||
        pathname.startsWith("/admin/") ||
        pathname.startsWith("/auth/") ||
        pathname.startsWith("/pds/oauth/");
      if (isSensitive) {
        if (!res.headers.has("x-frame-options")) res.headers.set("x-frame-options", "DENY");
        // Native form POSTs under no-referrer can send Origin: null, which fails
        // session validation. Keep form origins local and suppress referrers on redirects.
        const html = res.headers.get("content-type")?.startsWith("text/html");
        res.headers.set("referrer-policy", html && res.status === 200 ? "same-origin" : "no-referrer");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        if (!res.headers.has("content-security-policy")) {
          res.headers.set("content-security-policy", "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
        }
      } else if (!res.headers.has("referrer-policy")) {
        res.headers.set("referrer-policy", "strict-origin-when-cross-origin");
      }
    }
  });

  // Canonical www <-> apex redirect + split-domain ActivityPub host handling:
  // 1. If a request hits the www/apex counterpart of `site.url` (e.g. www.example.com
  //    when the site lives at example.com, or vice versa), redirect permanently to
  //    the canonical host (unless it's a federation path on a split-domain AP host).
  // 2. If a secondary domain (e.g. example.com) points at the same Sumi instance as
  //    the website (e.g. blog.example.com), serve ActivityPub/WebFinger/ATProto routes
  //    directly on the secondary host and redirect normal browser visits to the
  //    canonical website URL.
  app.use("*", async (c, next) => {
    const reqUrl = new URL(c.req.url);
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? reqUrl.origin);
    const apDomain = resolveActivityPubHandleDomain(site, reqUrl.origin);
    const reqHost = reqUrl.hostname.toLowerCase();
    const isSplitFederationPath = Boolean(apDomain && reqHost === apDomain && isFederationHostPath(reqUrl.pathname));

    if (!isSplitFederationPath) {
      const wwwTarget = resolveCanonicalWwwRedirect(reqUrl, site.url);
      if (wwwTarget) {
        const status = c.req.method === "GET" || c.req.method === "HEAD" ? 301 : 308;
        return c.redirect(wwwTarget, status);
      }
    }

    if (apDomain) {
      let siteHost = "";
      try {
        siteHost = new URL(site.url).hostname.toLowerCase();
      } catch {
        siteHost = "";
      }
      if (reqHost === apDomain && siteHost && reqHost !== siteHost && !isFederationHostPath(reqUrl.pathname)) {
        const target = `${site.url}${reqUrl.pathname}${reqUrl.search}`;
        return c.redirect(target, 302);
      }
    }
    await next();
  });

  // Sumi browser runtime, comments runtime, feed presentation & theme assets
  app.get("/_sumi/runtime.js", serveSumiRuntime);
  app.get("/_sumi/comments.js", serveSumiComments);
  app.get("/_sumi/replies.js", serveSumiComments);
  app.get("/_sumi/comments/flickr/:postId", handlePublicFlickrComments);
  app.get("/_sumi/feed.js", serveFeedPresentationScript);
  app.get("/_sumi/theme/:themeId/v/:version/:asset{.+}", handleThemeAsset);
  app.on("HEAD", "/_sumi/theme/:themeId/v/:version/:asset{.+}", handleThemeAsset);
  app.get("/_sumi/theme/:themeId/:asset{.+}", handleThemeAsset);
  app.on("HEAD", "/_sumi/theme/:themeId/:asset{.+}", handleThemeAsset);

  // IndieAuth, OAuth 2.1 Discovery & Passkeys
  // Note: root /.well-known/oauth-protected-resource is reserved for ATProto PDS;
  // MCP uses the RFC 9728 path-scoped /.well-known/oauth-protected-resource/mcp.
  app.get("/.well-known/oauth-protected-resource/mcp", handleOAuthProtectedResourceMetadata);
  app.get("/.well-known/oauth-authorization-server", handleIndieAuthMetadata);
  app.post("/auth/register", handleOAuthRegisterPost);
  app.options("/auth/register", handleMcpOptions);
  app.get("/auth/authorize", handleAuthorizeGet);
  app.post("/auth/authorize", handleAuthorizePost);
  app.post("/auth/token", handleTokenPost);
  app.options("/auth/token", handleMcpOptions);
  app.post("/auth/revoke", handleRevokePost);

  // Remote MCP server (Streamable HTTP, enabled by default)
  app.post("/mcp", handleMcpPost);
  app.options("/mcp", handleMcpOptions);
  app.get("/mcp", handleMcpMethodNotAllowed);
  app.delete("/mcp", handleMcpMethodNotAllowed);
  app.post("/auth/session", handleBootstrapSession);
  app.post("/auth/logout", handleLogout);
  app.post("/auth/passkey/register/options", requireAuth("admin"), handlePasskeyRegisterOptions);
  app.post("/auth/passkey/register/verify", requireAuth("admin"), handlePasskeyRegisterVerify);
  app.post("/auth/passkey/login/options", handlePasskeyLoginOptions);
  app.post("/auth/passkey/login/verify", handlePasskeyLoginVerify);
  app.post("/auth/password/login", handlePasswordLoginPost);
  app.post("/auth/password/totp", handlePasswordTotpPost);
  app.get("/admin/recover", handleAdminRecoverGet);
  app.post("/admin/recover", handleAdminRecoverPost);
  app.get("/admin/passkey-setup", handleAdminPasskeySetupGet);
  app.post("/admin/passkey-setup/start", handleAdminPasskeySetupStart);
  app.post("/api/v1/recovery/claim", handleRecoveryClaimApi);
  app.post("/api/v1/auth/handoff", requireAuth("admin"), handleAdminHandoffApi);
  app.get("/api/v1/auth/security", requireAuth("admin"), handleGetSecurityApi);
  app.post("/api/v1/auth/password", requireAuth("admin"), handleSetPasswordApi);
  app.delete("/api/v1/auth/password", requireAuth("admin"), handleRemovePasswordApi);
  app.delete("/api/v1/auth/passkeys/:id", requireAuth("admin"), handleDeletePasskeyApi);
  app.post("/api/v1/auth/totp/setup", requireAuth("admin"), handleTotpSetupApi);
  app.post("/api/v1/auth/totp/confirm", requireAuth("admin"), handleTotpConfirmApi);
  app.post("/api/v1/auth/totp/recovery-codes", requireAuth("admin"), handleTotpRegenerateRecoveryCodesApi);
  app.delete("/api/v1/auth/totp", requireAuth("admin"), handleTotpDisableApi);

  // Standard Micropub & Media Endpoint
  app.get("/micropub", requireAuth(), handleMicropubGet);
  app.post("/micropub", requireAuth(), handleMicropubPost);
  app.post("/media", requireAuth("media"), handleMediaUpload);
  app.get("/media/*", handleMediaServe);
  app.on("HEAD", "/media/*", handleMediaServe);

  // Sumi extension API (v1)
  app.get("/api/v1/health", handleHealth);
  app.get("/api/v1/status", requireAuth("admin"), handleStatus);
  app.post("/api/v1/admin/migrate", requireAuth("admin"), handleMigrate);
  app.get("/api/v1/updates", requireAuth("admin"), handleGetUpdatesApi);
  app.put("/api/v1/updates", requireAuth("admin"), handlePutUpdatesApi);
  app.post("/api/v1/updates/check", requireAuth("admin"), handleCheckUpdatesApi);
  app.post("/api/v1/updates/apply", requireAuth("admin"), handleApplyUpdateApi);
  app.get("/api/v1/jobs", requireAuth("admin"), handleListJobsApi);
  app.post("/api/v1/jobs/run", requireAuth("admin"), handleRunJobsApi);
  app.get("/api/v1/posts", requireAuth("admin"), handleListPostsApi);
  app.post("/api/v1/posts", requireAuth("create"), handleCreatePostApi);
  app.get("/api/v1/posts/:id", requireAuth("admin"), handleGetPostApi);
  app.patch("/api/v1/posts/:id", requireAuth("update"), handleUpdatePostApi);
  app.delete("/api/v1/posts/:id", requireAuth("delete"), handleDeletePostApi);
  app.post("/api/v1/syndication/preview", requireAuth("admin"), handleSyndicationPreview);
  app.get("/api/v1/posts/:id/delivery", requireAuth("admin"), handlePostDelivery);
  app.post("/api/v1/posts/:id/delivery/retry", requireAuth("admin"), handleRetryDelivery);
  app.post("/api/v1/posts/:id/syndicate", requireAuth("admin"), handleTriggerSyndicationApi);
  app.get("/api/v1/syndication/providers", requireAuth("admin"), handleListSyndicationProvidersApi);
  app.put("/api/v1/syndication/providers/:provider", requireAuth("admin"), handlePutSyndicationProviderApi);
  app.delete("/api/v1/syndication/providers/:provider", requireAuth("admin"), handleDeleteSyndicationProviderApi);
  app.post("/api/v1/syndication/providers/:provider/test", requireAuth("admin"), handleTestSyndicationProviderApi);
  app.get("/api/v1/syndication/buffer/channels", requireAuth("admin"), handleListBufferChannelsApi);
  app.post("/api/v1/syndication/oauth/:provider/start", requireAuth("admin"), handleStartSyndicationOAuthApi);
  app.get("/admin/social/oauth/:provider/callback", handleSyndicationOAuthCallback);
  app.get("/api/v1/webmentions", requireAuth("admin"), handleListWebmentionsApi);
  app.patch("/api/v1/webmentions/:id", requireAuth("admin"), handleUpdateWebmentionApi);
  app.delete("/api/v1/webmentions/:id", requireAuth("admin"), handleDeleteWebmentionApi);
  app.post("/api/v1/replies/sync", requireAuth("admin"), handleSyncRepliesApi);
  app.get("/api/v1/flickr/comments", requireAuth("admin"), handleListFlickrCommentsApi);
  app.get("/api/v1/activitypub/followers", requireAuth("admin"), handleListFollowersApi);
  app.get("/api/v1/activitypub/move", requireAuth("admin"), handleGetActivityPubMoveApi);
  app.post("/api/v1/activitypub/move", requireAuth("admin"), handleMoveActivityPubApi);
  app.delete("/api/v1/activitypub/move", requireAuth("admin"), handleUndoActivityPubMoveApi);
  app.get("/api/v1/activitypub/following.csv", requireAuth("admin"), handleFollowingCsvApi);
  app.get("/api/v1/following", requireAuth("admin"), handleListFollowingApi);
  app.post("/api/v1/following", requireAuth("admin"), handleCreateFollowingApi);
  app.post("/api/v1/following/:id/retry", requireAuth("admin"), handleRetryFollowApi);
  app.post("/api/v1/following/:id/import-review", requireAuth("admin"), handleImportReviewApi);
  app.post("/api/v1/following/:id/import-failure", requireAuth("admin"), handleFailedImportApi);
  app.patch("/api/v1/following/:id", requireAuth("admin"), handleUpdateFollowingApi);
  app.delete("/api/v1/following", requireAuth("admin"), handleDeleteFollowingByUrlApi);
  app.delete("/api/v1/following/:id", requireAuth("admin"), handleDeleteFollowingByIdApi);
  app.get("/api/v1/lenses", requireAuth("admin"), handleListLensesApi);
  app.put("/api/v1/lenses/:id", requireAuth("admin"), handlePutLensApi);
  app.delete("/api/v1/lenses/:id", requireAuth("admin"), handleDeleteLensApi);
  app.get("/api/v1/collections", requireAuth("admin"), handleListCollectionsApi);
  app.post("/api/v1/collections", requireAuth("admin"), handleCreateCollectionApi);
  app.get("/api/v1/collections/:name", requireAuth("admin"), handleGetCollectionApi);
  app.patch("/api/v1/collections/:name", requireAuth("admin"), handleUpdateCollectionApi);
  app.delete("/api/v1/collections/:name", requireAuth("admin"), handleDeleteCollectionApi);
  app.get("/api/v1/collections/:name/items", requireAuth("admin"), handleListCollectionItemsApi);
  app.post("/api/v1/collections/:name/items", requireAuth("admin"), handleCreateCollectionItemApi);
  app.patch("/api/v1/collections/:name/items/:slug", requireAuth("admin"), handleUpdateCollectionItemApi);
  app.delete("/api/v1/collections/:name/items/:slug", requireAuth("admin"), handleDeleteCollectionItemApi);

  // Public & Owner Wishlist Reservation endpoints
  app.get("/_sumi/collections/:name/public-status", handlePublicCollectionStatus);
  app.post("/_sumi/collections/:name/public-status", handlePublicCollectionStatus);
  app.post("/_sumi/collections/:name/reservations", handlePublicCreateReservation);
  app.post("/_sumi/collections/:name/reservations/cancel", handlePublicCancelReservation);
  app.get("/_sumi/collections/:name/reservations", requireAuth("admin"), handleOwnerListRevealedReservations);
  app.get("/_sumi/collections/:name/reservations/:slug/status", requireAuth("admin"), handleOwnerReservationStatus);
  app.delete("/_sumi/collections/:name/reservations/:slug", requireAuth("admin"), handleOwnerClearReservation);
  app.post("/api/v1/migrate/mastodon", requireAuth("admin"), handleMigrateMastodonApi);
  app.post("/api/v1/migrate/mastodon/archive-zip", requireAuth("admin"), handleMigrateMastodonZipApi);
  app.delete("/api/v1/migrate/mastodon/link", requireAuth("admin"), handleUnlinkMastodonAliasApi);
  app.post("/api/v1/migrate/mastodon/oauth/start", requireAuth("admin"), handleStartMastodonMigrateOAuthApi);
  app.get("/admin/social/migrate/mastodon/callback", handleMastodonMigrateOAuthCallback);
  app.post("/api/v1/migrate/bluesky/import", requireAuth("admin"), handleMigrateBlueskyImportApi);
  app.post("/api/v1/migrate/bluesky/plc/request", requireAuth("admin"), handleMigrateBlueskyPlcRequestApi);
  app.post("/api/v1/migrate/bluesky/plc/submit", requireAuth("admin"), handleMigrateBlueskyPlcSubmitApi);
  app.get("/api/v1/site", requireAuth("admin"), handleGetSiteApi);
  app.patch("/api/v1/site", requireAuth("admin"), handleUpdateSiteApi);
  app.get("/api/v1/themes", requireAuth("admin"), handleListThemesApi);
  app.post("/api/v1/themes/github", requireAuth("admin"), handleInstallGitHubThemeApi);
  app.put("/api/v1/themes/:id", requireAuth("admin"), handlePutThemeApi);
  app.patch("/api/v1/themes/:id", requireAuth("admin"), handlePatchThemeApi);
  app.post("/api/v1/themes/:id/sync", requireAuth("admin"), handleSyncGitHubThemeApi);
  app.delete("/api/v1/themes/:id", requireAuth("admin"), handleDeleteThemeApi);
  app.get("/api/v1/integrations/github", requireAuth("admin"), handleGetGitHubIntegrationApi);
  app.put("/api/v1/integrations/github", requireAuth("admin"), handlePutGitHubIntegrationApi);
  app.delete("/api/v1/integrations/github", requireAuth("admin"), handleDeleteGitHubIntegrationApi);
  app.get("/api/v1/integrations/github/repos", requireAuth("admin"), handleListGitHubReposApi);
  app.post("/api/v1/backups/portable/:operation", requireAuth("admin"), portableBackup);
  app.get("/api/v1/backups", requireAuth("admin"), handleGetBackupsApi);
  app.post("/api/v1/backups/encryption/generate", requireAuth("admin"), handleGenerateBackupKeyApi);
  app.get("/api/v1/backups/snapshot.enc", requireAuth("admin"), handleDownloadEncryptedSnapshotApi);
  app.post("/api/v1/backups/restore/upload", requireAuth("admin"), handleRestoreEncryptedUploadApi);
  app.post("/api/v1/backups/oauth/gdrive/start", requireAuth("admin"), handleStartGoogleDriveOAuthApi);
  app.get("/admin/settings/oauth/gdrive/callback", handleGoogleDriveOAuthCallback);
  app.put("/api/v1/backups/targets/:provider", requireAuth("admin"), handlePutBackupTargetApi);
  app.delete("/api/v1/backups/targets/:provider", requireAuth("admin"), handleDeleteBackupTargetApi);
  app.post("/api/v1/backups/targets/:provider/run", requireAuth("admin"), handleRunBackupTargetApi);
  app.get("/api/v1/backups/targets/:provider/snapshots", requireAuth("admin"), handleListBackupSnapshotsApi);
  app.delete("/api/v1/backups/targets/:provider/snapshots/:snapshotId", requireAuth("admin"), handleDeleteBackupSnapshotApi);
  app.post("/api/v1/backups/targets/:provider/restore", requireAuth("admin"), handleRestoreBackupTargetApi);
  app.get("/api/v1/tokens", requireAuth("admin"), handleListTokensApi);
  app.post("/api/v1/tokens", requireAuth("admin"), handleCreateTokenApi);
  app.delete("/api/v1/tokens/:id", requireAuth("admin"), handleRevokeTokenApi);
  app.post("/api/v1/media", requireAuth("media"), handleMediaUpload);
  app.post("/api/v1/onboarding/complete", requireAuth("admin"), handleCompleteOnboardingApi);
  app.post("/api/v1/preview", requireAuth("create"), handlePreviewMarkdownApi);
  app.get("/api/v1/export", requireAuth("admin"), handleExportApi);
  app.get("/api/v1/export.zip", requireAuth("admin"), handleExportZipApi);
  app.post("/api/v1/import", requireAuth("admin"), handleImportApi);

  // Site-branded web admin & guided onboarding
  app.get("/admin/login", handleAdminLoginPage);
  app.get("/admin/setup", handleAdminOnboarding);
  app.get("/admin", handleAdminPosts);
  app.get("/admin/write", handleAdminEditor);
  app.get("/admin/edit/:id", handleAdminEditor);
  app.get("/admin/pages", handleAdminPages);
  app.get("/admin/lists", handleAdminLists);
  app.get("/admin/lists/:name", handleAdminListDetail);
  app.get("/admin/replies", handleAdminReplies);
  app.get("/admin/following", handleAdminFollowing);
  app.get("/admin/following/:id/icon", requireAuth("admin"), handleFollowingIcon);
  app.get("/admin/appearance", handleAdminAppearance);
  app.get("/admin/social", handleAdminSocial);
  app.get("/admin/settings", handleAdminSettings);

  // Webmentions endpoint
  app.post("/webmention", handleReceiveWebmention);

  // ActivityPub federation (Fedify)
  app.get("/.well-known/webfinger", handleActivityPubRequest);
  app.get("/.well-known/nodeinfo", handleActivityPubRequest);
  app.get("/nodeinfo/*", handleActivityPubRequest);
  app.all("/users/*", handleActivityPubRequest);
  app.post("/inbox", handleActivityPubRequest);

  // Embedded ATProto PDS (XRPC, OAuth 2.1, DID, firehose)
  registerPdsRoutes(app);

  // Mount extra routes if provided
  if (options.registerExtraRoutes) {
    options.registerExtraRoutes(app);
  }

  // Feeds, sitemap, Markdown index & syndication manifest
  app.get("/index.md", (c) => handleHomeMarkdown(c));
  app.on("OPTIONS", "/index.md", () => handleMarkdownOptions());
  app.get("/feed.xml", (c) => handleRssFeed(c));
  app.get("/feed.json", (c) => handleJsonFeed(c));
  app.get("/sitemap.xml", (c) => handleSitemap(c));
  app.get("/blogroll.opml", handlePublicBlogrollOpml);
  app.get("/syndication.json", handleSyndicationManifest);
  app.get("/categories/:slug/feed.xml", (c) => handleRssFeed(c, c.req.param("slug")));
  app.get("/categories/:slug/feed.json", (c) => handleJsonFeed(c, c.req.param("slug")));

  // Public site routes
  app.get("/", (c) => handleHomePage(c, 1));
  app.get("/page/:page", (c) => {
    const n = Number(c.req.param("page"));
    return Number.isInteger(n) && n >= 1 ? handleHomePage(c, n) : handleEntryOrNotFound(c);
  });
  app.get("/page/:page/", (c) => {
    const n = Number(c.req.param("page"));
    return Number.isInteger(n) && n >= 1 ? handleHomePage(c, n) : handleEntryOrNotFound(c);
  });
  app.get("/categories/:slug", (c) => handleCategoryPage(c, 1));
  app.get("/categories/:slug/", (c) => handleCategoryPage(c, 1));
  app.get("/categories/:slug/page/:page", (c) => {
    const n = Number(c.req.param("page"));
    return Number.isInteger(n) && n >= 1 ? handleCategoryPage(c, n) : handleEntryOrNotFound(c);
  });
  app.get("/categories/:slug/page/:page/", (c) => {
    const n = Number(c.req.param("page"));
    return Number.isInteger(n) && n >= 1 ? handleCategoryPage(c, n) : handleEntryOrNotFound(c);
  });

  // Posts, pages and 404
  app.on("OPTIONS", "*", (c) => {
    const pathname = new URL(c.req.url).pathname.toLowerCase();
    if (pathname.endsWith(".md")) {
      return handleMarkdownOptions();
    }
    return c.body(null, 405);
  });
  app.get("*", handleEntryOrNotFound);

  return app;
}
