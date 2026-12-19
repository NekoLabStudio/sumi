import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "./setup.js";
import { prepareSyndicationImage, resolveBufferCompatibleImageUrl } from "../src/syndication/media.js";
import type { SumiRuntime } from "../src/ports/index.js";
import { formatSyndicationText, htmlToPlainText, truncateSyndicationText } from "../src/syndication/text.js";
import { blueskyRecordKeyForPost } from "../src/syndication/providers.js";
import type { PostRecord } from "../src/db/posts.js";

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

  it("previews without publishing and retries just one recorded failure once", async () => {
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    const preview = "/api/v1/syndication/preview";
    const body = JSON.stringify({ markdown: "See [this](/here/)", targets: ["bluesky", "buffer:instagram"] });
    expect((await h.request(preview, { method: "POST", body })).ok).toBe(false);
    const before = await h.queryDb("SELECT id FROM posts");
    const res = await h.request(preview, { method: "POST", headers, body });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ previews: [
      { target: "bluesky", text: "See this", links: [{ start: 4, end: 8 }] },
      { target: "buffer:instagram", requires: "media" },
    ] });
    expect(await h.queryDb("SELECT id FROM posts")).toEqual(before);
    const created = await h.request("/api/v1/posts", { method: "POST", headers, body: JSON.stringify({ markdown: "A note" }) });
    const { id } = await created.json() as { id: string };
    const url = "/api/v1/posts/" + id + "/delivery";
    await h.executeDb("UPDATE posts SET syndication_json = ? WHERE id = ?", [
      JSON.stringify({ "buffer:x@sample": { status: "failed" }, mastodon: { status: "published" } }), id,
    ]);
    const retry = (target: string) => h.request(url + "/retry", { method: "POST", headers, body: JSON.stringify({ target }) });
    expect((await h.request(url)).ok).toBe(false);
    expect((await retry("mastodon")).status).toBe(409);
    expect((await retry("unknown")).status).toBe(409);
    const attempts = await Promise.all([retry("buffer:x@sample"), retry("buffer:x@sample")]);
    expect(attempts.map(r => r.status).sort()).toEqual([202, 409]);
    const status = await h.request(url, { headers });
    expect(await status.json()).toMatchObject({ deliveries: expect.arrayContaining([
      { target: "buffer:x@sample", status: "pending" }, { target: "mastodon", status: "published" },
    ]) });
  });

  it("shares article links and multiline notes on Mastodon, Bluesky and Buffer", async () => {
    await h.setSecret("MASTODON_ACCESS_TOKEN", "masto-token");
    await h.setSecret("BLUESKY_APP_PASSWORD", "bsky-pass");
    await h.setSecret("BUFFER_API_KEY", "buf-key");

    const calls: { url: string; method: string; body?: string }[] = [];
    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method: init?.method ?? "GET", body });

      if (url === "https://social.example.org/api/v1/statuses") {
        return Response.json({ id: "m1", url: "https://social.example.org/@writer/m1" });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:abc", handle: "writer.example.net", accessJwt: "jwt-1" });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.repo.putRecord") {
        return Response.json({ uri: "at://did:plc:abc/app.bsky.feed.post/rkey1", cid: "bafy1" });
      }
      if (url === "https://api.buffer.com") {
        const parsed = JSON.parse(body ?? "{}") as { query: string; variables?: { input?: unknown } };
        if (parsed.query.includes("query Channels")) {
          return Response.json({
            data: {
              account: {
                organizations: [
                  { channels: [{ id: "ch_x_1", service: "twitter", name: "samplewriter" }] },
                ],
              },
            },
          });
        }
        return Response.json({
          data: {
            createPost: {
              post: { id: "buf1", externalLink: "https://x.com/samplewriter/status/123" },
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
          targets: ["mastodon", "bluesky", "buffer:x@samplewriter"],
          settings: {
            mastodon_instance: "https://social.example.org",
            bluesky_handle: "writer.example.net",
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

    const mastoCall = calls.find((c) => c.url === "https://social.example.org/api/v1/statuses");
    expect(JSON.parse(mastoCall!.body!).status).toBe(expectedText);

    const bskyCall = calls.find((c) => c.url === "https://bsky.social/xrpc/com.atproto.repo.putRecord");
    const bskyPayload = JSON.parse(bskyCall!.body!) as {
      record: { text: string; facets: { features: { uri: string }[] }[] };
    };
    expect(bskyPayload.record.text).toBe(expectedText);
    expect(bskyPayload.record.facets[0]?.features[0]?.uri).toBe(`https://example.test${created.urlPath}`);

    const bufferCreate = calls.filter((c) => c.url === "https://api.buffer.com")[1]!;
    const bufferVars = JSON.parse(bufferCreate.body!).variables.input;
    expect(bufferVars.channelId).toBe("ch_x_1");
    expect(bufferVars.text).toBe(expectedText);
    expect(bufferVars.schedulingType).toBe("automatic");

    calls.length = 0;
    const caption = "📍 Port, Coast\n📷 Film camera\n🔭 Prime 35mm f/2\n🎞️ Colour film 200";
    const note = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ markdown: caption }),
    });
    expect(note.status).toBe(201);
    expect((await h.runScheduled()).failedJobs).toBe(0);
    expect(JSON.parse(calls.find(c => c.url.endsWith("/statuses"))!.body!).status).toBe(caption);
    expect(JSON.parse(calls.find(c => c.url.endsWith(".putRecord"))!.body!).record.text).toBe(caption);
    const buffer = calls.find(c => c.url === "https://api.buffer.com" && JSON.parse(c.body!).variables?.input);
    expect(JSON.parse(buffer!.body!).variables.input.text).toBe(caption);

    // Syndication URLs recorded on the post
    const postGet = await h.request(`/api/v1/posts/${created.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const postData = (await postGet.json()) as { syndication: Record<string, { status: string; url?: string }> };
    expect(postData.syndication.mastodon?.url).toBe("https://social.example.org/@writer/m1");
    expect(postData.syndication.bluesky?.url).toBe("https://bsky.app/profile/writer.example.net/post/rkey1");
    expect(postData.syndication["buffer:x@samplewriter"]?.url).toBe("https://x.com/samplewriter/status/123");
  });

  it("fills in a Buffer cross-post's link once Buffer has sent it, and records Buffer's failures", async () => {
    await h.setSecret("BUFFER_API_KEY", "buf-key");
    const states: Record<string, { status: string; externalLink?: string | null; error?: { message: string } | null }> = {
      buf_sent: { status: "sending" },
      buf_failed: { status: "sending" },
    };
    let created = 0;
    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url !== "https://api.buffer.com") return new Response("Not Found", { status: 404 });
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        query: string;
        variables?: { input?: { id?: string } };
      };
      if (parsed.query.includes("query Channels")) {
        return Response.json({
          data: { account: { organizations: [{ channels: [{ id: "ch_x_1", service: "twitter", name: "samplewriter" }] }] } },
        });
      }
      if (parsed.query.includes("query Post(")) {
        return Response.json({ data: { post: states[parsed.variables?.input?.id ?? ""] } });
      }
      created += 1;
      // "Share now" answers before X has the post, so there is no link yet
      const id = created === 1 ? "buf_sent" : "buf_failed";
      return Response.json({ data: { createPost: { post: { id, externalLink: null } } } });
    });

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { syndication: true }, syndicationConfig: { targets: ["buffer:x"] } }),
    });
    const createPost = async (markdown: string) => {
      const res = await h.request("/api/v1/posts", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ markdown }),
      });
      return ((await res.json()) as { id: string }).id;
    };
    const syndicationOf = async (id: string) => {
      const res = await h.request(`/api/v1/posts/${id}`, { headers: { authorization: `Bearer ${token}` } });
      return ((await res.json()) as { syndication: Record<string, { status: string; url?: string; error?: string }> })
        .syndication["buffer:x"];
    };

    const sentId = await createPost("Morning walk.");
    const failedId = await createPost("Evening walk.");
    await h.runScheduled();
    expect(await syndicationOf(sentId)).toMatchObject({ status: "published" });
    expect((await syndicationOf(sentId))?.url).toBeUndefined();

    // Still sending: the check waits and tries again
    const inTwoMinutes = new Date(Date.now() + 2 * 60_000).toISOString();
    const waiting = await h.runScheduled(inTwoMinutes);
    expect(waiting.failedJobs).toBe(0);
    expect((await syndicationOf(sentId))?.url).toBeUndefined();

    states.buf_sent = { status: "sent", externalLink: "https://x.com/samplewriter/status/777" };
    states.buf_failed = { status: "error", error: { message: "X rejected the post." } };
    await h.runScheduled(new Date(Date.now() + 60 * 60_000).toISOString());

    expect(await syndicationOf(sentId)).toMatchObject({ status: "published", url: "https://x.com/samplewriter/status/777" });
    expect(await syndicationOf(failedId)).toMatchObject({ status: "failed", error: "X rejected the post." });
    const pending = await h.queryDb<{ n: number }>(
      "SELECT COUNT(*) AS n FROM jobs WHERE type = 'syndicate:buffer-link' AND status = 'pending'"
    );
    expect(pending[0]?.n).toBe(0);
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
                      { id: "ch_ig", service: "instagram", name: "writer" },
                      { id: "ch_yt", service: "youtube", name: "writer" },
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
    expect(ytInput.metadata?.youtube).toEqual({ type: "short", title: "Quick clip and frame.", categoryId: "22" });
    expect(ytInput).toMatchObject({ assets: [
      { video: { url: "https://cdn.example.test/clip.mp4", thumbnailUrl: "https://cdn.example.test/frame.jpg" } }
    ] });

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

describe("Cross-posting reliability", () => {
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

  const urlOf = (input: RequestInfo | URL) =>
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

  async function enableTargets(targets: string[], settings: Record<string, string> = {}): Promise<void> {
    const res = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { syndication: true, activitypub: false, atprotoPds: false }, syndicationConfig: { targets, settings } }),
    });
    expect(res.status).toBe(200);
  }

  async function createPost(body: Record<string, unknown>): Promise<{ id: string; urlPath: string }> {
    const res = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; urlPath: string };
  }

  async function syndicationOf(postId: string): Promise<Record<string, { status: string; error?: string; id?: string }>> {
    const row = await h.firstDb<{ syndication_json: string }>("SELECT syndication_json FROM posts WHERE id = ?", [postId]);
    return JSON.parse(row!.syndication_json) as Record<string, { status: string; error?: string; id?: string }>;
  }

  it("waits for Mastodon to finish processing a video, sends only the video and posts once per retry", async () => {
    await h.setSecret("MASTODON_ACCESS_TOKEN", "masto-tok");
    const uploads: Array<{ description: string | null }> = [];
    const statusRequests: Array<{ key: string | null; body: Record<string, unknown> }> = [];
    let mediaChecks = 0;
    await h.setMockFetch(async (input, init) => {
      const url = urlOf(input);
      if (url === "https://social.example.org/api/v2/media") {
        const form = init?.body as FormData;
        uploads.push({ description: form.get("description") as string | null });
        return Response.json({ id: "m1", url: null }, { status: 202 });
      }
      if (url === "https://social.example.org/api/v1/media/m1") {
        mediaChecks += 1;
        return mediaChecks < 2
          ? Response.json({ id: "m1", url: null }, { status: 206 })
          : Response.json({ id: "m1", url: "https://files.social.example.org/m1.mp4" });
      }
      if (url === "https://social.example.org/api/v1/statuses") {
        statusRequests.push({
          key: new Headers(init?.headers).get("idempotency-key"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({ id: "s1", url: "https://social.example.org/@me/s1" });
      }
      return new Response("fake-bytes", { headers: { "content-type": "video/mp4" } });
    });
    await enableTargets(["mastodon"], { mastodon_instance: "https://social.example.org" });

    const post = await createPost({
      markdown: "Clip and frames.",
      videos: [{ url: "https://cdn.example.test/clip.mp4", alt: "a".repeat(2000) }],
      photos: [{ url: "https://cdn.example.test/one.jpg" }, { url: "https://cdn.example.test/two.jpg" }],
    });
    const summary = await h.runScheduled();
    expect(summary.failedJobs).toBe(0);

    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.description).toHaveLength(1500);
    expect(mediaChecks).toBe(2);
    expect(statusRequests).toHaveLength(1);
    expect(statusRequests[0]!.key).toBe(`sumi-${post.id}-mastodon`);
    expect(statusRequests[0]!.body.media_ids).toEqual(["m1"]);
    expect((await syndicationOf(post.id)).mastodon?.status).toBe("published");
  });

  it("never links to a share address that isn't a web page", async () => {
    await h.setSecret("MASTODON_ACCESS_TOKEN", "masto-tok");
    await h.setMockFetch(async (input) => {
      if (urlOf(input) === "https://social.example.org/api/v1/statuses") {
        return Response.json({ id: "s1", url: "javascript:alert(document.cookie)" });
      }
      return new Response("Not Found", { status: 404 });
    });
    await enableTargets(["mastodon"], { mastodon_instance: "https://social.example.org" });
    const post = await createPost({ markdown: "Hello." });
    await h.runScheduled();

    const page = await (await h.request(post.urlPath)).text();
    expect(page).not.toContain("javascript:");
    const apiPost = (await (await h.request(`/api/v1/posts/${post.id}`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
      syndication: Record<string, { status: string; url?: string }>;
    };
    expect(apiPost.syndication.mastodon).toMatchObject({ status: "published" });
    expect(apiPost.syndication.mastodon?.url).toBeUndefined();
  });

  it("skips a Mastodon reply the token can't look up, and Retry in Replies tries it again", async () => {
    await h.setSecret("MASTODON_ACCESS_TOKEN", "masto-tok");
    let searchAllowed = false;
    let statuses = 0;
    await h.setMockFetch(async (input) => {
      const url = urlOf(input);
      if (url.startsWith("https://social.example.org/api/v2/search")) {
        return searchAllowed ? Response.json({ statuses: [{ id: "parent-1" }] }) : new Response("Forbidden", { status: 403 });
      }
      if (url === "https://social.example.org/api/v1/statuses") {
        statuses += 1;
        return Response.json({ id: "r1", url: "https://social.example.org/@me/r1" });
      }
      return new Response("Not Found", { status: 404 });
    });
    await enableTargets(["mastodon"], { mastodon_instance: "https://social.example.org" });

    const post = await createPost({ kind: "reply", inReplyTo: "https://remote.social.test/@bob/1", markdown: "Agreed." });
    expect((await h.runScheduled()).failedJobs).toBe(0);
    const skipped = (await syndicationOf(post.id)).mastodon;
    expect(skipped?.status).toBe("skipped");
    expect(skipped?.error).toMatch(/Reconnect mastodon/);
    expect(statuses).toBe(0);

    const sess = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
    const sentPage = async () => (await h.request("/admin/replies?tab=sent", { headers: { cookie } })).text();
    expect(await sentPage()).toContain(`data-retry-reply="${post.id}" data-retry-targets="mastodon"`);

    searchAllowed = true;
    const share = await h.request(`/api/v1/posts/${post.id}/syndicate`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ targets: ["mastodon"] }),
    });
    expect(share.status).toBe(202);
    await h.runScheduled();
    expect(statuses).toBe(1);
    expect((await syndicationOf(post.id)).mastodon?.status).toBe("published");
    expect(await sentPage()).not.toContain(`data-retry-reply="${post.id}"`);
  });

  it("uploads Bluesky video against the account's own PDS, resumes an earlier upload and writes one record per post", async () => {
    await h.setSecret("BLUESKY_APP_PASSWORD", "bsky-pass");
    let serviceAuthUrl = "";
    const putRecords: Array<{ rkey: string; record: Record<string, unknown> }> = [];
    let failFirstPut = true;
    let jobPolls = 0;
    await h.setMockFetch(async (input, init) => {
      const url = urlOf(input);
      if (url === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        return Response.json({
          did: "did:plc:me",
          handle: "me.bsky.social",
          accessJwt: "jwt",
          didDoc: { service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://video-pds.example.org" }] },
        });
      }
      if (url.startsWith("https://video-pds.example.org/xrpc/com.atproto.server.getServiceAuth")) {
        serviceAuthUrl = url;
        return Response.json({ token: "service-jwt" });
      }
      if (url.startsWith("https://video.bsky.app/xrpc/app.bsky.video.uploadVideo")) {
        return Response.json({ jobId: "job-1", state: "JOB_STATE_COMPLETED", error: "already_exists" }, { status: 409 });
      }
      if (url.startsWith("https://video.bsky.app/xrpc/app.bsky.video.getJobStatus")) {
        jobPolls += 1;
        return Response.json({ jobStatus: { jobId: "job-1", state: "JOB_STATE_COMPLETED", blob: { $type: "blob", ref: { $link: "bafyvid" }, mimeType: "video/mp4", size: 10 } } });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.repo.putRecord") {
        const body = JSON.parse(String(init?.body)) as { rkey: string; record: Record<string, unknown> };
        putRecords.push(body);
        if (failFirstPut) {
          failFirstPut = false;
          return new Response("upstream timeout", { status: 502 });
        }
        return Response.json({ uri: `at://did:plc:me/app.bsky.feed.post/${body.rkey}`, cid: "bafypost" });
      }
      return new Response("fake-bytes", { headers: { "content-type": "video/mp4" } });
    });
    await enableTargets(["bluesky"], { bluesky_handle: "me.bsky.social" });

    const post = await createPost({ markdown: "Waves.", videos: [{ url: "https://cdn.example.test/waves.mp4" }] });
    await h.runScheduled();
    expect((await syndicationOf(post.id)).bluesky?.status).not.toBe("published");
    await h.runScheduled(new Date(Date.now() + 10 * 60_000).toISOString());

    const params = new URL(serviceAuthUrl).searchParams;
    expect(params.get("aud")).toBe("did:web:video-pds.example.org");
    expect(Number(params.get("exp"))).toBeGreaterThan(Date.now() / 1000 + 60);
    expect(jobPolls).toBeGreaterThan(0);
    expect(putRecords).toHaveLength(2);
    expect(putRecords[0]!.rkey).toBe(putRecords[1]!.rkey);
    expect(putRecords[1]!.record.embed).toMatchObject({ $type: "app.bsky.embed.video" });
    expect((await syndicationOf(post.id)).bluesky?.id).toBe(`at://did:plc:me/app.bsky.feed.post/${putRecords[0]!.rkey}`);
  });

  it("retries a Bluesky reply when its parent can't be loaded, and skips one whose parent doesn't exist", async () => {
    await h.setSecret("BLUESKY_APP_PASSWORD", "bsky-pass");
    let parentStatus = 503;
    let puts = 0;
    await h.setMockFetch(async (input) => {
      const url = urlOf(input);
      if (url === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:me", handle: "me.bsky.social", accessJwt: "jwt" });
      }
      if (url.startsWith("https://bsky.social/xrpc/com.atproto.repo.getRecord")) {
        return Response.json({ error: "RecordNotFound" }, { status: parentStatus });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.repo.putRecord") {
        puts += 1;
        return Response.json({ uri: "at://did:plc:me/app.bsky.feed.post/x", cid: "c" });
      }
      return new Response("Not Found", { status: 404 });
    });
    await enableTargets(["bluesky"], { bluesky_handle: "me.bsky.social" });

    const post = await createPost({
      kind: "reply",
      inReplyTo: "https://bsky.app/profile/did:plc:alice/post/3abc",
      markdown: "Lovely.",
    });
    await h.runScheduled();
    expect(puts).toBe(0);
    expect((await syndicationOf(post.id)).bluesky?.status).toBe("failed");

    parentStatus = 400;
    await h.runScheduled(new Date(Date.now() + 10 * 60_000).toISOString());
    expect(puts).toBe(0);
    expect((await syndicationOf(post.id)).bluesky?.status).toBe("skipped");
  });

  it("sends only the post's text as a Flickr description", async () => {
    for (const [k, v] of [["FLICKR_CONSUMER_KEY", "fk"], ["FLICKR_CONSUMER_SECRET", "fks"], ["FLICKR_ACCESS_TOKEN", "ft"], ["FLICKR_ACCESS_TOKEN_SECRET", "fts"]]) {
      await h.setSecret(k!, v);
    }
    const descriptions: string[] = [];
    await h.setMockFetch(async (input, init) => {
      if (urlOf(input) === "https://up.flickr.com/services/upload/") {
        descriptions.push(String((init?.body as FormData).get("description")));
        return new Response('<?xml version="1.0"?><rsp stat="ok"><photoid>1</photoid></rsp>');
      }
      return new Response("fake-bytes", { headers: { "content-type": "image/jpeg" } });
    });
    await enableTargets(["flickr"]);

    await createPost({ title: "Harbour", markdown: "Boats.", photos: [{ url: "https://cdn.example.test/a.jpg" }] });
    await createPost({ markdown: "Morning light.\n📷 Film camera", photos: [{ url: "https://cdn.example.test/b.jpg" }] });
    expect((await h.runScheduled()).failedJobs).toBe(0);

    expect(descriptions.sort()).toEqual(["Boats.", "Morning light.\n📷 Film camera"]);
  });

  it("cross-posts on first publish only, never on later edits", async () => {
    await h.setSecret("MASTODON_ACCESS_TOKEN", "masto-tok");
    let statuses = 0;
    await h.setMockFetch(async (input) => {
      if (urlOf(input) === "https://social.example.org/api/v1/statuses") {
        statuses += 1;
        return Response.json({ id: `s${statuses}`, url: `https://social.example.org/@me/s${statuses}` });
      }
      return new Response("Not Found", { status: 404 });
    });
    // Written before cross-posting was set up (or imported), so never cross-posted
    const old = await createPost({ markdown: "Old post." });
    await enableTargets(["mastodon"], { mastodon_instance: "https://social.example.org" });

    const draft = await createPost({ markdown: "Draft first.", status: "draft" });
    await h.runScheduled();
    expect(statuses).toBe(0);

    const patch = (id: string, body: Record<string, unknown>) =>
      h.request(`/api/v1/posts/${id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    await createPost({ markdown: "Website only.", syndicateTo: [] });
    const local = await createPost({ markdown: "Changed my mind.", status: "draft", syndicateTo: ["mastodon"] });
    expect((await patch(local.id, { syndicateTo: [] })).status).toBe(200);
    expect((await patch(local.id, { status: "published" })).status).toBe(200);
    await h.runScheduled();
    expect(statuses).toBe(0);

    expect((await patch(draft.id, { status: "published" })).status).toBe(200);
    await h.runScheduled();
    expect(statuses).toBe(1);

    // An edit, even one that names new targets, doesn't post again
    expect((await patch(draft.id, { markdown: "Draft first, now edited.", syndicateTo: ["mastodon"] })).status).toBe(200);
    // Neither does editing a post that was never cross-posted
    expect((await patch(old.id, { markdown: "Old post, tidied." })).status).toBe(200);
    await h.runScheduled();
    expect(statuses).toBe(1);
    const queued = await h.queryDb("SELECT id FROM jobs WHERE type = 'syndicate:post' AND status = 'pending'");
    expect(queued).toHaveLength(0);
  });

  it("measures and trims cross-post text without breaking emoji, and keeps link addresses", () => {
    const family = "👨‍👩‍👧";
    const cut = truncateSyndicationText(`${"x".repeat(8)}${family}${family}`, 12);
    expect(cut).toBe(`${"x".repeat(8)}…`);
    expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);

    const post = { title: null, html: `<p>${"😀".repeat(400)}</p>` } as unknown as PostRecord;
    const text = formatSyndicationText(post, "https://example.test/p", { maxLength: 300 });
    expect(Array.from(text).length).toBeLessThanOrEqual(300);
    expect(text.endsWith("https://example.test/p")).toBe(true);

    expect(
      htmlToPlainText(
        '<p>Read <a href="https://a.example/x?a=1&amp;b=2">this piece</a>, see <a href="https://b.example/">b.example</a> and <a href="https://m.social.test/tags/cats">#cats</a> &amp; more.</p>'
      )
    ).toBe("Read this piece (https://a.example/x?a=1&b=2), see https://b.example/ and #cats & more.");
  });

  it("gives every post a stable Bluesky record key", () => {
    const a = blueskyRecordKeyForPost({ id: "post-a", publishedAt: "2026-12-01T10:00:00.000Z" });
    expect(blueskyRecordKeyForPost({ id: "post-a", publishedAt: "2026-12-01T10:00:00.000Z" })).toBe(a);
    expect(blueskyRecordKeyForPost({ id: "post-b", publishedAt: "2026-12-01T10:00:00.000Z" })).not.toBe(a);
    expect(a).toMatch(/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
  });

  it("cross-posts to Bluesky again once the account has moved off the embedded PDS", async () => {
    await h.setSecret("BLUESKY_APP_PASSWORD", "bsky-pass");
    let puts = 0;
    await h.setMockFetch(async (input) => {
      const url = urlOf(input);
      if (url === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:me", handle: "me.bsky.social", accessJwt: "jwt" });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.repo.putRecord") {
        puts += 1;
        return Response.json({ uri: "at://did:plc:me/app.bsky.feed.post/x", cid: "c" });
      }
      return new Response("Not Found", { status: 404 });
    });
    await enableTargets(["bluesky"], { bluesky_handle: "me.bsky.social" });
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { atprotoPds: true }, pdsConfig: { relayUrl: "" } }),
    });

    // The embedded PDS carries posts itself while its account is live
    await createPost({ markdown: "Home grown." });
    await h.runScheduled();
    expect(puts).toBe(0);

    // Turning the embedded PDS on drops the now redundant target
    const settings = async () =>
      (await (await h.request("/api/v1/site", { headers: { authorization: `Bearer ${token}` } })).json()) as {
        syndicationConfig: { targets: string[] };
      };
    expect((await settings()).syndicationConfig.targets).toEqual([]);

    // The new PDS deactivates the old account when moving away, and cross-posting can be switched back on
    await h.executeDb("INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:active', 'false', NULL)");
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ syndicationConfig: { targets: ["bluesky"], settings: { bluesky_handle: "me.bsky.social" } } }),
    });
    expect((await settings()).syndicationConfig.targets).toEqual(["bluesky"]);
    const moved = await createPost({ markdown: "From my new home." });
    expect((await h.runScheduled()).failedJobs).toBe(0);
    expect(puts).toBe(1);
    expect((await syndicationOf(moved.id)).bluesky?.status).toBe("published");
  });

  it("sends Webmentions for links with escaped ampersands, resolving the endpoint after a redirect", async () => {
    let sent: { url: string; body: string } | null = null;
    await h.setMockFetch(async (input, init) => {
      const url = urlOf(input);
      if (url === "https://friend.example/old?a=1&b=2") {
        return new Response(null, { status: 301, headers: { location: "https://friend.example/new/post" } });
      }
      if (url === "https://friend.example/new/post") {
        return new Response('<link rel="webmention" href="wm?x=1&amp;y=2">', { headers: { "content-type": "text/html" } });
      }
      if (url === "https://friend.example/new/wm?x=1&y=2" && init?.method === "POST") {
        sent = { url, body: String(init.body) };
        return new Response(null, { status: 202 });
      }
      return new Response("Not Found", { status: 404 });
    });
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { webmentions: true } }),
    });
    await createPost({ markdown: "See [this](https://friend.example/old?a=1&b=2)." });
    await h.runScheduled();
    expect(sent).not.toBeNull();
    expect(sent!.body).toContain(`target=${encodeURIComponent("https://friend.example/old?a=1&b=2")}`);
  });
});
