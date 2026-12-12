import type { Database } from "../ports/index.js";
import { reconcileThemeCollections } from "../collections/db.js";
import { getCustomTheme } from "./themes.js";
import {
  DEFAULT_ACTIVITYPUB_CONFIG,
  DEFAULT_FEATURES,
  DEFAULT_PDS_CONFIG,
  DEFAULT_SYNDICATION_CONFIG,
  type ActivityPubConfig,
  type PdsConfig,
  type SiteFeatures,
  type SyndicationConfig,
} from "../env.js";
import type { UrlStyle } from "../content/slug.js";

export interface NavigationItem {
  name: string;
  url: string;
}

export interface SocialItem {
  name: string;
  url: string;
  relMe?: boolean;
}

export interface SiteSettings {
  title: string;
  url: string;
  author: string;
  description: string | null;
  lang: string;
  timezone: string;
  avatar: string | null;
  navigation: NavigationItem[];
  social: SocialItem[];
  categories: string[];
  postsPerPage: number;
  feedLimit?: number;
  urlStyle: UrlStyle;
  themeId: string;
  themeSettings: Record<string, string | number | boolean>;
  features: SiteFeatures;
  syndicationConfig: SyndicationConfig;
  activitypubConfig: ActivityPubConfig;
  pdsConfig: PdsConfig;
  updatedAt: string;
}

