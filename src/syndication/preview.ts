import type { AppContext } from "../core/context.js";
import { getSiteSettings } from "../db/site.js";
import { buildUrlPath, generatePostSlug } from "../content/slug.js";
import { renderMarkdown } from "../content/markdown.js";
import { extractInlinePhotosFromMarkdown, extractInlineVideosFromMarkdown } from "../db/posts.js";
import { parseSyndicationTarget, resolveBufferService } from "./buffer-channels.js";
import { bufferPresentation } from "./buffer-presentation.js";
import { canonicalPostUrl } from "./text.js";
import { plainBody } from "./prose.js";
import { isMediaPost, present, type Story } from "./presentation.js";
import { blueskyQuote } from "./bluesky-presentation.js";

export function previewTarget(post: Story, canonical: string, target: string) {
  const preview = previewText(post, canonical, target);
  const { provider } = parseSyndicationTarget(target);
  if (preview.requires || ((provider === "bluesky" || provider === "activitypub") && !isMediaPost(post))) return preview;
  // The federated note can carry all the attachments. Other providers
  // prefer the first video over a photo gallery. Flickr sends one image.
  const all = provider === "activitypub";
  const videos = all ? post.videos.length : provider === "flickr" ? 0 : Math.min(1, post.videos.length);
  const photos = all ? post.photos.length : videos ? 0 : Math.min(provider === "flickr" ? 1 : 4, post.photos.length);
  return { ...preview, photos, videos };
}

function previewText(post: Story, canonical: string, target: string) {
  const { provider, service } = parseSyndicationTarget(target);
  const hasMedia = post.photos.length || post.videos.length;
  if (provider === "flickr") {
    return { target, text: [post.title, plainBody(post.html, canonical)].filter(Boolean).join("\n\n"), shortened: false,
      ...(!post.photos.length ? { requires: "photo" } : {}) };
  }
  if (provider === "activitypub" && !isMediaPost(post)) {
    return { target, text: post.title!.trim() + "\n\n" + canonical, shortened: false };
  }
  if (provider === "activitypub") {
    return { target, text: [post.title, plainBody(post.html, canonical)].filter(Boolean).join("\n\n"), shortened: false };
  }
  if (provider === "buffer" && service) {
    const info = resolveBufferService(service);
    if (info.requiresVideo && !post.videos.length) return { target, requires: "video" };
    if (info.requiresMedia && !hasMedia) return { target, requires: "media" };
    const result = bufferPresentation(post, canonical, service);
    return { target, text: result.text, shortened: result.shortened, card: !hasMedia && ["facebook","threads","linkedin"].includes(info.canonical) ? result.card : undefined,
      quote: result.metadata.twitter ? result.quoteUrl : undefined };
  }
  if (provider === "pixelfed" && !hasMedia) return { target, requires: "media" };
  if (provider === "bluesky") {
    const display = present(post, canonical, "bluesky", 300);
    const quote = blueskyQuote(display.quoteUrl) ? display.quoteUrl : undefined;
    const result = quote ? present(post, canonical, "bluesky", 300, true) : display;
    return { target, text: result.text, links: result.links, shortened: result.shortened, quote, card: !hasMedia || !isMediaPost(post) ? result.card : undefined };
  }
  const display = present(post, canonical, "mastodon", 500);
  return { target, text: display.text, shortened: display.shortened };
}

// Deliberately side-effect free. Nothing is saved, uploaded or sent to a
// provider (including for quotes) until the owner publishes.
export async function handleSyndicationPreview(c: AppContext): Promise<Response> {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (typeof body?.markdown !== "string" || body.markdown.length > 500_000 ||
      !Array.isArray(body.targets) || body.targets.length > 40 ||
      !body.targets.every((t: unknown) => typeof t === "string" && t.length <= 512)) {
    return c.json({ error: "invalid_request" }, 400);
  }
  const runtime = c.get("runtime");
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? new URL(c.req.url).origin);
  const title = typeof body.title === "string" ? body.title.trim() || null : null;
  const date = typeof body.date === "string" && Number.isFinite(Date.parse(body.date)) ? body.date : new Date().toISOString();
  const slug = typeof body.slug === "string" && body.slug || generatePostSlug(title, body.markdown, date);
  const canonical = canonicalPostUrl(site.url, buildUrlPath("post", slug, date, site.urlStyle, site.timezone));
  const post: Story = {
    title, kind: "post", html: renderMarkdown(body.markdown).html,
    photos: extractInlinePhotosFromMarkdown(body.markdown), videos: extractInlineVideosFromMarkdown(body.markdown),
  };
  return c.json({ previews: [...new Set<string>(body.targets)].map(t => previewTarget(post, canonical, t)) },
    200, { "Cache-Control": "no-store" });
}
