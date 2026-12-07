import type { Database } from "../ports/index.js";
import { listPosts, type PostRecord } from "../db/posts.js";
import { htmlToPlainText } from "../syndication/text.js";

function normalizePathname(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/\/+$/, "");
  return cleaned ? `${cleaned}/` : "/";
}

export function normalizeTextForMatch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "")
    .replace(/(?:\s+#[\p{L}\p{N}_-]+)+\s*$/gu, "")
    .replace(/[…]+$/g, "")
    .replace(/\.{3}$/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractBlueskyRkey(idOrUrl: string): string | null {
  const atMatch = /^at:\/\/[^/]+\/app\.bsky\.feed\.post\/([^/?#]+)/i.exec(idOrUrl.trim());
  if (atMatch?.[1]) return atMatch[1];
  const webMatch = /bsky\.app\/profile\/[^/]+\/post\/([^/?#]+)/i.exec(idOrUrl.trim());
  if (webMatch?.[1]) return webMatch[1];
  return null;
}

function extractMastodonHostAndId(idOrUrl: string): string | null {
  const trimmed = idOrUrl.trim();
  try {
    const u = new URL(trimmed);
    const m = /\/(?:@[^/]+|users\/[^/]+\/statuses|statuses)\/([0-9]+)\/?$/i.exec(u.pathname);
    if (m?.[1]) return `${u.hostname.toLowerCase()}:${m[1]}`;
  } catch {
    // not a URL
  }
  return null;
}

/**
 * Extracts any canonical paths on `siteUrl` referenced inside a plain text or HTML post
 * (for example a Bluesky or Mastodon post that links back to `https://example.com/2026/11/slug/`).
 */
export function extractSitePathsFromText(text: string, siteUrl: string, extraUrls: string[] = []): string[] {
  let siteHost = "";
  try {
    siteHost = new URL(siteUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  const urls = [...extraUrls];
  const matches = text.match(/https?:\/\/[^\s"'<>()]+/g);
  if (matches) urls.push(...matches);

  const paths = new Set<string>();
  for (const raw of urls) {
    const cleaned = raw.replace(/[.,;:!?)]+$/, "");
    try {
      const parsed = new URL(cleaned);
      if (parsed.hostname.toLowerCase() !== siteHost) continue;
      const p = normalizePathname(parsed.pathname);
      if (p !== "/") paths.add(p);
    } catch {
      // ignore invalid URLs
    }
  }
  return Array.from(paths);
}

export interface MigrationMatchResult {
  post: PostRecord;
  reason: "syndication_id" | "syndication_url" | "canonical_link" | "text_and_time" | "media_hash";
}

interface IndexedEntry {
  post: PostRecord;
  normBody: string;
  normTitle: string;
  timestampMs: number;
}

/**
 * In-memory index of existing Sumi posts and replies used during Bluesky & Mastodon
 * migrations to link existing content and prevent duplicate imports.
 */
export class MigrationDedupeIndex {
  private readonly byUrlPath = new Map<string, PostRecord>();
  private readonly bySyndicationId = new Map<string, PostRecord>();
  private readonly bySyndicationUrl = new Map<string, PostRecord>();
  private readonly byBlueskyRkey = new Map<string, PostRecord>();
  private readonly byMastodonHostId = new Map<string, PostRecord>();
  private readonly byNormalizedText = new Map<string, PostRecord[]>();
  private readonly byMediaHash = new Map<string, PostRecord[]>();
  private readonly allEntries: IndexedEntry[] = [];

  private constructor(
    private readonly siteUrl: string,
    entries: PostRecord[],
    private readonly mediaKeyToSha: Map<string, string>
  ) {
    for (const post of entries) {
      this.indexPost(post);
    }
  }

  static async build(db: Database, siteUrl: string): Promise<MigrationDedupeIndex> {
    const [postsRes, repliesRes, mediaRows] = await Promise.all([
      listPosts(db, { kind: "post", status: "all", limit: 5000 }),
      listPosts(db, { kind: "reply", status: "all", limit: 5000 }),
      db.query<{ r2_key: string; sha256: string | null }>("SELECT r2_key, sha256 FROM media WHERE sha256 IS NOT NULL"),
    ]);
    const mediaKeyToSha = new Map<string, string>();
    for (const row of mediaRows) {
      if (row.sha256) {
        mediaKeyToSha.set(row.r2_key.replace(/^\/+/, ""), row.sha256);
      }
    }
    return new MigrationDedupeIndex(siteUrl, [...postsRes.items, ...repliesRes.items], mediaKeyToSha);
  }

  indexPost(post: PostRecord, extraMediaHashes: string[] = []): void {
    this.byUrlPath.set(normalizePathname(post.urlPath), post);
    for (const [provider, entry] of Object.entries(post.syndication)) {
      if (entry.id) {
        this.bySyndicationId.set(`${provider}:${entry.id}`, post);
        if (provider === "bluesky") {
          const rkey = extractBlueskyRkey(entry.id);
          if (rkey) this.byBlueskyRkey.set(rkey, post);
        } else if (provider === "mastodon") {
          const hostId = extractMastodonHostAndId(entry.id);
          if (hostId) this.byMastodonHostId.set(hostId, post);
        }
      }
      if (entry.url) {
        this.bySyndicationUrl.set(entry.url.replace(/\/+$/, "").toLowerCase(), post);
        if (provider === "bluesky") {
          const rkey = extractBlueskyRkey(entry.url);
          if (rkey) this.byBlueskyRkey.set(rkey, post);
        } else if (provider === "mastodon") {
          const hostId = extractMastodonHostAndId(entry.url);
          if (hostId) this.byMastodonHostId.set(hostId, post);
        }
      }
    }

    const normBody = normalizeTextForMatch(htmlToPlainText(post.html) || post.markdown);
    const normTitle = post.title ? normalizeTextForMatch(post.title) : "";
    const timestampMs = Date.parse(post.publishedAt ?? post.updatedAt);

    this.allEntries.push({ post, normBody, normTitle, timestampMs });

    if (normBody.length >= 3) {
      const bucket = this.byNormalizedText.get(normBody) ?? [];
      bucket.push(post);
      this.byNormalizedText.set(normBody, bucket);
    }
    if (normTitle.length >= 8) {
      const bucket = this.byNormalizedText.get(normTitle) ?? [];
      bucket.push(post);
      this.byNormalizedText.set(normTitle, bucket);
    }

    // Index attached media SHA-256 hashes (catches photo-only & cross-posted media posts)
    const hashes = new Set<string>(extraMediaHashes);
    for (const p of post.photos) {
      const key = p.url.replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "");
      const sha = this.mediaKeyToSha.get(key);
      if (sha) hashes.add(sha);
    }
    for (const v of post.videos) {
      const key = v.url.replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "");
      const sha = this.mediaKeyToSha.get(key);
      if (sha) hashes.add(sha);
    }
    for (const sha of hashes) {
      const bucket = this.byMediaHash.get(sha) ?? [];
      bucket.push(post);
      this.byMediaHash.set(sha, bucket);
    }
  }

  findMatch(candidate: {
    provider: "bluesky" | "mastodon";
    externalId?: string | null;
    externalUrl?: string | null;
    plainText: string;
    extraLinks?: string[];
    mediaHashes?: string[];
    publishedAtIso?: string | null;
    kind: "post" | "reply";
  }): MigrationMatchResult | null {
    // 1. Exact syndication ID match (e.g. AT URI or Mastodon status ID)
    if (candidate.externalId) {
      const byId = this.bySyndicationId.get(`${candidate.provider}:${candidate.externalId}`);
      if (byId) return { post: byId, reason: "syndication_id" };
    }

    // 2. Exact syndication URL match (+ canonical Bluesky rkey / Mastodon host:id match)
    if (candidate.externalUrl) {
      const normUrl = candidate.externalUrl.replace(/\/+$/, "").toLowerCase();
      const byUrl = this.bySyndicationUrl.get(normUrl);
      if (byUrl) return { post: byUrl, reason: "syndication_url" };
    }
    if (candidate.provider === "bluesky") {
      const rkey =
        (candidate.externalId ? extractBlueskyRkey(candidate.externalId) : null) ??
        (candidate.externalUrl ? extractBlueskyRkey(candidate.externalUrl) : null);
      if (rkey) {
        const byRkey = this.byBlueskyRkey.get(rkey);
        if (byRkey) return { post: byRkey, reason: "syndication_id" };
      }
    } else if (candidate.provider === "mastodon") {
      const hostId =
        (candidate.externalUrl ? extractMastodonHostAndId(candidate.externalUrl) : null) ??
        (candidate.externalId ? extractMastodonHostAndId(candidate.externalId) : null);
      if (hostId) {
        const byHostId = this.byMastodonHostId.get(hostId);
        if (byHostId) return { post: byHostId, reason: "syndication_url" };
      }
    }

    // 3. Canonical link inside post text, facets, HTML hrefs or external embed cards
    if (candidate.kind === "post") {
      const sitePaths = extractSitePathsFromText(
        candidate.plainText,
        this.siteUrl,
        candidate.extraLinks ?? []
      );
      for (const path of sitePaths) {
        const match = this.byUrlPath.get(path);
        if (match) return { post: match, reason: "canonical_link" };
      }
    }

    const targetTs = candidate.publishedAtIso ? Date.parse(candidate.publishedAtIso) : NaN;
    const normText = normalizeTextForMatch(candidate.plainText);

    // 4. Exact normalized text + timestamp proximity (±30 min for >= 12 chars, ±5 min for short 3-11 char notes)
    if (normText.length >= 3) {
      const windowMs = normText.length >= 12 ? 30 * 60 * 1000 : 5 * 60 * 1000;
      const candidates = this.byNormalizedText.get(normText) ?? [];
      for (const existing of candidates) {
        if (existing.kind !== candidate.kind) continue;
        if (Number.isNaN(targetTs)) {
          if (normText.length >= 12) return { post: existing, reason: "text_and_time" };
          continue;
        }
        const existingTs = Date.parse(existing.publishedAt ?? existing.updatedAt);
        if (!Number.isNaN(existingTs) && Math.abs(targetTs - existingTs) <= windowMs) {
          return { post: existing, reason: "text_and_time" };
        }
      }
    }

    // 5. Truncated prefix match (handles 300/500-char syndicated excerpts vs full Sumi posts within ±30 min)
    if (normText.length >= 32 && !Number.isNaN(targetTs)) {
      const windowMs = 30 * 60 * 1000;
      for (const entry of this.allEntries) {
        if (entry.post.kind !== candidate.kind) continue;
        if (Number.isNaN(entry.timestampMs) || Math.abs(targetTs - entry.timestampMs) > windowMs) continue;
        if (
          (entry.normBody.length >= 32 && (entry.normBody.startsWith(normText) || normText.startsWith(entry.normBody))) ||
          (entry.normTitle.length >= 12 && normText.startsWith(entry.normTitle))
        ) {
          return { post: entry.post, reason: "text_and_time" };
        }
      }
    }

    // 6. Media SHA-256 hash match (handles captionless photo posts or cross-posted photos within ±2 hours)
    if (candidate.mediaHashes && candidate.mediaHashes.length > 0 && !Number.isNaN(targetTs)) {
      const windowMs = 2 * 60 * 60 * 1000;
      for (const sha of candidate.mediaHashes) {
        const matches = this.byMediaHash.get(sha) ?? [];
        for (const existing of matches) {
          if (existing.kind !== candidate.kind) continue;
          const existingTs = Date.parse(existing.publishedAt ?? existing.updatedAt);
          if (!Number.isNaN(existingTs) && Math.abs(targetTs - existingTs) <= windowMs) {
            return { post: existing, reason: "media_hash" };
          }
        }
      }
    }

    return null;
  }
}
