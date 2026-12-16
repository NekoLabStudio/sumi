import { safePublicFetch } from "../core/safe-fetch.js";
import type { SumiRuntime } from "../ports/index.js";
import type { ReplyTargetMeta } from "../db/posts.js";

export interface BskyStrongRef {
  uri: string;
  cid: string;
}

export interface BskyReplyRef {
  root: BskyStrongRef;
  parent: BskyStrongRef;
}

export function isBskyTargetUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (trimmed.startsWith("at://") && trimmed.includes("/app.bsky.feed.post/")) return true;
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    return (
      (host === "bsky.app" || host.endsWith(".bsky.app")) &&
      /^\/profile\/[^/]+\/post\/[^/]+/.test(u.pathname)
    );
  } catch {
    return false;
  }
}

export function parseBskyPostUrl(
  raw: string
): { repo: string; collection: string; rkey: string } | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("at://")) {
    const parts = trimmed.slice(5).split("/");
    if (parts.length >= 3 && parts[0] && parts[1] && parts[2]) {
      return { repo: parts[0], collection: parts[1], rkey: parts[2] };
    }
    return null;
  }
  try {
    const u = new URL(trimmed);
    const match = /^\/profile\/([^/]+)\/post\/([^/?#]+)/.exec(u.pathname);
    if (!match) return null;
    return { repo: decodeURIComponent(match[1]!), collection: "app.bsky.feed.post", rkey: match[2]! };
  } catch {
    return null;
  }
}

/** XRPC answers a missing handle or record with 400 (with an error name) rather than 404. */
function isNotFound(status: number): boolean {
  return status === 400 || status === 404;
}

/**
 * Resolves a Bluesky post URL or AT URI into `{ root, parent }` strong refs for threaded replies.
 * Uses explicit `replyTarget` fields when present; otherwise resolves via XRPC. Returns null when
 * the target isn't a Bluesky post that exists, and throws when the lookup itself fails so the
 * reply is retried rather than posted without its thread.
 */
export async function resolveBskyReplyRefs(
  runtime: SumiRuntime,
  inReplyTo: string,
  replyTarget: ReplyTargetMeta | null,
  options: { serviceUrl?: string; accessJwt?: string } = {}
): Promise<BskyReplyRef | null> {
  if (replyTarget?.uri && replyTarget?.cid) {
    const parent: BskyStrongRef = { uri: replyTarget.uri, cid: replyTarget.cid };
    const root: BskyStrongRef =
      replyTarget.rootUri && replyTarget.rootCid
        ? { uri: replyTarget.rootUri, cid: replyTarget.rootCid }
        : parent;
    return { root, parent };
  }

  const parsed = parseBskyPostUrl(replyTarget?.uri || inReplyTo);
  if (!parsed) return null;

  const base = (options.serviceUrl || "https://public.api.bsky.app").replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (options.accessJwt) headers.authorization = `Bearer ${options.accessJwt}`;

  let repoDid = parsed.repo;
  if (!repoDid.startsWith("did:")) {
    const handleRes = await safePublicFetch(runtime,
      `${base}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(repoDid)}`,
      { headers }
    );
    if (isNotFound(handleRes.status)) return null;
    if (!handleRes.ok) throw new Error(`Bluesky could not resolve ${repoDid} (${handleRes.status}).`);
    const handleJson = (await handleRes.json()) as { did?: string };
    if (!handleJson.did) return null;
    repoDid = handleJson.did;
  }

  const recRes = await safePublicFetch(runtime,
    `${base}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(repoDid)}&collection=${encodeURIComponent(parsed.collection)}&rkey=${encodeURIComponent(parsed.rkey)}`,
    { headers }
  );
  if (isNotFound(recRes.status)) return null;
  if (!recRes.ok) throw new Error(`Bluesky could not load the post being replied to (${recRes.status}).`);
  const recJson = (await recRes.json()) as {
    uri?: string;
    cid?: string;
    value?: { reply?: { root?: BskyStrongRef } };
  };
  if (!recJson.uri || !recJson.cid) return null;

  const parent: BskyStrongRef = { uri: recJson.uri, cid: recJson.cid };
  const root: BskyStrongRef =
    recJson.value?.reply?.root?.uri && recJson.value?.reply?.root?.cid
      ? recJson.value.reply.root
      : parent;
  return { root, parent };
}