interface SiteSettingsRow {
  title: string;
  url: string;
  author: string;
  description: string | null;
  lang: string;
  timezone: string;
  avatar: string | null;
  navigation_json: string;
  social_json: string;
  categories_json?: string;
  posts_per_page: number;
  feed_limit: number;
  url_style: string;
  theme_id: string;
  theme_settings_json: string;
  features_json: string;
  syndication_config_json?: string;
  activitypub_config_json?: string;
  pds_config_json?: string;
  updated_at: string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSettings(row: SiteSettingsRow): SiteSettings {
  const parsedFeatures = parseJson<Partial<SiteFeatures>>(row.features_json, {});
  const parsedSyndication = parseJson<Partial<SyndicationConfig>>(row.syndication_config_json, {});
  const parsedActivityPub = parseJson<Partial<ActivityPubConfig>>(row.activitypub_config_json, {});
  const parsedPds = parseJson<Partial<PdsConfig>>(row.pds_config_json, {});
  return {
    title: row.title,
    url: row.url.replace(/\/+$/, ""),
    author: row.author,
    description: row.description,
    lang: row.lang || "en",
    timezone: row.timezone || "UTC",
    avatar: row.avatar,
    navigation: parseJson<NavigationItem[]>(row.navigation_json, []),
    social: parseJson<SocialItem[]>(row.social_json, []),
    categories: parseJson<string[]>(row.categories_json, []),
    feedLimit: row.feed_limit ?? 30,
    postsPerPage: Math.max(1, row.posts_per_page || 20),
    urlStyle: row.url_style === "slug" ? "slug" : "dated",
    themeId: row.theme_id || "editorial",
    themeSettings: parseJson<Record<string, string | number | boolean>>(row.theme_settings_json, {}),
    features: { ...DEFAULT_FEATURES, ...parsedFeatures },
    syndicationConfig: {
      targets: Array.isArray(parsedSyndication.targets) ? parsedSyndication.targets : [],
      settings: parsedSyndication.settings && typeof parsedSyndication.settings === "object" ? parsedSyndication.settings : {},
    },
    activitypubConfig: { ...DEFAULT_ACTIVITYPUB_CONFIG, ...parsedActivityPub },
    pdsConfig: { ...DEFAULT_PDS_CONFIG, ...parsedPds },
    updatedAt: row.updated_at,
  };
}

export function effectiveSiteAuthor(site: Pick<SiteSettings, "title" | "author">): string {
  return site.author.trim() || site.title;
}

export async function getSiteSettings(db: Database, fallbackOrigin = "http://localhost:8787"): Promise<SiteSettings> {
  const row = await db.first<SiteSettingsRow>("SELECT * FROM site_settings WHERE id = 1");

  if (row) {
    return rowToSettings(row);
  }

  const now = new Date().toISOString();
  const defaultUrl = fallbackOrigin.replace(/\/+$/, "");
  const defaults: SiteSettings = {
    title: "My Site",
    url: defaultUrl,
    author: "",
    description: "Notes, essays and photos.",
    lang: "en",
    timezone: "UTC",
    avatar: null,
    navigation: [],
    social: [],
    categories: [],
    postsPerPage: 20,
    feedLimit: 30,
    urlStyle: "dated",
    themeId: "editorial",
    themeSettings: {},
    features: { ...DEFAULT_FEATURES },
    syndicationConfig: { ...DEFAULT_SYNDICATION_CONFIG, targets: [], settings: {} },
    activitypubConfig: {
      ...DEFAULT_ACTIVITYPUB_CONFIG,
      handle: deriveDefaultActivityPubHandle(defaultUrl),
    },
    pdsConfig: { ...DEFAULT_PDS_CONFIG },
    updatedAt: now,
  };

  // Do not persist unauthenticated request origins on read; settings are
  // persisted explicitly on the first authenticated write via updateSiteSettings.
  return defaults;
}

export type SiteSettingsPatch = Partial<{
  title: string;
  url: string;
  author: string;
  description: string | null;
  lang: string;
  timezone: string;
  avatar: string | null;
  navigation: NavigationItem[];
  social: SocialItem[];
  categories: string[];
  postsPerPage: number;
  feedLimit?: number;
  urlStyle: UrlStyle;
  themeId: string;
  themeSettings: Record<string, string | number | boolean>;
  features: Partial<SiteFeatures>;
  syndicationConfig: Partial<SyndicationConfig>;
  activitypubConfig: Partial<ActivityPubConfig>;
  pdsConfig: Partial<PdsConfig>;
}>;

export async function updateSiteSettings(
  db: Database,
  patch: SiteSettingsPatch,
  fallbackOrigin?: string
): Promise<SiteSettings> {
  const current = await getSiteSettings(db, fallbackOrigin);
  const next: SiteSettings = {
    ...current,
    title: patch.title !== undefined ? patch.title.trim() || current.title : current.title,
    url: patch.url !== undefined ? patch.url.trim().replace(/\/+$/, "") || current.url : current.url,
    author: patch.author !== undefined ? patch.author.trim() : current.author,
    description: patch.description !== undefined ? patch.description : current.description,
    lang: patch.lang !== undefined ? patch.lang.trim() || "en" : current.lang,
    timezone: patch.timezone !== undefined ? patch.timezone.trim() || "UTC" : current.timezone,
    avatar: patch.avatar !== undefined ? patch.avatar : current.avatar,
    navigation: patch.navigation !== undefined ? patch.navigation : current.navigation,
    social: patch.social !== undefined ? patch.social : current.social,
    categories: patch.categories !== undefined
      ? Array.from(new Set(patch.categories.map((c) => c.trim()).filter(Boolean)))
      : current.categories,
    feedLimit: typeof patch.feedLimit === "number" && Number.isInteger(patch.feedLimit)
      ? Math.max(1, Math.min(500, patch.feedLimit))
      : current.feedLimit ?? 30,
    postsPerPage: patch.postsPerPage !== undefined ? Math.max(1, Math.min(100, patch.postsPerPage)) : current.postsPerPage,
    urlStyle: patch.urlStyle !== undefined ? patch.urlStyle : current.urlStyle,
    themeId: patch.themeId !== undefined ? patch.themeId.trim() || "editorial" : current.themeId,
    themeSettings: patch.themeSettings !== undefined ? { ...current.themeSettings, ...patch.themeSettings } : current.themeSettings,
    features: patch.features !== undefined ? { ...current.features, ...patch.features } : current.features,
    syndicationConfig: patch.syndicationConfig !== undefined
      ? {
          targets: patch.syndicationConfig.targets ?? current.syndicationConfig.targets,
          settings: { ...current.syndicationConfig.settings, ...(patch.syndicationConfig.settings ?? {}) },
        }
      : current.syndicationConfig,
    activitypubConfig: patch.activitypubConfig !== undefined
      ? {
          handle:
            (patch.activitypubConfig.handle ?? current.activitypubConfig.handle).trim().toLowerCase() ||
            deriveDefaultActivityPubHandle(
              patch.url !== undefined ? patch.url.trim().replace(/\/+$/, "") || current.url : current.url
            ),
          domain: patch.activitypubConfig.domain !== undefined
            ? (patch.activitypubConfig.domain?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") || null)
            : current.activitypubConfig.domain,
          summary: patch.activitypubConfig.summary !== undefined ? patch.activitypubConfig.summary : current.activitypubConfig.summary,
          alsoKnownAs: patch.activitypubConfig.alsoKnownAs !== undefined
            ? patch.activitypubConfig.alsoKnownAs.map((u) => u.trim()).filter(Boolean)
            : current.activitypubConfig.alsoKnownAs,
        }
      : current.activitypubConfig,
    pdsConfig: patch.pdsConfig !== undefined
      ? {
          ...current.pdsConfig,
          ...patch.pdsConfig,
          handle: patch.pdsConfig.handle !== undefined
            ? (patch.pdsConfig.handle?.trim().toLowerCase() || null)
            : current.pdsConfig.handle,
        }
      : current.pdsConfig,
    updatedAt: new Date().toISOString(),
  };

  await db.execute(
    `INSERT INTO site_settings (
      id, title, url, author, description, lang, timezone, avatar,
      navigation_json, social_json, categories_json, posts_per_page, feed_limit, url_style, theme_id,
      theme_settings_json, features_json, syndication_config_json,
      activitypub_config_json, pds_config_json, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      url = excluded.url,
      author = excluded.author,
      description = excluded.description,
      lang = excluded.lang,
      timezone = excluded.timezone,
      avatar = excluded.avatar,
      navigation_json = excluded.navigation_json,
      social_json = excluded.social_json,
      categories_json = excluded.categories_json,
      feed_limit = excluded.feed_limit,
      posts_per_page = excluded.posts_per_page,
      url_style = excluded.url_style,
      theme_id = excluded.theme_id,
      theme_settings_json = excluded.theme_settings_json,
      features_json = excluded.features_json,
      syndication_config_json = excluded.syndication_config_json,
      activitypub_config_json = excluded.activitypub_config_json,
      pds_config_json = excluded.pds_config_json,
      updated_at = excluded.updated_at`,
    [
      next.title,
      next.url,
      next.author,
      next.description,
      next.lang,
      next.timezone,
      next.avatar,
      JSON.stringify(next.navigation),
      JSON.stringify(next.social),
      JSON.stringify(next.categories),
      next.postsPerPage,
      next.feedLimit,
      next.urlStyle,
      next.themeId,
      JSON.stringify(next.themeSettings),
      JSON.stringify(next.features),
      JSON.stringify(next.syndicationConfig),
      JSON.stringify(next.activitypubConfig),
      JSON.stringify(next.pdsConfig),
      next.updatedAt,
    ]
  );

  if (patch.themeId !== undefined) {
    const activeTheme = await getCustomTheme(db, next.themeId);
    if (activeTheme?.manifest.collections?.length) {
      await reconcileThemeCollections(db, activeTheme.manifest.collections);
    }
  }

  return next;
}

/**
 * Strips a leading `www.` prefix from a hostname when a naked domain remains
 * (for example `www.example.com` -> `example.com`, leaving `www.com` untouched).
 */
export function stripWwwPrefix(hostOrHostname: string): string {
  const lower = hostOrHostname.trim().toLowerCase();
  if (!lower.startsWith("www.")) return lower;
  const hostWithoutPort = lower.split(":", 1)[0] ?? lower;
  return hostWithoutPort.slice(4).includes(".") ? lower.slice(4) : lower;
}

/**
 * Derives a sensible default ActivityPub username from a site's URL or hostname
 * (for example `https://www.feralfeedback.com` -> `feralfeedback`,
 * `https://notes.example.com` -> `notes`). Falls back to `"me"` for localhost,
 * IP addresses or hosts that do not yield a valid handle label.
 */
export function deriveDefaultActivityPubHandle(siteUrlOrHost: string | null | undefined): string {
  const raw = (siteUrlOrHost ?? "").trim();
  if (!raw) return "me";
  let hostname = raw;
  try {
    hostname = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname;
  } catch {
    hostname = raw.split("/")[0] ?? raw;
  }
  const stripped = stripWwwPrefix(hostname.replace(/:\d+$/, ""));
  if (
    !stripped ||
    stripped === "localhost" ||
    stripped.endsWith(".localhost") ||
    stripped.includes(":") ||
    /^\d+(?:\.\d+){3}$/.test(stripped)
  ) {
    return "me";
  }
  const firstLabel = stripped.split(".")[0] ?? "";
  const cleaned = firstLabel
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 32);
  if (!cleaned || cleaned === "www") return "me";
  return cleaned;
}

export function isFreeSubdomainUrl(siteUrl: string | null | undefined): boolean {
  if (!siteUrl) return false;
  try {
    const host = new URL(siteUrl).hostname.toLowerCase();
    return host.endsWith(".workers.dev");
  } catch {
    return false;
  }
}

/**
 * Resolves the effective ActivityPub handle domain for a site.
 * Uses `activitypubConfig.domain` when explicitly configured; otherwise strips
 * a leading `www.` from the site hostname so `https://www.example.com` operates
 * ActivityPub under the naked domain (`@you@example.com`).
 */
export function resolveActivityPubHandleDomain(
  site: Pick<SiteSettings, "url" | "activitypubConfig">,
  fallbackOrigin = "",
  options: { includePort?: boolean } = {}
): string {
  const configured = site.activitypubConfig.domain?.trim().toLowerCase();
  if (configured) return configured;
  const raw = (site.url || fallbackOrigin).trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const host = (options.includePort ? parsed.host : parsed.hostname).toLowerCase();
    return stripWwwPrefix(host);
  } catch {
    return "";
  }
}

/**
 * Resolves the effective ATProto PDS handle for a site.
 * Uses `pdsConfig.handle` when explicitly configured; otherwise strips a leading
 * `www.` so `https://www.example.com` operates Bluesky/PDS under `example.com`.
 */
export function resolvePdsHandle(
  site: Pick<SiteSettings, "url" | "pdsConfig">,
  fallbackOrigin = ""
): string {
  const configured = site.pdsConfig.handle?.trim().toLowerCase();
  if (configured) return configured;
  const raw = (site.url || fallbackOrigin).trim();
  if (!raw) return "";
  try {
    return stripWwwPrefix(new URL(raw).hostname);
  } catch {
    return "";
  }
}

/**
 * Resolves the effective ATProto PDS DID (`did:plc:...` or default `did:web:<naked-domain>`).
 */
export function resolvePdsDid(
  site: Pick<SiteSettings, "url" | "pdsConfig">,
  fallbackOrigin = ""
): string {
  const configured = site.pdsConfig.did?.trim();
  if (configured) return configured;
  const raw = (site.url || fallbackOrigin).trim();
  if (!raw) return "";
  try {
    const host = stripWwwPrefix(new URL(raw).hostname);
    return host ? `did:web:${host}` : "";
  } catch {
    return "";
  }
}
