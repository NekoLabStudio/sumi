import type { SumiRuntime } from "../ports/index.js";
import { decodeHTML } from "entities";
import { safeHttpUrl } from "../content/safe-html.js";
import { isSafePublicUrl, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import { fetchSignedActivityPubDocument } from "../activitypub/federation.js";

const AP_ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"';
const ACTOR_TYPES = new Set(["Person", "Service", "Organization", "Group", "Application"]);

export interface DiscoveredActivityPubTarget {
  kind: "activitypub";
  targetId: string; // canonical actorUri
  inboxUri: string;
  handle: string | null;
  displayName: string | null;
  profileUrl: string | null;
  siteUrl: string | null;
  feedUrl: string | null;
}

export interface DiscoveredAtprotoTarget {
  kind: "atproto";
  targetId: string; // did:plc:... or did:web:...
  handle: string | null;
  displayName: string | null;
  profileUrl: string;
  siteUrl: string | null;
  feedUrl: string;
}

export interface DiscoveredRssTarget {
  kind: "rss";
  targetId: string; // canonical feedUrl or siteUrl
  handle: null;
  displayName: string | null;
  profileUrl: string | null;
  siteUrl: string | null;
  feedUrl: string | null;
}

export type DiscoveredFollowTarget =
  | DiscoveredActivityPubTarget
  | DiscoveredAtprotoTarget
  | DiscoveredRssTarget;

interface RawActorJson {
  id?: string;
  type?: string | string[];
  inbox?: string;
  preferredUsername?: string;
  name?: string;
  url?: string | { href?: string } | Array<string | { href?: string }>;
}

function isActorType(type: unknown): boolean {
  if (typeof type === "string") return ACTOR_TYPES.has(type);
  if (Array.isArray(type)) return type.some((t) => typeof t === "string" && ACTOR_TYPES.has(t));
  return false;
}

function extractActorProfileUrl(raw: RawActorJson): string | null {
  if (typeof raw.url === "string" && /^https?:\/\//i.test(raw.url)) return raw.url;
  if (Array.isArray(raw.url)) {
    for (const item of raw.url) {
      if (typeof item === "string" && /^https?:\/\//i.test(item)) return item;
      if (item && typeof item === "object" && typeof item.href === "string" && /^https?:\/\//i.test(item.href)) {
        return item.href;
      }
    }
  } else if (raw.url && typeof raw.url === "object" && typeof raw.url.href === "string") {
    const safe = safeHttpUrl(raw.url.href);
    if (safe) return safe;
  }
  return safeHttpUrl(raw.id);
}

function deriveActivityPubFeedUrl(actorUri: string, handle: string | null, explicitFeedUrl: string | null): string | null {
  if (explicitFeedUrl) return explicitFeedUrl;
  if (handle && handle.includes("@")) {
    const [user, host] = handle.replace(/^@/, "").split("@");
    if (user && host) {
      return `https://${host}/@${user}.rss`;
    }
  }
  try {
    const u = new URL(actorUri);
    const userMatch = /^\/(?:users|@)\/?([^/]+)\/?$/.exec(u.pathname);
    if (userMatch) {
      return `${u.origin}/@${userMatch[1]}.rss`;
    }
  } catch {
    // ignore
  }
  return null;
}

function actorJsonToTarget(
  raw: RawActorJson,
  extra: { handle?: string | null; siteUrl?: string | null; feedUrl?: string | null } = {}
): DiscoveredActivityPubTarget | null {
  if (!raw || typeof raw !== "object" || !isActorType(raw.type)) return null;
  if (typeof raw.id !== "string" || !/^https?:\/\//i.test(raw.id)) return null;
  if (typeof raw.inbox !== "string" || !/^https?:\/\//i.test(raw.inbox)) return null;

  let handle = extra.handle?.replace(/^@/, "") || null;
  if (!handle && typeof raw.preferredUsername === "string" && raw.preferredUsername.trim()) {
    try {
      handle = `${raw.preferredUsername.trim()}@${new URL(raw.id).host}`;
    } catch {
      handle = raw.preferredUsername.trim();
    }
  }

  const profileUrl = extractActorProfileUrl(raw);
  return {
    kind: "activitypub",
    targetId: raw.id,
    inboxUri: raw.inbox,
    handle,
    displayName: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : null,
    profileUrl,
    siteUrl: extra.siteUrl ?? null,
    feedUrl: deriveActivityPubFeedUrl(raw.id, handle, extra.feedUrl ?? null),
  };
}

async function fetchJsonWithAccept(
  runtime: SumiRuntime,
  url: string,
  accept: string
): Promise<{ ok: boolean; status: number; contentType: string; finalUrl: string; data: unknown; text: string }> {
  try {
    const res = await safePublicFetch(runtime, url, { headers: { accept } }, { timeoutMs: 10_000, maxRedirects: 4 });
    const contentType = res.headers.get("content-type") ?? "";
    const text = await readResponseTextWithLimit(res, 2 * 1024 * 1024);
    let data: unknown = null;
    if (res.ok && (contentType.includes("json") || text.trimStart().startsWith("{"))) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return { ok: res.ok, status: res.status, contentType, finalUrl: res.url || url, data, text };
  } catch {
    return { ok: false, status: 0, contentType: "", finalUrl: url, data: null, text: "" };
  }
}

export async function fetchActivityPubActor(
  runtime: SumiRuntime,
  actorUri: string,
  extra: { handle?: string | null; siteUrl?: string | null; feedUrl?: string | null } = {}
): Promise<DiscoveredActivityPubTarget | null> {
  try {
    const signed = await fetchSignedActivityPubDocument(runtime, actorUri);
    if (signed) {
      return actorJsonToTarget(signed as RawActorJson, extra);
    }
  } catch {
    // Fall back to unsigned fetch when signing is unavailable or the site has no AP keys yet
  }
  const res = await fetchJsonWithAccept(runtime, actorUri, AP_ACCEPT);
  if (!res.ok || !res.data || typeof res.data !== "object") return null;
  return actorJsonToTarget(res.data as RawActorJson, extra);
}

export async function resolveWebFingerActorUri(
  runtime: SumiRuntime,
  domain: string,
  resource: string
): Promise<{ actorUri: string; subject: string | null } | null> {
  const wfUrl = `https://${domain}/.well-known/webfinger?resource=${encodeURIComponent(resource)}`;
  const res = await fetchJsonWithAccept(runtime, wfUrl, "application/jrd+json, application/json");
  if (!res.ok || !res.data || typeof res.data !== "object") return null;
  const jrd = res.data as {
    subject?: string;
    links?: Array<{ rel?: string; type?: string; href?: string }>;
  };
  const selfLink = (jrd.links ?? []).find(
    (l) =>
      l.rel === "self" &&
      typeof l.href === "string" &&
      /^https?:\/\//i.test(l.href) &&
      (l.type?.includes("activity+json") || l.type?.includes("ld+json"))
  );
  if (!selfLink?.href) return null;
  return { actorUri: selfLink.href, subject: typeof jrd.subject === "string" ? jrd.subject : null };
}

export async function resolveActivityPubByHandle(
  runtime: SumiRuntime,
  rawHandle: string,
  extra: { siteUrl?: string | null; feedUrl?: string | null } = {}
): Promise<DiscoveredActivityPubTarget | null> {
  const cleaned = rawHandle.trim().replace(/^@/, "");
  const parts = cleaned.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [user, domain] = parts as [string, string];
  const wf = await resolveWebFingerActorUri(runtime, domain, `acct:${user}@${domain}`);
  if (!wf) return null;
  const handle = wf.subject?.startsWith("acct:") ? wf.subject.slice(5) : cleaned;
  return fetchActivityPubActor(runtime, wf.actorUri, { ...extra, handle });
}

interface ParsedHead {
  icon: string | null;
  title: string | null;
  activityLinks: string[];
  fediverseCreator: string | null;
  standardPublicationDid: string | null;
  feedLinks: string[];
}

function getAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  const raw = m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
  return raw === null ? null : decodeHTML(raw);
}

/** Reads an element's text: entities decoded and CDATA sections taken literally. */
function xmlText(raw: string): string {
  return raw
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map((part) => (part.startsWith("<![CDATA[") ? part.slice(9, -3) : decodeHTML(part)))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseHtmlHead(html: string, baseUrl: string): ParsedHead {
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  const head = headMatch ? headMatch[1]! : html.slice(0, 16_384);

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  const title = titleMatch ? xmlText(titleMatch[1]!) || null : null;

  let icon: string | null = null;
  const activityLinks: string[] = [];
  const feedLinks: string[] = [];
  let fediverseCreator: string | null = null;
  let standardPublicationDid: string | null = null;

  const linkRegex = /<link\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(head)) !== null) {
    const tag = match[0];
    const rel = (getAttr(tag, "rel") ?? "").toLowerCase();
    const type = (getAttr(tag, "type") ?? "").toLowerCase();
    const href = getAttr(tag, "href");
    if (!href) continue;

    if (rel === "site.standard.publication" && href.startsWith("at://")) {
      const did = href.slice(5).split("/")[0];
      if (did && did.startsWith("did:")) {
        standardPublicationDid = did;
      }
      continue;
    }

    let resolved: string;
    try {
      resolved = new URL(href, baseUrl).href;
    } catch {
      continue;
    }

    const relTokens = rel.split(/\s+/);
    if (!icon && (relTokens.includes("icon") || relTokens.includes("apple-touch-icon"))) {
      icon = isSafePublicUrl(resolved, { requireHttps: true })?.href ?? null;
    }
    if (relTokens.includes("alternate")) {
      if (type.includes("activity+json") || (type.includes("ld+json") && type.includes("activitystreams"))) {
        activityLinks.push(resolved);
      } else if (
        type.includes("rss+xml") ||
        type.includes("atom+xml") ||
        type.includes("feed+json") ||
        type === "application/json"
      ) {
        feedLinks.push(resolved);
      }
    }
  }

  const metaRegex = /<meta\b[^>]*>/gi;
  while ((match = metaRegex.exec(head)) !== null) {
    const tag = match[0];
    const name = (getAttr(tag, "name") ?? getAttr(tag, "property") ?? "").toLowerCase();
    const content = getAttr(tag, "content")?.trim();
    if (name === "fediverse:creator" && content) {
      fediverseCreator = content;
    }
  }

  return { title, icon, activityLinks, fediverseCreator, standardPublicationDid, feedLinks };
}

function extractAttributedToUri(obj: unknown): string | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as { attributedTo?: unknown };
  const raw = rec.attributedTo;
  if (typeof raw === "string" && /^https?:\/\//i.test(raw)) return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const id = (raw as { id?: unknown }).id;
    if (typeof id === "string" && /^https?:\/\//i.test(id)) return id;
  }
  if (Array.isArray(raw) && raw.length === 1) {
    const first = raw[0];
    if (typeof first === "string" && /^https?:\/\//i.test(first)) return first;
    if (first && typeof first === "object" && typeof (first as { id?: unknown }).id === "string") {
      return (first as { id: string }).id;
    }
  }
  return null;
}

interface ParsedFeedInfo {
  title: string | null;
  homeUrl: string | null;
  postUrls: string[];
}

function parseFeedDocument(text: string, contentType: string, feedUrl: string): ParsedFeedInfo | null {
  const trimmed = text.trimStart();
  // JSON Feed
  if (contentType.includes("json") || trimmed.startsWith("{")) {
    try {
      const doc = JSON.parse(text) as {
        version?: string;
        title?: string;
        home_page_url?: string;
        items?: Array<{ url?: string; id?: string }>;
      };
      if (!Array.isArray(doc?.items)) return null;
      const title = typeof doc.title === "string" && doc.title.trim() ? doc.title.trim() : null;
      const homeUrl = typeof doc.home_page_url === "string" ? safeHttpUrl(doc.home_page_url, feedUrl) : null;
      const postUrls = doc.items
        .map((it) => safeHttpUrl(typeof it.url === "string" ? it.url : typeof it.id === "string" ? it.id : null, feedUrl))
        .filter((u): u is string => Boolean(u))
        .slice(0, 3);
      return { title, homeUrl, postUrls };
    } catch {
      return null;
    }
  }

  // RSS 2.0 / Atom
  if (!trimmed.startsWith("<")) return null;
  const isRss = /<rss\b|<channel\b/i.test(trimmed.slice(0, 512));
  const isAtom = /<feed\b/i.test(trimmed.slice(0, 512));
  if (!isRss && !isAtom) return null;

  let title: string | null = null;
  let homeUrl: string | null = null;
  const postUrls: string[] = [];

  if (isRss) {
    // Channel title & link (before first <item>)
    const beforeItem = trimmed.split(/<item\b/i)[0] ?? "";
    const chTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(beforeItem);
    if (chTitle) {
      title = xmlText(chTitle[1]!) || null;
    }
    const chLink = /<link>([\s\S]*?)<\/link>/i.exec(beforeItem);
    if (chLink) {
      homeUrl = safeHttpUrl(xmlText(chLink[1]!), feedUrl);
    }
    const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRegex.exec(trimmed)) !== null && postUrls.length < 3) {
      const linkMatch = /<link>([\s\S]*?)<\/link>/i.exec(m[1]!);
      if (linkMatch) {
        const u = safeHttpUrl(xmlText(linkMatch[1]!), feedUrl);
        if (u) postUrls.push(u);
      }
    }
  } else {
    // Atom
    const beforeEntry = trimmed.split(/<entry\b/i)[0] ?? "";
    const fTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(beforeEntry);
    if (fTitle) {
      title = xmlText(fTitle[1]!) || null;
    }
    const feedLinkRegex = /<link\b[^>]*>/gi;
    let lm: RegExpExecArray | null;
    while ((lm = feedLinkRegex.exec(beforeEntry)) !== null) {
      const rel = (getAttr(lm[0], "rel") ?? "alternate").toLowerCase();
      const href = getAttr(lm[0], "href");
      if (href && rel === "alternate") {
        const safe = safeHttpUrl(href, feedUrl);
        if (safe) {
          homeUrl = safe;
          break;
        }
      }
    }
    const entryRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
    let m: RegExpExecArray | null;
    while ((m = entryRegex.exec(trimmed)) !== null && postUrls.length < 3) {
      const elRegex = /<link\b[^>]*>/gi;
      let elm: RegExpExecArray | null;
      while ((elm = elRegex.exec(m[1]!)) !== null) {
        const rel = (getAttr(elm[0], "rel") ?? "alternate").toLowerCase();
        const href = getAttr(elm[0], "href");
        if (href && rel === "alternate") {
          try {
            postUrls.push(new URL(href, feedUrl).href);
            break;
          } catch {
            // ignore
          }
        }
      }
    }
  }

  return { title, homeUrl, postUrls };
}

export async function resolveAtprotoTarget(
  runtime: SumiRuntime,
  input: {
    did?: string | null;
    handle?: string | null;
    siteUrl?: string | null;
    feedUrl?: string | null;
  }
): Promise<DiscoveredAtprotoTarget | null> {
  let did = input.did?.trim() || null;
  let handle = input.handle?.trim().replace(/^@/, "").toLowerCase() || null;

  if (!did && handle) {
    // 1. Try HTTPS /.well-known/atproto-did on the handle domain
    try {
      const res = await safePublicFetch(runtime, `https://${handle}/.well-known/atproto-did`);
      if (res.ok) {
        const body = (await readResponseTextWithLimit(res, 4 * 1024)).trim();
        if (body.startsWith("did:")) did = body;
      }
    } catch {
      // fall through
    }
    // 2. Fallback to Bluesky public handle resolver
    if (!did) {
      try {
        const res = await safePublicFetch(runtime,
          `https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`
        );
        if (res.ok) {
          const data = JSON.parse(await readResponseTextWithLimit(res, 64 * 1024)) as { did?: string };
          if (data.did?.startsWith("did:")) did = data.did;
        }
      } catch {
        // ignore
      }
    }
  }

  if (!did || !did.startsWith("did:")) return null;

  // Best-effort profile metadata lookup (displayName & canonical handle)
  let displayName: string | null = null;
  try {
    const res = await safePublicFetch(runtime,
      `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`
    );
    if (res.ok) {
      const profile = JSON.parse(await readResponseTextWithLimit(res, 256 * 1024)) as { handle?: string; displayName?: string };
      if (!handle && profile.handle) handle = profile.handle.toLowerCase();
      if (profile.displayName?.trim()) displayName = profile.displayName.trim();
    }
  } catch {
    // optional
  }

  const ref = handle || did;
  const safeRef = ref.replace(/[^a-zA-Z0-9._:-]/g, (ch) => encodeURIComponent(ch));
  return {
    kind: "atproto",
    targetId: did,
    handle,
    displayName,
    profileUrl: `https://bsky.app/profile/${safeRef}`,
    siteUrl: input.siteUrl ?? null,
    feedUrl: input.feedUrl ?? `https://bsky.app/profile/${safeRef}/rss`,
  };
}

export interface DiscoverFollowInput {
  kind?: "activitypub" | "atproto" | "rss";
  url?: string;
  feedUrl?: string;
  postUrls?: string[];
  handle?: string;
  actorUri?: string;
  did?: string;
  displayName?: string;
  wantActivityPub: boolean;
  wantAtproto: boolean;
}

/**
 * Discovers ActivityPub and/or ATProto identities from an explicit handle/DID/actorUri
 * or from a website / RSS feed URL.
 *
 * For website URLs, checks:
 * - ATProto: `/.well-known/atproto-did` (including apex host if www.) and `<link rel="site.standard.publication">`
 * - ActivityPub:
 *   1. Content negotiation (`Accept: application/activity+json`) on the site/profile URL
 *   2. `<link rel="alternate" type="application/activity+json">` in `<head>`
 *   3. `<meta name="fediverse:creator">` in `<head>`
 *   4. WebFinger with the URL resource
 *   5. Recent post URLs from the site's feed requested with `Accept: application/activity+json`,
 *      confirming matching `attributedTo` across up to 2 posts (catches Micro.blog, Ghost, WordPress, Sumi
 *      while avoiding multi-author publications)
 */
export async function discoverFollowTargets(
  runtime: SumiRuntime,
  input: DiscoverFollowInput
): Promise<DiscoveredFollowTarget[]> {
  const results: DiscoveredFollowTarget[] = [];

  // 0. Explicit RSS-only target (skip protocol discovery)
  if (input.kind === "rss") {
    const feedOrSite = (input.feedUrl || input.url || "").trim();
    if (!feedOrSite || !/^https?:\/\//i.test(feedOrSite)) return [];
    const siteUrl = input.url?.trim() || null;
    const feedUrl = input.feedUrl?.trim() || feedOrSite;
    return [
      {
        kind: "rss",
        targetId: feedUrl,
        handle: null,
        displayName: input.displayName?.trim() || null,
        profileUrl: siteUrl ?? feedUrl,
        siteUrl,
        feedUrl,
      },
    ];
  }

  // 1. Explicit ATProto target
  if (input.kind === "atproto" || input.did) {
    if (!input.wantAtproto) return [];
    const target = await resolveAtprotoTarget(runtime, {
      did: input.did,
      handle: input.handle,
      siteUrl: input.url ?? null,
      feedUrl: input.feedUrl ?? null,
    });
    return target ? [target] : [];
  }

  // 2. Explicit ActivityPub target
  if (input.kind === "activitypub" || input.actorUri || (input.handle && input.handle.replace(/^@/, "").includes("@"))) {
    if (!input.wantActivityPub) return [];
    let target: DiscoveredActivityPubTarget | null = null;
    if (input.actorUri) {
      target = await fetchActivityPubActor(runtime, input.actorUri, {
        handle: input.handle,
        siteUrl: input.url ?? null,
        feedUrl: input.feedUrl ?? null,
      });
    } else if (input.handle) {
      target = await resolveActivityPubByHandle(runtime, input.handle, {
        siteUrl: input.url ?? null,
        feedUrl: input.feedUrl ?? null,
      });
    }
    return target ? [target] : [];
  }

  // 3. Bare Bluesky handle (no @, no scheme)
  if (!input.url && !input.feedUrl && input.handle) {
    if (!input.wantAtproto) return [];
    const target = await resolveAtprotoTarget(runtime, { handle: input.handle });
    return target ? [target] : [];
  }

  const rawUrl = (input.url || input.feedUrl || "").trim();
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return [];

  // 4. Direct Bluesky profile URL (https://bsky.app/profile/<handleOrDid>)
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase() === "bsky.app" && parsed.pathname.startsWith("/profile/")) {
      if (!input.wantAtproto) return [];
      const seg = decodeURIComponent(parsed.pathname.slice("/profile/".length).split("/")[0] ?? "");
      if (!seg) return [];
      const target = await resolveAtprotoTarget(runtime, {
        did: seg.startsWith("did:") ? seg : null,
        handle: seg.startsWith("did:") ? null : seg,
        feedUrl: input.feedUrl ?? null,
      });
      return target ? [target] : [];
    }
  } catch {
    return [];
  }

  // 5. Website or Feed URL discovery
  let pageUrl = input.url?.trim() || rawUrl;
  let discoveredFeedUrl: string | null = input.feedUrl?.trim() || null;
  let discoveredTitle: string | null = input.displayName?.trim() || null;
  let candidatePostUrls: string[] = [...(input.postUrls ?? [])];

  // If the primary URL looks like a feed (or feedUrl was supplied without postUrls), parse it first
  const initialFeedToFetch =
    input.feedUrl?.trim() ||
    (/\.(xml|rss|atom|json)(\?|$)/i.test(rawUrl) || /\/(feed|rss|atom)\/?(\?|$)/i.test(rawUrl) ? rawUrl : null);

  if (initialFeedToFetch) {
    const feedRes = await fetchJsonWithAccept(
      runtime,
      initialFeedToFetch,
      "application/rss+xml, application/atom+xml, application/feed+json, application/json, text/xml"
    );
    if (feedRes.ok) {
      const parsedFeed = parseFeedDocument(feedRes.text, feedRes.contentType, feedRes.finalUrl);
      if (parsedFeed) {
        discoveredFeedUrl = feedRes.finalUrl;
        if (!discoveredTitle && parsedFeed.title) {
          discoveredTitle = parsedFeed.title;
        }
        if (!input.url && parsedFeed.homeUrl) {
          pageUrl = parsedFeed.homeUrl;
        }
        if (candidatePostUrls.length === 0) {
          candidatePostUrls = parsedFeed.postUrls;
        }
      }
    }
  }

  // Fetch page HTML once (shared across AP + ATProto checks)
  let pageHtml: string | null = null;
  let finalPageUrl = pageUrl;
  let parsedHead: ParsedHead | null = null;
  const ensurePageHead = async (): Promise<ParsedHead | null> => {
    if (parsedHead) return parsedHead;
    try {
      const res = await safePublicFetch(runtime, pageUrl, { headers: { accept: "text/html, application/xhtml+xml" } });
      if (!res.ok) return null;
      finalPageUrl = res.url || pageUrl;
      pageHtml = await readResponseTextWithLimit(res, 2 * 1024 * 1024);
      parsedHead = parseHtmlHead(pageHtml, finalPageUrl);
      if (!discoveredFeedUrl && parsedHead.feedLinks.length > 0) {
        discoveredFeedUrl = parsedHead.feedLinks[0]!;
      }
      return parsedHead;
    } catch {
      return null;
    }
  };

  const siteUrlForRecord = (): string => {
    try {
      const u = new URL(finalPageUrl);
      return u.pathname === "/" ? u.origin : finalPageUrl;
    } catch {
      return finalPageUrl;
    }
  };

  // --- A. ActivityPub discovery ---
  if (input.wantActivityPub) {
    let apTarget: DiscoveredActivityPubTarget | null = null;

    // A1. Direct content negotiation on the URL
    const directRes = await fetchJsonWithAccept(runtime, pageUrl, AP_ACCEPT);
    if (directRes.ok && directRes.data && typeof directRes.data === "object") {
      apTarget = actorJsonToTarget(directRes.data as RawActorJson, {
        siteUrl: siteUrlForRecord(),
        feedUrl: discoveredFeedUrl,
      });
    }

    // A2 & A3. HTML <head> alternate link or fediverse:creator
    if (!apTarget) {
      const head = await ensurePageHead();
      if (head) {
        for (const href of head.activityLinks) {
          const candidate = await fetchActivityPubActor(runtime, href, {
            siteUrl: siteUrlForRecord(),
            feedUrl: discoveredFeedUrl,
          });
          if (candidate) {
            apTarget = candidate;
            break;
          }
        }
        if (!apTarget && head.fediverseCreator) {
          apTarget = await resolveActivityPubByHandle(runtime, head.fediverseCreator, {
            siteUrl: siteUrlForRecord(),
            feedUrl: discoveredFeedUrl,
          });
        }
      }
    }

    // A4. WebFinger with URL resource
    if (!apTarget) {
      try {
        const u = new URL(finalPageUrl);
        const wf = await resolveWebFingerActorUri(runtime, u.host, finalPageUrl);
        if (wf) {
          const handle = wf.subject?.startsWith("acct:") ? wf.subject.slice(5) : null;
          apTarget = await fetchActivityPubActor(runtime, wf.actorUri, {
            handle,
            siteUrl: siteUrlForRecord(),
            feedUrl: discoveredFeedUrl,
          });
        }
      } catch {
        // ignore
      }
    }

    // A5. Post-level `attributedTo` discovery (Micro.blog / WordPress / Ghost / Sumi)
    if (!apTarget) {
      if (candidatePostUrls.length === 0) {
        const head = await ensurePageHead();
        const feedToRead = discoveredFeedUrl ?? head?.feedLinks[0] ?? null;
        if (feedToRead) {
          const feedRes = await fetchJsonWithAccept(
            runtime,
            feedToRead,
            "application/rss+xml, application/atom+xml, application/feed+json, application/json, text/xml"
          );
          if (feedRes.ok) {
            const parsedFeed = parseFeedDocument(feedRes.text, feedRes.contentType, feedRes.finalUrl);
            if (parsedFeed) {
              discoveredFeedUrl = feedRes.finalUrl;
              candidatePostUrls = parsedFeed.postUrls;
            }
          }
        }
      }

      if (candidatePostUrls.length > 0) {
        const sample = candidatePostUrls.slice(0, 2);
        const actors: string[] = [];
        for (const postUrl of sample) {
          const postRes = await fetchJsonWithAccept(runtime, postUrl, AP_ACCEPT);
          if (postRes.ok && postRes.data) {
            const actorUri = extractAttributedToUri(postRes.data);
            if (actorUri) actors.push(actorUri);
          }
        }
        // Only follow if all resolved sample posts agree on the exact same actor
        if (actors.length > 0 && new Set(actors).size === 1) {
          apTarget = await fetchActivityPubActor(runtime, actors[0]!, {
            siteUrl: siteUrlForRecord(),
            feedUrl: discoveredFeedUrl,
          });
        }
      }
    }

    if (apTarget) {
      results.push(apTarget);
    }
  }

  // --- B. ATProto / Bluesky discovery ---
  if (input.wantAtproto) {
    let discoveredDid: string | null = null;
    let discoveredHandle: string | null = null;

    // B1. /.well-known/atproto-did on site host (and apex domain if www.)
    const hostsToCheck: string[] = [];
    for (const candidate of [pageUrl, finalPageUrl]) {
      try {
        const h = new URL(candidate).hostname.toLowerCase();
        if (!hostsToCheck.includes(h)) hostsToCheck.push(h);
        if (h.startsWith("www.")) {
          const apex = h.slice(4);
          if (!hostsToCheck.includes(apex)) hostsToCheck.push(apex);
        }
      } catch {
        // ignore
      }
    }

    for (const host of hostsToCheck) {
      try {
        const res = await safePublicFetch(runtime, `https://${host}/.well-known/atproto-did`);
        if (res.ok) {
          const body = (await readResponseTextWithLimit(res, 4 * 1024)).trim();
          if (body.startsWith("did:")) {
            discoveredDid = body;
            discoveredHandle = host;
            break;
          }
        }
      } catch {
        // try next host
      }
    }

    // B2. <link rel="site.standard.publication" href="at://<did>/...">
    if (!discoveredDid) {
      const head = await ensurePageHead();
      if (head?.standardPublicationDid) {
        discoveredDid = head.standardPublicationDid;
        discoveredHandle = hostsToCheck[hostsToCheck.length - 1] ?? null;
      }
    }

    if (discoveredDid) {
      const atTarget = await resolveAtprotoTarget(runtime, {
        did: discoveredDid,
        handle: discoveredHandle,
        siteUrl: siteUrlForRecord(),
        feedUrl: discoveredFeedUrl,
      });
      if (atTarget) {
        results.push(atTarget);
      }
    }
  }

  // --- C. Fallback: keep normal RSS / indie blog subscriptions stored for syncing & future blogroll ---
  if (results.length === 0) {
    const head = await ensurePageHead();
    const feedUrl = discoveredFeedUrl ?? head?.feedLinks[0] ?? null;
    const siteUrl = siteUrlForRecord();
    const targetId = feedUrl ?? siteUrl;
    if (targetId) {
      results.push({
        kind: "rss",
        targetId,
        handle: null,
        displayName: discoveredTitle ?? head?.title ?? null,
        profileUrl: siteUrl,
        siteUrl,
        feedUrl,
      });
    }
  }

  return results;
}
