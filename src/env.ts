export const SUMI_VERSION = "3.0.0-alpha.1";

export interface SiteFeatures {
  syndication: boolean;
  webmentions: boolean;
  activitypub: boolean;
  atprotoPds: boolean;
  githubBackups: boolean;
  feedSync: boolean;
}

export const DEFAULT_FEATURES: SiteFeatures = {
  syndication: false,
  webmentions: false,
  activitypub: false,
  atprotoPds: false,
  githubBackups: false,
  feedSync: false,
};

export interface ActivityPubConfig {
  handle: string;
  /** Optional custom handle domain (e.g. "example.com" when site is on "blog.example.com"). */
  domain: string | null;
  summary: string | null;
  /** Prior ActivityPub actor URIs (for Mastodon "Move to a different account" migration). */
  alsoKnownAs: string[];
}

export interface SyndicationConfig {
  targets: string[];
  /** Optional provider settings stored in DB (instance URLs etc.; secrets may also come from runtime secrets). */
  settings: Record<string, string>;
}

export interface PdsConfig {
  handle: string | null;
  did: string | null;
  relayUrl: string;
  publishBskyPost: boolean;
  publishStandardDocument: boolean;
}

export const DEFAULT_ACTIVITYPUB_CONFIG: ActivityPubConfig = {
  handle: "owner",
  domain: null,
  summary: null,
  alsoKnownAs: [],
};

export const DEFAULT_SYNDICATION_CONFIG: SyndicationConfig = {
  targets: [],
  settings: {},
};

export const DEFAULT_PDS_CONFIG: PdsConfig = {
  handle: null,
  did: null,
  relayUrl: "https://bsky.network",
  publishBskyPost: true,
  publishStandardDocument: true,
};

export interface ImagesBinding {
  input(stream: ReadableStream | ArrayBuffer | Uint8Array): {
    transform(options: { width?: number; height?: number; fit?: string }): {
      output(options: { format: string; quality?: number }): Promise<{
        response(): Response;
      }>;
    };
  };
}

export interface CloudflareEnv {
  SITE: DurableObjectNamespace;
  MEDIA?: R2Bucket;
  IMAGES?: ImagesBinding;
  BOOTSTRAP_TOKEN?: string;
  RECOVERY_TOKEN?: string;
  SITE_URL?: string;
  MASTODON_INSTANCE_URL?: string;
  MASTODON_ACCESS_TOKEN?: string;
  PIXELFED_INSTANCE_URL?: string;
  PIXELFED_ACCESS_TOKEN?: string;
  BLUESKY_IDENTIFIER?: string;
  BLUESKY_APP_PASSWORD?: string;
  FLICKR_API_KEY?: string;
  FLICKR_API_SECRET?: string;
  FLICKR_ACCESS_TOKEN?: string;
  FLICKR_ACCESS_SECRET?: string;
  BUFFER_API_KEY?: string;
  [key: string]: unknown;
}
