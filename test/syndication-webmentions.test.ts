import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "./setup.js";
import { prepareSyndicationImage, resolveBufferCompatibleImageUrl } from "../src/syndication/media.js";
import type { SumiRuntime } from "../src/ports/index.js";

describe("Outbound syndication and bidirectional Webmentions", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.setMockFetch(null);
    await h.cleanup();
  });

  it("syndicates titled articles as title + canonical link to Mastodon, Bluesky and Buffer", async () => {
    await h.setSecret("MASTODON_ACCESS_TOKEN", "masto-token");
    await h.setSecret("BLUESKY_APP_PASSWORD", "bsky-pass");
    await h.setSecret("BUFFER_API_KEY", "buf-key");

    const calls: { url: string; method: string; body?: string }[] = [];
    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method: init?.method ?? "GET", body });

      if (url === "https://mastodon.social/api/v1/statuses") {
        return Response.json({ id: "m1", url: "https://mastodon.social/@ivo/m1" });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:abc", handle: "ivo.uk", accessJwt: "jwt-1" });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.repo.createRecord") {
        return Response.json({ uri: "at://did:plc:abc/app.bsky.feed.post/rkey1", cid: "bafy1" });
      }
      if (url === "https://api.buffer.com") {
        const parsed = JSON.parse(body ?? "{}") as { query: string; variables?: { input?: unknown } };
        if (parsed.query.includes("query Channels")) {
          return Response.json({
            data: {
              account: {
                organizations: [
                  { channels: [{ id: "ch_x_1", service: "twitter", name: "ivonunes" }] },
                ],
              },
            },
          });
        }
        return Response.json({
          data: {
            createPost: {
              post: { id: "buf1", externalLink: "https://x.com/ivonunes/status/123" },
            },
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { syndication: true },
        syndicationConfig: {
          targets: ["mastodon", "bluesky", "buffer:x@ivonunes"],
          settings: {
            mastodon_instance: "https://mastodon.social",
            bluesky_handle: "ivo.uk",
          },
        },
      }),
    });

    const createRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "A Long Essay",
        markdown: "This is a long essay with many paragraphs that should not be pasted in full.",
        publishedAt: "2026-11-25T10:00:00.000Z",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; urlPath: string };

    const summary = await h.runScheduled();
    expect(summary.processedJobs).toBe(1);
    expect(summary.failedJobs).toBe(0);

    const expectedText = `A Long Essay\n\nhttps://example.test${created.urlPath}`;

    const mastoCall = calls.find((c) => c.url === "https://mastodon.social/api/v1/statuses");
    expect(JSON.parse(mastoCall!.body!).status).toBe(expectedText);

    const bskyCall = calls.find((c) => c.url === "https://bsky.social/xrpc/com.atproto.repo.createRecord");
    const bskyPayload = JSON.parse(bskyCall!.body!) as {
      record: { text: string; facets: { features: { uri: string }[] }[] };
    };
    expect(bskyPayload.record.text).toBe(expectedText);
    expect(bskyPayload.record.facets[0]?.features[0]?.uri).toBe(`https://example.test${created.urlPath}`);

    const bufferCreate = calls.filter((c) => c.url === "https://api.buffer.com")[1]!;
    const bufferVars = JSON.parse(bufferCreate.body!).variables.input;
    expect(bufferVars.channelId).toBe("ch_x_1");
    expect(bufferVars.text).toBe(expectedText);
    expect(bufferVars.schedulingType).toBe("automaticPublishing");

    // Syndication URLs recorded on the post
    const postGet = await h.request(`/api/v1/posts/${created.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const postData = (await postGet.json()) as { syndication: Record<string, { status: string; url?: string }> };
    expect(postData.syndication.mastodon?.url).toBe("https://mastodon.social/@ivo/m1");
    expect(postData.syndication.bluesky?.url).toBe("https://bsky.app/profile/ivo.uk/post/rkey1");
    expect(postData.syndication["buffer:x@ivonunes"]?.url).toBe("https://x.com/ivonunes/status/123");
  });

  it("sends Instagram Reel and YouTube Short metadata on Buffer video posts, and title='' on Flickr", async () => {
    await h.setSecret("BUFFER_API_KEY", "buf-key");
    await h.setSecret("FLICKR_CONSUMER_KEY", "fk");
    await h.setSecret("FLICKR_CONSUMER_SECRET", "fks");
    await h.setSecret("FLICKR_ACCESS_TOKEN", "ft");
    await h.setSecret("FLICKR_ACCESS_TOKEN_SECRET", "fts");

    const bufferInputs: Record<string, unknown>[] = [];
    let flickrTitle: string | File | null = "NOT_CALLED";

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://api.buffer.com") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables?: { input?: Record<string, unknown> } };
        if (parsed.query.includes("query Channels")) {
          return Response.json({
            data: {
              account: {
                organizations: [
                  {
                    channels: [
                      { id: "ch_ig", service: "instagram", name: "ivo" },
                      { id: "ch_yt", service: "youtube", name: "ivo" },
                    ],
                  },
                ],
              },
            },
          });
        }
        bufferInputs.push(parsed.variables!.input!);
        return Response.json({ data: { createPost: { post: { id: "vid1", externalLink: "https://example.com/v1" } } } });
      }
      if (url === "https://up.flickr.com/services/upload/") {
        const form = init?.body as FormData;
        flickrTitle = form.get("title");
        return new Response('<?xml version="1.0"?><rsp stat="ok"><photoid>98765</photoid></rsp>', {
          headers: { "content-type": "application/xml" },
        });
      }
      return new Response("fake-bytes", { headers: { "content-type": "image/jpeg" } });
    });

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { syndication: true },
        syndicationConfig: {
          targets: ["buffer:instagram", "buffer:youtube", "flickr"],
        },
      }),
    });

    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Quick clip and frame.",
        photos: [{ url: "https://cdn.example.test/frame.jpg" }],
        videos: [{ url: "https://cdn.example.test/clip.mp4" }],
        poster: "https://cdn.example.test/frame.jpg",
      }),
    });

    const summary = await h.runScheduled();
    expect(summary.failedJobs).toBe(0);

    const igInput = bufferInputs.find((i) => i.channelId === "ch_ig") as { metadata?: { instagram?: unknown } };
    expect(igInput.metadata?.instagram).toEqual({ type: "reel", shouldShareToFeed: true });

    const ytInput = bufferInputs.find((i) => i.channelId === "ch_yt") as { metadata?: { youtube?: unknown } };
    expect(ytInput.metadata?.youtube).toEqual({ type: "short" });

    // Flickr explicitly received title="" for an untitled post
    expect(flickrTitle).toBe("");
  });

  it("discovers and sends outbound Webmentions, and verifies, renders and moderates inbound Webmentions", async () => {
    let receivedOutbound: { endpoint: string; body: string } | null = null;
    let sourceHtml = "";

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://friend.example/article") {
        return new Response(
          '<html><head><link rel="webmention" href="/wm-endpoint"></head><body>Hi</body></html>',
          { headers: { "content-type": "text/html" } }
        );
      }
      if (url === "https://friend.example/wm-endpoint" && init?.method === "POST") {
        receivedOutbound = { endpoint: url, body: String(init.body) };
        return new Response(null, { status: 202 });
      }
      if (url === "https://reader.example/reply-1") {
        return new Response(sourceHtml, { headers: { "content-type": "text/html" } });
      }
      return new Response("Not found", { status: 404 });
    });

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { webmentions: true } }),
    });

    const createRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Linking Out",
        markdown: "Great piece over at [friend](https://friend.example/article).",
        publishedAt: "2026-11-26T10:00:00.000Z",
      }),
    });
    const post = (await createRes.json()) as { id: string; urlPath: string };
    const canonical = `https://example.test${post.urlPath}`;

    // Run outbound webmention job
    await h.runScheduled();
    expect(receivedOutbound).toEqual({
      endpoint: "https://friend.example/wm-endpoint",
      body: new URLSearchParams({ source: canonical, target: "https://friend.example/article" }).toString(),
    });

    // Inbound webmention
    sourceHtml = `
      <article class="h-entry">
        <div class="p-author h-card"><a class="p-name u-url" href="https://reader.example/">Alex</a></div>
        <a class="u-in-reply-to" href="${canonical}">your post</a>
        <div class="e-content"><p>Thoughtful write-up!</p></div>
      </article>
    `;
    const wmRes = await h.request("/webmention", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ source: "https://reader.example/reply-1", target: canonical }).toString(),
    });
    expect(wmRes.status).toBe(202);

    await h.runScheduled();

    // Rendered on the post page with webmention discovery link
    const pageHtml = await (await h.request(post.urlPath)).text();
    expect(pageHtml).toContain('rel="webmention"');
    expect(pageHtml).toContain("Alex");
    expect(pageHtml).toContain("Thoughtful write-up!");

    // Moderate via API -> reject hides it from public post page
    const listRes = await h.request("/api/v1/webmentions", {
      headers: { authorization: `Bearer ${token}` },
    });
    const list = (await listRes.json()) as { items: { id: string; kind: string }[] };
    expect(list.items.length).toBe(1);
    expect(list.items[0]?.kind).toBe("reply");

    await h.request(`/api/v1/webmentions/${list.items[0]!.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "rejected" }),
    });

    const afterRejectHtml = await (await h.request(post.urlPath)).text();
    expect(afterRejectHtml).not.toContain("Thoughtful write-up!");
  });

  it("prepares syndication images for Bluesky/PDS size limits, Flickr format limits and Buffer JPEG URLs", async () => {
    const resizeCalls: Array<{ maxWidth: number; format?: string; quality?: number }> = [];
    const storedObjects = new Map<string, { bytes: Uint8Array; contentType: string }>();

    const mockRuntime = {
      db: {
        first: async () => null,
        query: async () => [],
        execute: async () => ({ changes: 0 }),
        batch: async () => {},
      },
      media: {
        put: async (key: string, data: Uint8Array, meta: { contentType: string }) => {
          storedObjects.set(key, { bytes: data, contentType: meta.contentType });
        },
        get: async (key: string) => {
          const hit = storedObjects.get(key);
          if (!hit) return null;
          return { body: hit.bytes, contentType: hit.contentType, size: hit.bytes.byteLength, etag: "e1" };
        },
        delete: async () => {},
      },
      images: {
        available: true,
        resize: async (_input: Uint8Array, _mime: string, opts: { maxWidth: number; format?: string; quality?: number }) => {
          resizeCalls.push(opts);
          // Simulate progressive compression: first step still > 950 KB, second step fits under 950 KB
          const size = opts.maxWidth >= 2000 ? 1_100_000 : 420_000;
          return {
            data: new Uint8Array(size),
            contentType: opts.format ?? "image/jpeg",
            width: Math.min(opts.maxWidth, 1600),
            height: 1066,
          };
        },
      },
    } as unknown as SumiRuntime;

    // 1. Oversized 1.6 MB JPEG for Bluesky / self-hosted PDS progressively shrinks under 950 KB
    const bskyPrepared = await prepareSyndicationImage(
      mockRuntime,
      {
        bytes: new Uint8Array(1_600_000),
        contentType: "image/jpeg",
        filename: "large-photo.jpg",
        absoluteUrl: "https://example.test/media/2026/12/large-photo.jpg",
      },
      "bluesky"
    );
    expect(bskyPrepared.bytes.byteLength).toBeLessThanOrEqual(950_000);
    expect(bskyPrepared.contentType).toBe("image/jpeg");
    expect(bskyPrepared.width).toBe(1600);
    expect(resizeCalls.length).toBe(2);

    // 2. WebP image for Flickr converts to JPEG because Flickr rejects WebP
    const flickrPrepared = await prepareSyndicationImage(
      mockRuntime,
      {
        bytes: new Uint8Array(150_000),
        contentType: "image/webp",
        filename: "sunset.webp",
        absoluteUrl: "https://example.test/media/2026/12/sunset.webp",
      },
      "flickr"
    );
    expect(flickrPrepared.contentType).toBe("image/jpeg");
    expect(flickrPrepared.filename).toBe("sunset.jpg");

    // 3. Buffer converts WebP to a cached public JPEG URL
    const bufferUrl = await resolveBufferCompatibleImageUrl(mockRuntime, "https://example.test", {
      bytes: new Uint8Array(150_000),
      contentType: "image/webp",
      filename: "sunset.webp",
      absoluteUrl: "https://example.test/media/2026/12/sunset.webp",
    });
    expect(bufferUrl).toMatch(/^https:\/\/example\.test\/media\/syndication\/[a-f0-9]{16}\.jpg$/);
    expect(storedObjects.size).toBe(1);

    // 4. Without an image processor or fitting variant, an oversized Bluesky image fails with a clear message
    const noImagesRuntime = {
      ...mockRuntime,
      images: { available: false, resize: async () => null },
    } as unknown as SumiRuntime;
    await expect(
      prepareSyndicationImage(
        noImagesRuntime,
        {
          bytes: new Uint8Array(1_600_000),
          contentType: "image/jpeg",
          filename: "huge.jpg",
          absoluteUrl: "https://example.test/media/2026/12/huge.jpg",
        },
        "bluesky"
      )
    ).rejects.toThrow(/exceeds Bluesky's/);
  });
});
