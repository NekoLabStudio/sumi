import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/content/markdown.js";
import type { SumiRuntime } from "../src/ports/index.js";
import { present, type Story } from "../src/syndication/presentation.js";
import { blueskyPresentation } from "../src/syndication/bluesky-presentation.js";
import { bufferPresentation } from "../src/syndication/buffer-presentation.js";
import { extractBlueskyFacets } from "../src/syndication/text.js";
import { previewTarget } from "../src/syndication/preview.js";

const canonical = "https://site.example.test/post/";
function note(markdown: string): Story {
  return { kind: "post", title: null, html: renderMarkdown(markdown).html, photos: [], videos: [] };
}

describe("Cross-post presentation", () => {
  it("preserves labelled links, relative paths, punctuation and UTF-8 facet ranges", () => {
    const post = note("📚 [Été #1](/article/?a=1&b=2) & #livres");
    const b = present(post, canonical, "bluesky", 300);
    expect(b.text).toBe("📚 Été #1 & #livres");
    const facets = extractBlueskyFacets(b.text, b.links);
    const bytes = new TextEncoder().encode(b.text);
    expect(facets.map(f => new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd)))).toEqual(["Été #1", "#livres"]);
    expect(b.card).toEqual({ title: "Été #1", url: "https://site.example.test/article/?a=1&b=2" });
    expect(present(post, canonical, "plain", 500).text).toBe("📚 Été #1 (https://site.example.test/article/?a=1&b=2) & #livres");
    expect(extractBlueskyFacets("(https://example.test/wiki/A_(B)).")[0]?.features[0]).toMatchObject({ uri: "https://example.test/wiki/A_(B)" });
  });

  it("puts commentary before a selected passage, preserves attribution, and clips the quote first", () => {
    const post = note("> [First](https://a.example.test/)\n>\n> Second " + "word ".repeat(100) +
      "\n\n[Story](https://b.example.test/)\n\nMy take.");
    const b = present(post, canonical, "bluesky", 110);
    expect(b.text.startsWith("My take.\n\n“First\n\nSecond")).toBe(true);
    expect(b.text.endsWith("…”\n\n— Story\n\n" + canonical)).toBe(true);
    expect(b.links.map(l => b.text.slice(l.start, l.end))).toEqual(["First", "Story", canonical]);
    expect(b.text.length).toBeLessThanOrEqual(110);
    expect(b.quoteUrl).toBeUndefined();
  });

  it("counts X links at fixed length, applies CJK weights and never splits links or emoji", () => {
    const long = "https://example.test/" + "a".repeat(500);
    const post = note("自".repeat(128) + " " + long);
    expect(present(post, canonical, "x", 280).shortened).toBe(false);
    expect(present(post, canonical, "x", 279).shortened).toBe(true);
    expect(present(post, canonical, "plain", 280).text).toBe("自".repeat(128) + "…\n\n" + canonical);
    const family = "👩‍👩‍👦‍👦";
    const b = present(note(family.repeat(200)), canonical, "bluesky", 300);
    expect(new TextEncoder().encode(b.text).length).toBeLessThanOrEqual(3000);
    expect(b.text.replaceAll(family, "")).toBe("…\n\n" + canonical);
  });

  it("uses a native quote with photos, with a linked fallback for a missing post", async () => {
    const link = "https://bsky.app/profile/did:plc:abc/post/abc123";
    const post = note("[Original](" + link + ")\n\nMy take");
    const record = { uri: "at://did:plc:abc/app.bsky.feed.post/abc123", cid: "sample" };
    const media = { $type: "app.bsky.embed.images", images: [] };
    const runtime = { fetch: async () => Response.json({ posts: [record] }) } as unknown as SumiRuntime;
    const ok = await blueskyPresentation(runtime, post, canonical, media);
    expect(ok).toMatchObject({ text: "My take", attachment: { $type: "app.bsky.embed.recordWithMedia", record: { record }, media } });
    const missing = { fetch: async () => Response.json({ posts: [] }) } as unknown as SumiRuntime;
    const fallback = await blueskyPresentation(missing, post, canonical, media);
    expect(fallback.text).toContain("Original");
    expect(fallback.facets[0]?.features[0]).toMatchObject({ uri: link });
    expect(fallback.attachment).toEqual(media);
    expect(previewTarget(post, canonical, "bluesky")).toMatchObject({ text: ok.text, quote: link });
  });

  it("does not produce a blank record if an external photo could not be embedded", async () => {
    const post = note("");
    post.photos = [{ url: "https://image.example.test/p.jpg" }];
    const result = await blueskyPresentation({} as SumiRuntime, post, canonical);
    expect(result.attachment).toMatchObject({ $type: "app.bsky.embed.external", external: { uri: canonical } });
  });

  it("keeps inline links inline and never converts an unannotated X share to a repost", () => {
    const url = "https://x.com/example/status/123";
    const source = "[Post](" + url + ")";
    for (const body of [source, "See " + source, "> Text\n\n" + source]) {
      expect(bufferPresentation(note(body), canonical, "x").metadata.twitter).toBeUndefined();
    }
    const share = bufferPresentation(note(source + "\n\nComment"), canonical, "twitter");
    expect(share.metadata.twitter).toEqual({ retweet: { id: "123", comment: "Comment" } });
    expect(share.text).toBe("Comment");
  });

  it("shows the actual gallery limits and video priority, including media-only notes", () => {
    const post = note("");
    post.photos = Array.from({ length: 5 }, (_, i) => ({ url: "/" + i + ".jpg" }));
    expect(previewTarget(post, canonical, "bluesky")).toMatchObject({ photos: 4, videos: 0 });
    post.videos = [{ url: "/clip.mp4" }];
    expect(previewTarget(post, canonical, "flickr")).toMatchObject({ photos: 1, videos: 0 });
    expect(previewTarget(post, canonical, "activitypub")).toMatchObject({ photos: 5, videos: 1 });
    expect(previewTarget(post, canonical, "buffer:instagram")).toMatchObject({ photos: 0, videos: 1 });
  });

  it("uses cards without displacing photos and distinguishes captions from illustrated articles", () => {
    const post = note("See [a story](/story)");
    for (const service of ["facebook", "linkedin", "threads"]) {
      expect(bufferPresentation(post, canonical, service).metadata[service]).toEqual({
        linkAttachment: { title: "a story", url: "https://site.example.test/story" }
      });
    }
    post.title = "Picture";
    post.photos = [{ url: "/example.jpg" }];
    expect(bufferPresentation(post, canonical, "linkedin").metadata.linkedin).toBeUndefined();
    expect(present(post, canonical, "bluesky", 300).text).toBe("Picture\n\nSee a story");
    post.html = "<p>" + "A long story. ".repeat(40) + "</p>";
    expect(present(post, canonical, "bluesky", 300).text).toBe("Picture\n\n" + canonical);
  });
});
