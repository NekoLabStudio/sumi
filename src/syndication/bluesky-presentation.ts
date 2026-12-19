import type { SumiRuntime } from "../ports/index.js";
import { readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import { extractBlueskyFacets } from "./text.js";
import { present, type Story } from "./presentation.js";

export function blueskyQuote(url?: string) {
  return url?.match(/^https:\/\/bsky\.app\/profile\/([a-zA-Z0-9.:-]+)\/post\/([a-zA-Z0-9_-]+)\/?(?:[?#].*)?$/);
}

// Ask the public AppView, never the linked page. A missing, deleted or
// restricted post must leave an ordinary source link in the text.
async function quoteReference(runtime: SumiRuntime, url: string) {
  const match = blueskyQuote(url);
  if (!match) return;
  const api = "https://public.api.bsky.app/xrpc/";
  const signal = AbortSignal.timeout(5000);
  const get = async (path: string) => {
    const res = await safePublicFetch(runtime, api + path, { signal });
    if (!res.ok) return null;
    return JSON.parse(await readResponseTextWithLimit(res, 256 * 1024));
  };
  try {
    let did = match[1]!;
    if (!did.startsWith("did:")) {
      did = (await get("com.atproto.identity.resolveHandle?handle=" + encodeURIComponent(did)))?.did;
    }
    if (typeof did !== "string" || !/^did:[a-z]+:[\w.:%-]+$/.test(did)) return;
    const uri = "at://" + did + "/app.bsky.feed.post/" + match[2];
    const record = (await get("app.bsky.feed.getPosts?uris=" + encodeURIComponent(uri)))?.posts?.[0];
    if (record?.uri === uri && typeof record.cid === "string" && record.cid && !record.viewer?.embeddingDisabled) {
      return { uri, cid: record.cid };
    }
  } catch {
    // Optional enrichment must not prevent the post from reaching followers.
  }
}

export async function blueskyPresentation(runtime: SumiRuntime, post: Story, canonical: string, media?: Record<string, unknown>) {
  let display = present(post, canonical, "bluesky", 300);
  let attachment = media;
  const ref = display.quoteUrl && await quoteReference(runtime, display.quoteUrl);
  if (ref) {
    display = present(post, canonical, "bluesky", 300, true);
    const record = { $type: "app.bsky.embed.record", record: ref };
    attachment = media ? { $type: "app.bsky.embed.recordWithMedia", record, media } : record;
  } else if (!media && !display.text.trim() && (post.photos.length || post.videos.length)) {
    // The local PDS cannot always import external media. Keep photo-only
    // posts readable even when no blob was available for this record.
    attachment = { $type: "app.bsky.embed.external", external: { uri: canonical, title: new URL(canonical).hostname, description: "" } };
  } else if (!media && display.card) {
    const { url, title } = display.card;
    attachment = { $type: "app.bsky.embed.external", external: { uri: url, title, description: "" } };
  }
  return { text: display.text, facets: extractBlueskyFacets(display.text, display.links), attachment };
}
