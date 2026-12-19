import { resolveBufferService } from "./buffer-channels.js";
import { present, type Story } from "./presentation.js";

export function bufferPresentation(post: Story, canonicalUrl: string, service: string) {
  const info = resolveBufferService(service);
  const network = info.canonical === "x" ? "x" : "plain";
  const display = present(post, canonicalUrl, network, info.characterLimit);
  const hasMedia = post.photos.length || post.videos.length;
  const metadata: Record<string, unknown> = {};
  const channel = info.canonical;
  if (!hasMedia && display.card && ["facebook", "linkedin", "threads"].includes(channel)) {
    metadata[channel] = { linkAttachment: display.card };
  }
  const tweet = display.quoteUrl?.match(/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/(\d+)\/?(?:[?#].*)?$/i);
  if (channel === "x" && tweet && !hasMedia) {
    const comment = present(post, canonicalUrl, network, info.characterLimit, true);
    // A bare share must never become an unintentional repost.
    if (comment.text.trim()) {
      metadata.twitter = { retweet: { id: tweet[1], comment: comment.text } };
      return { ...comment, metadata };
    }
  }
  if (channel === "youtube" && post.videos.length) {
    const title = post.title?.trim() || display.text.split("\n")[0]?.trim() || new URL(canonicalUrl).hostname;
    metadata.youtube = { type: "short", categoryId: "22", title: Array.from(title.replace(/[<>]/g, "")).slice(0, 100).join("") };
  }
  if (channel === "instagram" && hasMedia) {
    metadata.instagram = { type: post.videos.length ? "reel" : post.photos.length > 1 ? "carousel" : "post", shouldShareToFeed: true };
  }
  return { ...display, metadata };
}
