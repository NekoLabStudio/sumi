import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractFlickrPhotoId } from "../src/syndication/replies-sync.js";
import { resolveTargetPostFromUri } from "../src/activitypub/federation.js";
import { getSiteSettings } from "../src/db/site.js";
import type { SumiRuntime } from "../src/ports/index.js";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Outbound replies (separate storage, syndication, Webmentions and PDS)", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await h.setMockFetch(null);
    await h.cleanup();
  });

  it("repairs imported Bluesky destinations and quotes the public parent in Sent", async () => {
    const uri = "at://did:plc:abc/app.bsky.feed.post/123";
    const target = "https://bsky.app/profile/did%3Aplc%3Aabc/post/123";
    const cookie = await h.createSessionCookie();
    await h.executeDb(
      `INSERT INTO posts (id, kind, slug, url_path, markdown, html, meta_json, updated_at)
       VALUES ('sent', 'reply', 'sent', '/replies/sent/', 'Yesterday', 'Yesterday', ?, ?)`,
      [JSON.stringify({ inReplyTo: target, privateReply: true }), new Date().toISOString()]
    );
    await h.setMockFetch(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host !== "public.api.bsky.app" || url.searchParams.get("uris") !== uri) return new Response(null, { status: 404 });
      return Response.json({ posts: [
        { uri, author: { did: "did:plc:abc", handle: "alice.test" }, record: { text: "When? <tag>" } },
      ] });
    });
    const page = async () => (await h.request("/admin/replies?tab=sent", { headers: { cookie } })).text();
    const html = await page();
    expect(html).toContain('href="https://bsky.app/profile/did:plc:abc/post/123"');
    expect(html).toContain("@alice.test");
    expect(html).toContain("When? &lt;tag&gt;");
    await h.setMockFetch(async () => Response.json({ posts: [] }));
    const missing = await page();
    expect(missing).toContain('href="https://bsky.app/profile/did:plc:abc/post/123"');
    expect(missing).toContain("Yesterday");
  });

  it("threads overlapping social conversations once in the inbox and on public posts", async () => {
    const now = "2026-12-01T09:00:00Z";
    for (const kind of ["post", "reply"]) {
      await h.executeDb(
        `INSERT INTO posts (id, kind, slug, url_path, markdown, html, published_at, updated_at)
         VALUES (?, ?, ?, ?, 'Body', '<p>Body</p>', ?, ?)`,
        [kind, kind, kind, `/${kind}/`, now, now]
      );
    }
    for (const provider of ["bluesky", "mastodon", "pixelfed", "activitypub", "flickr"]) {
      const base = `https://social.example/${provider}/`;
      for (const [target, key, parent, status] of [
        ["reply", "middle", null, "approved"],
        ["post", "first", null, "approved"],
        ["post", "middle", "first", "approved"],
        ["reply", "last", "middle", "approved"],
        ["reply", "hidden", "middle", "rejected"],
      ] as const) {
        await h.executeDb(
          `INSERT INTO webmentions (id, post_id, source_url, target_url, parent_source_url, source_provider,
            content_text, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'reply', ?, ?, ?)`,
          [provider + target + key, target, base + key, `https://example.test/${target}/`,
            parent && base + parent, provider, provider + "-" + key, status, now, now]
        );
      }
    }
    await h.executeDb(`UPDATE posts SET meta_json = '{"inReplyTo":"https://social.example/mastodon/first"}' WHERE id = 'reply'`);
    await h.executeDb(`UPDATE webmentions SET parent_source_url = 'https://social.example/owner/status' WHERE id = 'mastodonpostmiddle'`);
    const cookie = await h.createSessionCookie();
    const inbox = await (await h.request("/admin/replies", { headers: { cookie } })).text();
    const page = await (await h.request("/post/")).text();
    for (const provider of ["bluesky", "mastodon", "pixelfed", "activitypub", "flickr"]) {
      for (const html of [inbox, page]) {
        expect(html.split(provider + "-middle").length).toBe(2);
        expect(html).toContain(provider + "-first");
        expect(html).toContain(provider + "-last");
        expect(html.indexOf(provider + "-first"), provider + (html === page ? " page" : " inbox")).toBeLessThan(html.indexOf(provider + "-middle"));
        expect(html.indexOf(provider + "-middle")).toBeLessThan(html.indexOf(provider + "-last"));
      }
      expect(page).not.toContain(provider + "-hidden");
    }
    expect(page).toContain('data-parent-url="https://social.example/mastodon/first"');
    await h.executeDb(`UPDATE posts SET meta_json = '{"privateReply":true}' WHERE id = 'reply'`);
    expect(await (await h.request("/post/")).text()).not.toContain("bluesky-last");
  });

  it("stores replies separately from posts/feeds, serves unlisted /replies/ permalinks and exports under content/replies/", async () => {
    // Create via Micropub with in-reply-to
    const mpRes = await h.request("/micropub", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: ["h-entry"],
        properties: {
          "in-reply-to": ["https://friend.example/essays/calm-web/"],
          content: ["Completely agree with this point."],
        },
      }),
    });
    expect(mpRes.status).toBe(201);
    const location = mpRes.headers.get("location")!;
    const replyPath = new URL(location).pathname;
    expect(replyPath).toMatch(/^\/replies\/.+\/$/);

    // Unlisted permalink renders microformats u-in-reply-to
    const replyHtml = await (await h.request(replyPath)).text();
    expect(replyHtml).toContain('class="u-in-reply-to"');
    expect(replyHtml).toContain("https://friend.example/essays/calm-web/");
    expect(replyHtml).toContain("Completely agree with this point.");

    // Excluded from homepage, RSS, JSON Feed and sitemap
    expect(await (await h.request("/")).text()).not.toContain("Completely agree with this point.");
    expect(await (await h.request("/feed.xml")).text()).not.toContain("Completely agree with this point.");
    expect(await (await h.request("/feed.json")).text()).not.toContain("Completely agree with this point.");
    expect(await (await h.request("/sitemap.xml")).text()).not.toContain(replyPath);

    // Private social-only reply stays 404 publicly
    const privRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: "https://bsky.app/profile/alice.bsky.social/post/3abc",
        markdown: "Private social reply.",
        privateReply: true,
      }),
    });
    const priv = (await privRes.json()) as { urlPath: string };
    expect((await h.request(priv.urlPath)).status).toBe(404);

    // Included in export under content/replies/
    const exp = (await (await h.request("/api/v1/export", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { files: { path: string; content: string }[] };
    const replyFiles = exp.files.filter((f) => f.path.startsWith("content/replies/"));
    expect(replyFiles.length).toBe(2);
    expect(replyFiles.some((f) => f.content.includes("in_reply_to:"))).toBe(true);

    // Visible in /admin/replies?tab=sent
    const sess = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
    const sentPage = await h.request("/admin/replies?tab=sent", { headers: { cookie } });
    expect(sentPage.status).toBe(200);
    expect(await sentPage.text()).toContain("Completely agree with this point.");
  });

  it("syndicates replies to Bluesky (threaded root/parent) and Mastodon (in_reply_to_id) and sends Webmentions", async () => {
    await h.setSecret("BLUESKY_APP_PASSWORD", "bsky-pass");
    await h.setSecret("MASTODON_ACCESS_TOKEN", "masto-tok");

    let bskyRecord: Record<string, unknown> | null = null;
    let mastoPayload: Record<string, unknown> | null = null;
    let wmSent: string | null = null;

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      // Bluesky login + handle resolution + target record + putRecord
      if (url === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:me", handle: "me.bsky.social", accessJwt: "jwt1" });
      }
      if (url.startsWith("https://bsky.social/xrpc/com.atproto.identity.resolveHandle?handle=alice.bsky.social")) {
        return Response.json({ did: "did:plc:alice" });
      }
      if (url.startsWith("https://bsky.social/xrpc/com.atproto.repo.getRecord")) {
        return Response.json({
          uri: "at://did:plc:alice/app.bsky.feed.post/3xyz",
          cid: "bafyparentcid",
          value: {
            reply: {
              root: { uri: "at://did:plc:root/app.bsky.feed.post/3root", cid: "bafyrootcid" },
            },
          },
        });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.repo.putRecord") {
        bskyRecord = (JSON.parse(String(init?.body)) as { record: Record<string, unknown> }).record;
        return Response.json({ uri: "at://did:plc:me/app.bsky.feed.post/3myreply", cid: "bafyreply" });
      }

      // Mastodon remote search + status creation
      if (url.startsWith("https://social.example.org/api/v2/search")) {
        return Response.json({ statuses: [{ id: "masto-parent-42" }] });
      }
      if (url === "https://social.example.org/api/v1/statuses") {
        mastoPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ id: "masto-reply-99", url: "https://social.example.org/@me/masto-reply-99" });
      }

      // Blog Webmention discovery + receive
      if (url === "https://friend.example/post/") {
        return new Response('<link rel="webmention" href="/wm">', { headers: { "content-type": "text/html" } });
      }
      if (url === "https://friend.example/wm") {
        wmSent = String(init?.body);
        return new Response(null, { status: 202 });
      }

      return new Response("Not Found", { status: 404 });
    });

    // Enable syndication + webmentions, WITHOUT embedded PDS or ActivityPub
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { syndication: true, webmentions: true, atprotoPds: false, activitypub: false },
        syndicationConfig: {
          targets: ["bluesky", "mastodon"],
          settings: { bluesky_handle: "me.bsky.social", mastodon_instance: "https://social.example.org" },
        },
      }),
    });

    // 1. Reply to Bluesky post
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: "https://bsky.app/profile/alice.bsky.social/post/3xyz",
        markdown: "Great thread!",
      }),
    });

    // 2. Reply to Mastodon/fediverse post
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: "https://remote.social.test/@bob/12345",
        markdown: "Nice photo!",
      }),
    });

    // 3. Reply to indie blog post (Webmention)
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: "https://friend.example/post/",
        syndicateTo: ["webmention"],
        markdown: "Loved reading this.",
      }),
    });

    const summary = await h.runScheduled();
    expect(summary.failedJobs).toBe(0);

    // Bluesky got threaded root + parent
    expect(bskyRecord).toMatchObject({
      text: "Great thread!",
      reply: {
        root: { uri: "at://did:plc:root/app.bsky.feed.post/3root", cid: "bafyrootcid" },
        parent: { uri: "at://did:plc:alice/app.bsky.feed.post/3xyz", cid: "bafyparentcid" },
      },
    });

    // Mastodon got in_reply_to_id resolved via /api/v2/search
    expect(mastoPayload).toMatchObject({
      status: "Nice photo!",
      in_reply_to_id: "masto-parent-42",
    });

    // Webmention was delivered to friend.example/wm
    expect(wmSent).toContain("target=https%3A%2F%2Ffriend.example%2Fpost%2F");
  });

  it("writes threaded app.bsky.feed.post replies to the embedded ATProto PDS without creating site.standard.document", async () => {
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("resolveHandle")) {
        return Response.json({ did: "did:plc:alice" });
      }
      if (url.includes("getRecord")) {
        return Response.json({
          uri: "at://did:plc:alice/app.bsky.feed.post/3abc",
          cid: "bafyalicecid",
          value: {},
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { atprotoPds: true },
        pdsConfig: { handle: "example.test", relayUrl: "", publishBskyPost: true, publishStandardDocument: true },
      }),
    });

    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: "https://bsky.app/profile/alice.bsky.social/post/3abc",
        markdown: "Replying from my own PDS!",
      }),
    });

    const bsky = (await (await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=app.bsky.feed.post"
    )).json()) as {
      records: { value: { text: string; reply?: { parent: { uri: string; cid: string } } } }[];
    };
    expect(bsky.records.length).toBe(1);
    expect(bsky.records[0]?.value.text).toBe("Replying from my own PDS!");
    expect(bsky.records[0]?.value.reply?.parent).toEqual({
      uri: "at://did:plc:alice/app.bsky.feed.post/3abc",
      cid: "bafyalicecid",
    });

    const docs = (await (await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=site.standard.document"
    )).json()) as { records: unknown[] };
    expect(docs.records.length).toBe(0);
  });

  it("retries an embedded PDS reply whose parent can't be loaded instead of posting it outside its thread", async () => {
    let parentUp = false;
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("getRecord")) {
        if (!parentUp) return new Response("unavailable", { status: 503 });
        return Response.json({ uri: "at://did:plc:alice/app.bsky.feed.post/3abc", cid: "bafyalicecid", value: {} });
      }
      return new Response("Not Found", { status: 404 });
    });
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { atprotoPds: true }, pdsConfig: { handle: "example.test", relayUrl: "" } }),
    });
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: "https://bsky.app/profile/did:plc:alice/post/3abc",
        markdown: "Worth the wait.",
      }),
    });

    const list = async () =>
      ((await (await h.request(
        "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=app.bsky.feed.post"
      )).json()) as { records: { value: { reply?: { parent: { cid: string } } } }[] }).records;
    expect(await list()).toHaveLength(0);

    parentUp = true;
    await h.runScheduled();
    const records = await list();
    expect(records).toHaveLength(1);
    expect(records[0]?.value.reply?.parent.cid).toBe("bafyalicecid");
  });

  it("syncs incoming replies from Mastodon and Bluesky on syndicated posts and exposes /syndication.json", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { syndication: true },
        syndicationConfig: {
          targets: ["mastodon", "bluesky"],
          settings: { mastodon_instance: "https://social.example.org" },
        },
      }),
    });

    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Syndicated Post",
        markdown: "Read this!",
        syndication: {
          mastodon: {
            status: "published",
            id: "112233",
            url: "https://social.example.org/@writer/112233",
          },
          bluesky: {
            status: "published",
            id: "at://did:plc:writer/app.bsky.feed.post/3post1",
            url: "https://bsky.app/profile/writer.example.net/post/3post1",
          },
        },
      }),
    });
    const post = (await postRes.json()) as { id: string; urlPath: string };

    // Verify /syndication.json manifest matches v2/Inkstead format
    const manifestRes = await h.request("/syndication.json");
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as {
      version: number;
      posts: { path: string; syndication: { mastodon?: { id: string }; bluesky?: { uri: string } } }[];
    };
    expect(manifest.version).toBe(1);
    expect(manifest.posts[0]?.path).toBe(post.urlPath);
    expect(manifest.posts[0]?.syndication.mastodon?.id).toBe("112233");
    expect(manifest.posts[0]?.syndication.bluesky?.uri).toBe("at://did:plc:writer/app.bsky.feed.post/3post1");

    // Mock Mastodon /context and Bluesky getPostThread responses
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://social.example.org/api/v1/statuses/112233/context") {
        return Response.json({
          descendants: [
            {
              id: "901",
              url: "https://social.example.org/@writer/901",
              content: "<p>My own follow-up</p>",
              created_at: "2026-12-01T10:00:00Z",
              account: { acct: "writer", username: "writer", display_name: "Writer", url: "https://social.example.org/@writer" },
            },
            {
              id: "902",
              url: "https://community.example.org/@sam/902",
              content: "<p>Loved this from Mastodon!</p>",
              created_at: "2026-12-01T10:05:00Z",
              account: { acct: "sam@community.example.org", username: "sam", display_name: "Sam", url: "https://community.example.org/@sam" },
            },
          ],
        });
      }
      if (url.startsWith("https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread")) {
        return Response.json({
          thread: {
            post: { author: { did: "did:plc:writer" } },
            replies: [
              {
                post: {
                  uri: "at://did:plc:maya/app.bsky.feed.post/3r1",
                  author: { did: "did:plc:maya", handle: "maya.bsky.social", displayName: "Maya" },
                  record: { text: "Great read from Bluesky!", createdAt: "2026-12-01T11:00:00Z" },
                },
                replies: [{
                  post: {
                    uri: "at://did:plc:writer/app.bsky.feed.post/author",
                    author: { did: "did:plc:writer", handle: "writer.example.net" },
                    record: { text: "My answer" },
                  },
                  replies: [{ post: {
                    uri: "at://did:plc:maya/app.bsky.feed.post/thanks",
                    author: { did: "did:plc:maya", handle: "maya.bsky.social" },
                    record: { text: "Thanks!" },
                  } }],
                }],
              },
            ],
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const syncRes = await h.request("/api/v1/replies/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(syncRes.status).toBe(200);
    const synced = (await syncRes.json()) as { checkedPosts: number; syncedReplies: number };
    expect(synced.checkedPosts).toBe(1);
    expect(synced.syncedReplies).toBe(3);
    const readInbox = async (query: string) => {
      const res = await h.request("/api/v1/webmentions" + query, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      return (await res.json() as { items: Array<{ isOwnReply?: boolean; sourceUrl: string; parentSourceUrl: string; contentText: string }> }).items;
    };
    const inbox = await readInbox("?includeAuthor=1");
    const answer = inbox.find(row => row.contentText === "My answer");
    expect(answer?.isOwnReply).toBe(true);
    expect(answer?.parentSourceUrl).toBe(inbox.find(row => row.contentText === "Great read from Bluesky!")?.sourceUrl);
    expect(inbox.find(row => row.contentText === "Thanks!")?.parentSourceUrl).toBe(answer?.sourceUrl);
    expect(inbox.find(row => row.contentText === "My own follow-up")?.isOwnReply).toBe(true);
    expect(await readInbox("")).toHaveLength(3);

    // Both Mastodon and Bluesky replies now render on the post page (and owner's own thread post was skipped)
    const postHtml = await (await h.request(post.urlPath)).text();
    expect(postHtml).toContain("Loved this from Mastodon!");
    expect(postHtml).toContain("Great read from Bluesky!");
    expect(postHtml).not.toContain("My own follow-up");

    // Simulate upgrading a site with a conversation outside the 30 newest posts.
    await h.executeDb("DELETE FROM kv_store WHERE key LIKE 'reply-context:%'", []);
    await h.executeDb(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 30)
       INSERT INTO posts (id, kind, status, slug, url_path, markdown, html, published_at, updated_at)
       SELECT 'new-'||i, 'post', 'published', 'new-'||i, '/new-'||i||'/', '', '',
              '2099-01-01T00:00:00Z', '2099-01-01T00:00:00Z' FROM n`, []
    );
    const backfill = await h.request("/api/v1/replies/sync", {
      method: "POST", headers: { authorization: `Bearer ${token}` },
    });
    expect(await backfill.json()).toMatchObject({ syncedReplies: 0, prunedReplies: 0 });
    expect((await readInbox("?includeAuthor=1")).filter(item => item.isOwnReply)).toHaveLength(2);
    expect(await readInbox("")).toHaveLength(3);
  });

  it("extracts Flickr photo IDs and serves GET /api/v1/flickr/comments when Flickr is connected", async () => {
    expect(extractFlickrPhotoId("53901234567")).toBe("53901234567");
    expect(extractFlickrPhotoId("https://www.flickr.com/photos/writer/53901234567/in/dateposted-public/")).toBe("53901234567");
    expect(extractFlickrPhotoId("https://www.flickr.com/photo.gne?id=53901234567")).toBe("53901234567");
    expect(extractFlickrPhotoId("https://m.flickr.com/#/photos/writer/53901234567/")).toBe("53901234567");
    expect(extractFlickrPhotoId("https://flic.kr/p/2q84V9t")).toBe("53901234567");
    expect(extractFlickrPhotoId("https://example.com/photos/writer/53901234567")).toBeNull();

    // Unconfigured Flickr returns 400
    const unconfigured = await h.request(
      "/api/v1/flickr/comments?url=https%3A%2F%2Fwww.flickr.com%2Fphotos%2Fwriter%2F53901234567%2F",
      { headers: { authorization: `Bearer ${token}` } }
    );
    expect(unconfigured.status).toBe(400);

    // Configure Flickr credentials
    await h.setSecret("FLICKR_CONSUMER_KEY", "flickr-key-123");
    await h.setSecret("FLICKR_CONSUMER_SECRET", "flickr-secret-123");
    await h.setSecret("FLICKR_ACCESS_TOKEN", "flickr-tok-123");
    await h.setSecret("FLICKR_ACCESS_TOKEN_SECRET", "flickr-tok-secret-123");

    let flickrRequestedUrl = "";
    let flickrCommentPostBody = "";
    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("method=flickr.photos.comments.getList")) {
        flickrRequestedUrl = url;
        return Response.json({
          stat: "ok",
          comments: {
            comment: [
              {
                id: "72157720001",
                author: "12345678@N01",
                authorname: "claire_photo",
                realname: "Claire",
                iconserver: "65535",
                iconfarm: 66,
                datecreate: "1764600000",
                permalink: "https://www.flickr.com/photos/writer/53901234567/#comment72157720001",
                _content: "Lovely morning light on the water!",
              },
            ],
          },
        });
      }
      if (url.startsWith("https://api.flickr.com/services/rest") && init?.method === "POST") {
        flickrCommentPostBody = String(init.body ?? "");
        return Response.json({ stat: "ok", comment: { id: "72157720099" } });
      }
      return new Response("Not Found", { status: 404 });
    });

    // Invalid URL returns 400
    const badRes = await h.request("/api/v1/flickr/comments?url=https%3A%2F%2Fexample.com%2Fpost", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(badRes.status).toBe(400);

    // Valid flic.kr short URL returns normalized comments
    const okRes = await h.request("/api/v1/flickr/comments?url=https%3A%2F%2Fflic.kr%2Fp%2F2q84V9t", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(okRes.status).toBe(200);
    expect(flickrRequestedUrl).toContain("api_key=flickr-key-123");
    expect(flickrRequestedUrl).toContain("photo_id=53901234567");
    const body = (await okRes.json()) as {
      photoId: string;
      comments: {
        id: string;
        authorName: string;
        authorHandle: string | null;
        authorPhoto: string | null;
        text: string;
        permalink: string;
      }[];
    };
    expect(body.photoId).toBe("53901234567");
    expect(body.comments).toHaveLength(1);
    expect(body.comments[0]).toMatchObject({
      id: "72157720001",
      authorName: "Claire",
      authorHandle: "claire_photo",
      authorPhoto: "https://farm66.staticflickr.com/65535/buddyicons/12345678%40N01.jpg",
      text: "Lovely morning light on the water!",
      permalink: "https://www.flickr.com/photos/writer/53901234567/#comment72157720001",
    });

    // Outbound reply to flic.kr short URL syndicates via flickr.photos.comments.addComment
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { syndication: true },
        syndicationConfig: { targets: ["flickr"], settings: {} },
      }),
    });
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: "https://flic.kr/p/2q84V9t",
        syndicateTo: ["flickr"],
        markdown: "Thank you!",
      }),
    });
    const summary = await h.runScheduled();
    expect(summary.failedJobs).toBe(0);
    expect(flickrCommentPostBody).toContain("method=flickr.photos.comments.addComment");
    expect(flickrCommentPostBody).toContain("photo_id=53901234567");
    expect(flickrCommentPostBody).toContain("comment_text=Thank+you%21");
  });

  it("exposes Atmosphere PDS + migrated Bluesky URIs and /_sumi/comments.js in default themes", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { atprotoPds: true, activitypub: true },
        pdsConfig: { handle: "writer.example.test", relayUrl: "", publishBskyPost: true, publishStandardDocument: true },
        activitypubConfig: { handle: "writer" },
      }),
    });

    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Migrated Post",
        markdown: "Originally syndicated to Bluesky, now also on our PDS.",
        syndication: {
          bluesky: {
            status: "published",
            id: "at://did:plc:oldbsky/app.bsky.feed.post/3legacy99",
            url: "https://bsky.app/profile/old.bsky.social/post/3legacy99",
          },
        },
      }),
    });
    expect(postRes.status).toBe(201);
    const post = (await postRes.json()) as { id: string; urlPath: string };

    // Built-in replies script is served (at both /_sumi/replies.js and legacy /_sumi/comments.js)
    const scriptRes = await h.request("/_sumi/replies.js");
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get("content-type")).toContain("javascript");
    const legacyScriptRes = await h.request("/_sumi/comments.js");
    expect(legacyScriptRes.status).toBe(200);

    // Default theme renders data-sumi-comments with BOTH PDS Atmosphere URI and pre-migration Bluesky URI,
    // omits legacy Bluesky/Atmosphere from visible "Also on" when PDS is active, and server-renders reply prompt
    const html = await (await h.request(post.urlPath)).text();
    expect(html).toContain("/_sumi/replies.js");
    expect(html).toContain('class="u-syndication" rel="syndication"');
    expect(html).not.toContain('<aside class="syndication">');
    expect(html).toContain("No replies yet. Reply on ");
    expect(html).toContain('data-reply-kind="fediverse"');
    expect(html).toContain('data-reply-kind="microblog"');
    expect(html).toContain('data-reply-kind="bluesky"');
    expect(html).toContain("Atmosphere");

    const attrMatch = /data-sumi-comments="([^"]+)"/.exec(html);
    expect(attrMatch?.[1]).toBeTruthy();
    const decoded = attrMatch![1]!
      .replace(/&#34;|&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
    const sources = JSON.parse(decoded) as {
      bluesky?: { label?: string; uri?: string; uris?: string[]; url?: string };
      fediverse?: { handle?: string; label?: string };
    };
    expect(sources.bluesky?.label).toBe("Atmosphere");
    expect(sources.bluesky?.uri).toMatch(/^at:\/\/did:web:example\.test\/app\.bsky\.feed\.post\//);
    expect(sources.bluesky?.uris).toHaveLength(2);
    expect(sources.bluesky?.uris).toContain("at://did:plc:oldbsky/app.bsky.feed.post/3legacy99");
    expect(sources.fediverse?.handle).toBe("@writer@example.test");
  });

  it("caches public Flickr comments in kv_store, marks author comments and serves stale on upstream errors", async () => {
    await h.setSecret("FLICKR_CONSUMER_KEY", "flickr-key-cache");
    await h.setSecret("FLICKR_CONSUMER_SECRET", "flickr-secret-cache");
    await h.setSecret("FLICKR_ACCESS_TOKEN", "flickr-tok-cache");
    await h.setSecret("FLICKR_ACCESS_TOKEN_SECRET", "flickr-tok-secret-cache");
    await h.setSecret("FLICKR_USER_NSID", "99999999@N00");

    const flickrPostRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Harbour Dusk",
        markdown: "Taken at dusk.",
        syndication: {
          flickr: {
            status: "published",
            id: "53901234567",
            url: "https://www.flickr.com/photos/writer/53901234567/",
          },
        },
      }),
    });
    const flickrPost = (await flickrPostRes.json()) as { id: string; urlPath: string };

    const plainPostRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Plain Post", markdown: "No Flickr here." }),
    });
    const plainPost = (await plainPostRes.json()) as { id: string };

    // Non-Flickr and unknown posts return 404 (not an open proxy)
    expect((await h.request(`/_sumi/comments/flickr/${plainPost.id}`)).status).toBe(404);
    expect((await h.request("/_sumi/comments/flickr/nonexistent-id")).status).toBe(404);

    // Post HTML exposes the cached Flickr comments endpoint
    const html = await (await h.request(flickrPost.urlPath)).text();
    expect(html).toContain(`/_sumi/comments/flickr/${flickrPost.id}`);

    let flickrCalls = 0;
    let shouldFail = false;
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("method=flickr.photos.comments.getList")) {
        flickrCalls += 1;
        if (shouldFail) return new Response("Upstream error", { status: 503 });
        return Response.json({
          stat: "ok",
          comments: {
            comment: [
              {
                id: "c1",
                author: "12345678@N01",
                authorname: "alice",
                realname: "Alice",
                datecreate: "1764600000",
                permalink: "https://www.flickr.com/photos/writer/53901234567/#comment-c1",
                _content: "Beautiful colours!",
              },
              {
                id: "c2",
                author: "99999999@N00",
                authorname: "writer",
                realname: "Writer",
                datecreate: "1764603600",
                permalink: "https://www.flickr.com/photos/writer/53901234567/#comment-c2",
                _content: "Thank you!",
              },
            ],
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    // First request hits Flickr once and populates cache
    const first = await h.request(`/_sumi/comments/flickr/${flickrPost.id}`);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-sumi-cache")).toBe("MISS");
    const firstBody = (await first.json()) as {
      photoId: string;
      cached: boolean;
      comments: Array<{ id: string; authorName: string; isAuthor: boolean; text: string }>;
    };
    expect(flickrCalls).toBe(1);
    expect(firstBody.cached).toBe(false);
    expect(firstBody.comments).toHaveLength(2);
    expect(firstBody.comments[0]).toMatchObject({ id: "c1", authorName: "Alice", isAuthor: false });
    expect(firstBody.comments[1]).toMatchObject({ id: "c2", authorName: "Writer", isAuthor: true });

    // Second request is served entirely from cache (zero additional Flickr API calls)
    const second = await h.request(`/_sumi/comments/flickr/${flickrPost.id}`);
    expect(second.status).toBe(200);
    expect(second.headers.get("x-sumi-cache")).toBe("HIT");
    const secondBody = (await second.json()) as { cached: boolean; comments: unknown[] };
    expect(secondBody.cached).toBe(true);
    expect(secondBody.comments).toHaveLength(2);
    expect(flickrCalls).toBe(1);

    // Expire cache and simulate Flickr outage: serves stale comments + backs off for 5 minutes
    const expired = JSON.stringify({
      photoId: "53901234567",
      fetchedAt: Date.now() - 3600_000,
      nextRefreshAt: Date.now() - 1000,
      comments: firstBody.comments,
    });
    await h.executeDb("UPDATE kv_store SET value = ? WHERE key = ?", [expired, "comments:flickr:53901234567"]);

    shouldFail = true;
    const staleRes = await h.request(`/_sumi/comments/flickr/${flickrPost.id}`);
    expect(staleRes.status).toBe(200);
    const staleBody = (await staleRes.json()) as { comments: Array<{ id: string }> };
    expect(staleBody.comments).toHaveLength(2);
    expect(flickrCalls).toBe(2);

    // Immediately retrying during error cooldown hits cache without hammering Flickr
    const cooldownRes = await h.request(`/_sumi/comments/flickr/${flickrPost.id}`);
    expect(cooldownRes.status).toBe(200);
    expect(cooldownRes.headers.get("x-sumi-cache")).toBe("HIT");
    expect(flickrCalls).toBe(2);
  });

  it("propagates post deletions to embedded PDS, ActivityPub followers and syndicated providers", async () => {
    await h.setSecret("MASTODON_ACCESS_TOKEN", "masto-del-tok");
    await h.setSecret("BLUESKY_APP_PASSWORD", "bsky-del-pass");
    await h.setSecret("FLICKR_CONSUMER_KEY", "flickr-del-key");
    await h.setSecret("FLICKR_CONSUMER_SECRET", "flickr-del-secret");
    await h.setSecret("FLICKR_ACCESS_TOKEN", "flickr-del-tok");
    await h.setSecret("FLICKR_ACCESS_TOKEN_SECRET", "flickr-del-tok-secret");

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { atprotoPds: true, activitypub: true, syndication: true },
        pdsConfig: { handle: "writer.example.test", relayUrl: "", publishBskyPost: true, publishStandardDocument: true },
        activitypubConfig: { handle: "writer" },
        syndicationConfig: {
          targets: ["flickr"],
          settings: {
            mastodon_instance: "https://social.example.org",
            bluesky_handle: "writer.bsky.social",
          },
        },
      }),
    });

    // Seed an ActivityPub follower so Create and Delete activities are sent
    await h.executeDb(
      `INSERT INTO activitypub_followers (actor_uri, inbox_uri, shared_inbox_uri, handle, accepted_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        "https://remote.social.test/users/alice",
        "https://93.184.216.34/users/alice/inbox",
        "https://93.184.216.34/inbox",
        "@alice@remote.social.test",
        new Date().toISOString(),
      ]
    );

    const apDelivered: Array<{ type?: string; object?: unknown }> = [];
    let mastodonDeletedUrl = "";
    let bskyDeletePayload: Record<string, unknown> | null = null;
    let flickrDeleteBody = "";

    const mockDelivery: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");

      if (url === "https://93.184.216.34/inbox" || url === "https://93.184.216.34/users/alice/inbox") {
        const rawBody =
          typeof init?.body === "string"
            ? init.body
            : input instanceof Request
              ? await input.clone().text()
              : "";
        if (rawBody) {
          try {
            apDelivered.push(JSON.parse(rawBody) as { type?: string; object?: unknown });
          } catch {
            // ignore
          }
        }
        return new Response(null, { status: 202 });
      }
      if (url === "https://social.example.org/api/v1/statuses/555666" && method === "DELETE") {
        mastodonDeletedUrl = url;
        return Response.json({ id: "555666" });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:oldbsky", handle: "writer.bsky.social", accessJwt: "del-jwt" });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.repo.deleteRecord") {
        bskyDeletePayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({});
      }
      if (url.startsWith("https://api.flickr.com/services/rest") && method === "POST") {
        flickrDeleteBody = String(init?.body ?? "");
        return Response.json({ stat: "ok" });
      }
      return new Response("Not Found", { status: 404 });
    };
    // Fedify uses global fetch and validates DNS before dispatch. Use the
    // same mocked literal inbox as the follow delivery tests.
    vi.stubGlobal("fetch", mockDelivery);
    await h.setMockFetch(mockDelivery);

    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Temporary Essay",
        markdown: "This post will be deleted everywhere.",
        syndication: {
          mastodon: { status: "published", id: "555666", url: "https://social.example.org/@writer/555666" },
          bluesky: {
            status: "published",
            id: "at://did:plc:oldbsky/app.bsky.feed.post/3delme",
            url: "https://bsky.app/profile/writer.bsky.social/post/3delme",
          },
          flickr: { status: "published", id: "53909998888", url: "https://www.flickr.com/photo.gne?id=53909998888" },
        },
      }),
    });
    expect(postRes.status).toBe(201);
    const post = (await postRes.json()) as { id: string };

    // Confirm PDS records exist before deletion
    const bskyBefore = (await (await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=app.bsky.feed.post"
    )).json()) as { records: unknown[] };
    const docsBefore = (await (await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=site.standard.document"
    )).json()) as { records: unknown[] };
    expect(bskyBefore.records).toHaveLength(1);
    expect(docsBefore.records).toHaveLength(1);

    // Flush publish jobs first, then delete the post
    await h.runScheduled();

    const delRes = await h.request(`/api/v1/posts/${post.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(204);

    // Confirm an ActivityPub Delete(Tombstone) task was queued for followers before flushing
    const queuedApJobs = await h.queryDb<{ payload_json: string }>(
      "SELECT payload_json FROM jobs WHERE type = 'activitypub:task' AND status = 'pending'"
    );
    const hasDeleteTask = queuedApJobs.some((row) => {
      try {
        const parsed = JSON.parse(row.payload_json) as { message?: { activity?: Record<string, unknown> } };
        const act = parsed.message?.activity;
        return (
          act?.type === "Delete" &&
          typeof act.object === "object" &&
          act.object !== null &&
          (act.object as { type?: string; id?: string }).type === "Tombstone" &&
          (act.object as { id?: string }).id === `https://example.test/users/writer/notes/${post.id}`
        );
      } catch {
        return false;
      }
    });
    expect(hasDeleteTask).toBe(true);

    // Flush deletion jobs (syndication deletions + AP queue)
    await h.runScheduled();

    // 1. Embedded ATProto PDS records removed
    const bskyAfter = (await (await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=app.bsky.feed.post"
    )).json()) as { records: unknown[] };
    const docsAfter = (await (await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=site.standard.document"
    )).json()) as { records: unknown[] };
    expect(bskyAfter.records).toHaveLength(0);
    expect(docsAfter.records).toHaveLength(0);

    // 2. activitypub_objects row cleaned up and Note endpoint returns 404
    const apObj = await h.firstDb("SELECT * FROM activitypub_objects WHERE post_id = ?", [post.id]);
    expect(apObj).toBeNull();
    const deletedNoteRes = await h.request(`/users/writer/notes/${post.id}`, {
      headers: { accept: "application/activity+json" },
    });
    expect(deletedNoteRes.status).toBe(404);

    // 3. Syndication providers received deletions
    expect(mastodonDeletedUrl).toBe("https://social.example.org/api/v1/statuses/555666");
    expect(bskyDeletePayload).toEqual({
      repo: "did:plc:oldbsky",
      collection: "app.bsky.feed.post",
      rkey: "3delme",
    });
    expect(flickrDeleteBody).toContain("method=flickr.photos.delete");
    expect(flickrDeleteBody).toContain("photo_id=53909998888");
  });

  it("caches threaded replies locally, renders them threaded in HTML, prunes only on clean 200 and preserves on outage", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { syndication: true, webmentions: true },
        syndicationConfig: {
          targets: ["mastodon", "bluesky"],
          settings: { mastodon_instance: "https://social.example.org" },
        },
      }),
    });

    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Threaded Cache Test",
        markdown: "Testing cached threaded replies.",
        syndication: {
          mastodon: {
            status: "published",
            id: "777001",
            url: "https://social.example.org/@writer/777001",
          },
          bluesky: {
            status: "published",
            id: "at://did:plc:writer/app.bsky.feed.post/3cache1",
            url: "https://bsky.app/profile/writer.example.net/post/3cache1",
          },
        },
      }),
    });
    const post = (await postRes.json()) as { id: string; urlPath: string };
    const canonicalUrl = `https://example.test${post.urlPath}`;

    // Insert a native/manual webmention (source_provider IS NULL) that must NEVER be pruned
    await h.executeDb(
      `INSERT INTO webmentions (id, post_id, source_url, target_url, author_name, content_text, kind, status, published_at, created_at, updated_at)
       VALUES ('wm-organic-1', ?, 'https://indie.example/reply-1', ?, 'Indie Friend', 'Organic webmention stays forever', 'reply', 'approved', '2026-12-01T09:00:00Z', '2026-12-01T09:00:00Z', '2026-12-01T09:00:00Z')`,
      [post.id, canonicalUrl]
    );

    // First sync: Mastodon returns a parent reply + nested child reply; Bluesky returns parent + nested child
    let mode: "initial" | "outage" | "deleted" = "initial";
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (mode === "outage") {
        return new Response("Service Unavailable", { status: 503 });
      }
      if (url === "https://social.example.org/api/v1/statuses/777001/context") {
        const descendants =
          mode === "initial"
            ? [
                {
                  id: "m1",
                  in_reply_to_id: "777001",
                  url: "https://community.example.org/@alice/m1",
                  content: "<p>Root Mastodon reply</p>",
                  created_at: "2026-12-01T10:00:00Z",
                  account: {
                    acct: "alice@community.example.org",
                    username: "alice",
                    display_name: "Alice",
                    url: "https://community.example.org/@alice",
                    avatar: "https://community.example.org/avatars/alice.png",
                  },
                },
                {
                  id: "m2",
                  in_reply_to_id: "m1",
                  url: "https://town.example.org/@bob/m2",
                  content: "<p>Nested Mastodon reply</p>",
                  created_at: "2026-12-01T10:05:00Z",
                  account: {
                    acct: "bob@town.example.org",
                    username: "bob",
                    display_name: "Bob",
                    url: "https://town.example.org/@bob",
                  },
                },
              ]
            : [
                // m2 was deleted upstream on Mastodon
                {
                  id: "m1",
                  in_reply_to_id: "777001",
                  url: "https://community.example.org/@alice/m1",
                  content: "<p>Root Mastodon reply</p>",
                  created_at: "2026-12-01T10:00:00Z",
                  account: {
                    acct: "alice@community.example.org",
                    username: "alice",
                    display_name: "Alice",
                    url: "https://community.example.org/@alice",
                    avatar: "https://community.example.org/avatars/alice.png",
                  },
                },
              ];
        return Response.json({ descendants });
      }
      if (url.startsWith("https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread")) {
        const replies =
          mode === "initial"
            ? [
                {
                  post: {
                    uri: "at://did:plc:carol/app.bsky.feed.post/3b1",
                    author: { did: "did:plc:carol", handle: "carol.bsky.social", displayName: "Carol" },
                    record: { text: "Root Bluesky reply", createdAt: "2026-12-01T11:00:00Z" },
                  },
                  replies: [
                    {
                      post: {
                        uri: "at://did:plc:dan/app.bsky.feed.post/3b2",
                        author: { did: "did:plc:dan", handle: "dan.bsky.social", displayName: "Dan" },
                        record: { text: "Nested Bluesky reply", createdAt: "2026-12-01T11:05:00Z" },
                      },
                      replies: [],
                    },
                  ],
                },
              ]
            : [];
        return Response.json({
          thread: {
            post: { author: { did: "did:plc:writer" } },
            replies,
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    // Scheduled run should execute replies sync once and throttle immediately afterwards
    const firstTick = await h.runScheduled();
    expect(firstTick.repliesSync?.ran).toBe(true);
    expect(firstTick.repliesSync?.syncedReplies).toBe(4);
    expect(firstTick.repliesSync?.prunedReplies).toBe(0);

    const secondTick = await h.runScheduled();
    expect(secondTick.repliesSync?.ran).toBe(false);

    // Server-rendered HTML should render parent and nested child with depth/tone/data-parent-url
    const html = await (await h.request(post.urlPath)).text();
    expect(html).toContain("Root Mastodon reply");
    expect(html).toContain("Nested Mastodon reply");
    expect(html).toContain('data-parent-url="https://community.example.org/@alice/m1"');
    expect(html).toContain("comment-depth-1 comment-tone-1");
    expect(html).toContain('onerror="this.hidden=true"');
    expect(html).toContain("Root Bluesky reply");
    expect(html).toContain("Nested Bluesky reply");
    expect(html).toContain('data-parent-url="https://bsky.app/profile/carol.bsky.social/post/3b1"');
    // Parent appears before child in rendered HTML
    expect(html.indexOf("Root Mastodon reply")).toBeLessThan(html.indexOf("Nested Mastodon reply"));
    expect(html.indexOf("Root Bluesky reply")).toBeLessThan(html.indexOf("Nested Bluesky reply"));

    // Outage (503): manual sync must NOT prune any cached replies
    mode = "outage";
    const outageRes = await h.request("/api/v1/replies/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(outageRes.status).toBe(200);
    const outageSummary = (await outageRes.json()) as { prunedReplies: number };
    expect(outageSummary.prunedReplies).toBe(0);
    const afterOutageHtml = await (await h.request(post.urlPath)).text();
    expect(afterOutageHtml).toContain("Nested Mastodon reply");
    expect(afterOutageHtml).toContain("Root Bluesky reply");
    expect(afterOutageHtml).toContain("Organic webmention stays forever");

    // Clean 200 with deletions: prunes deleted synced replies without touching organic webmentions
    mode = "deleted";
    const deleteRes = await h.request("/api/v1/replies/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(deleteRes.status).toBe(200);
    const deleteSummary = (await deleteRes.json()) as { prunedReplies: number };
    expect(deleteSummary.prunedReplies).toBe(3);
    const afterDeleteHtml = await (await h.request(post.urlPath)).text();
    expect(afterDeleteHtml).toContain("Root Mastodon reply");
    expect(afterDeleteHtml).not.toContain("Nested Mastodon reply");
    expect(afterDeleteHtml).not.toContain("Root Bluesky reply");
    expect(afterDeleteHtml).not.toContain("Nested Bluesky reply");
    expect(afterDeleteHtml).toContain("Organic webmention stays forever");
  });

  it("emits embedded PDS Bluesky URL ahead of legacy Bluesky syndication in HTML and /syndication.json", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { atprotoPds: true, syndication: true },
        pdsConfig: { handle: "example.test", relayUrl: "", publishBskyPost: true },
        syndicationConfig: { targets: [] },
      }),
    });

    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "PDS Priority Post",
        markdown: "Live PDS post with legacy Bluesky syndication.",
        syndication: {
          bluesky: {
            status: "published",
            id: "at://did:plc:oldbsky/app.bsky.feed.post/3legacy",
            url: "https://bsky.app/profile/old.bsky.social/post/3legacy",
          },
        },
      }),
    });
    expect(postRes.status).toBe(201);
    const post = (await postRes.json()) as { urlPath: string };

    const html = await (await h.request(post.urlPath)).text();
    const pdsIdx = html.indexOf("https://bsky.app/profile/example.test/post/");
    const legacyIdx = html.indexOf("https://bsky.app/profile/old.bsky.social/post/3legacy");
    expect(pdsIdx).toBeGreaterThan(-1);
    expect(legacyIdx).toBeGreaterThan(-1);
    expect(pdsIdx).toBeLessThan(legacyIdx);

    const manifest = (await (await h.request("/syndication.json")).json()) as {
      posts: { path: string; syndication: { bluesky?: { url?: string } } }[];
    };
    const item = manifest.posts.find((p) => p.path === post.urlPath);
    expect(item?.syndication.bluesky?.url).toContain("https://bsky.app/profile/example.test/post/");
  });

  it("syncs follow-up replies to outbound replies (PDS and Mastodon), renders them on /replies/ and resolves nested AP replies", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { atprotoPds: true, syndication: true, activitypub: true },
        pdsConfig: { handle: "example.test", relayUrl: "", publishBskyPost: true },
        syndicationConfig: {
          targets: ["mastodon"],
          settings: { mastodon_instance: "https://social.example.org" },
        },
      }),
    });

    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("resolveHandle")) {
        return Response.json({ did: "did:plc:friend" });
      }
      if (url.includes("getRecord")) {
        return Response.json({
          uri: "at://did:plc:friend/app.bsky.feed.post/3orig",
          cid: "bafyorig",
          value: {},
        });
      }
      if (url.startsWith("https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread")) {
        return Response.json({
          thread: {
            post: { author: { did: "did:web:example.test" } },
            replies: [
              {
                post: {
                  uri: "at://did:plc:friend/app.bsky.feed.post/3followup",
                  author: { did: "did:plc:friend", handle: "friend.bsky.social", displayName: "Friend" },
                  record: { text: "Thanks for replying to my post!", createdAt: "2026-12-02T12:00:00Z" },
                },
                replies: [],
              },
            ],
          },
        });
      }
      if (url === "https://social.example.org/api/v1/statuses/888999/context") {
        return Response.json({
          descendants: [
            {
              id: "999001",
              in_reply_to_id: "888999",
              url: "https://community.example.org/@eva/999001",
              content: "<p>Good point on that thread!</p>",
              created_at: "2026-12-02T12:30:00Z",
              account: {
                acct: "eva@community.example.org",
                username: "eva",
                display_name: "Eva",
                url: "https://community.example.org/@eva",
              },
            },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    // Create an outbound reply targeting someone else's post, with a PDS record and Mastodon syndication
    const replyRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: "https://bsky.app/profile/friend.bsky.social/post/3orig",
        markdown: "Totally agree with your post!",
        syndication: {
          mastodon: {
            status: "published",
            id: "888999",
            url: "https://social.example.org/@writer/888999",
          },
        },
      }),
    });
    expect(replyRes.status).toBe(201);
    const reply = (await replyRes.json()) as { id: string; urlPath: string };

    // Sync should poll outbound replies too and store both follow-ups
    const syncRes = await h.request("/api/v1/replies/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(syncRes.status).toBe(200);
    const summary = (await syncRes.json()) as { checkedPosts: number; syncedReplies: number };
    expect(summary.checkedPosts).toBe(1);
    expect(summary.syncedReplies).toBe(2);

    // Public /replies/.../ permalink should render the incoming replies
    const replyPageHtml = await (await h.request(reply.urlPath)).text();
    expect(replyPageHtml).toContain("Thanks for replying to my post!");
    expect(replyPageHtml).toContain("Good point on that thread!");

    // Nested ActivityPub reply targeting Eva's Mastodon status URI (/users/eva/statuses/999001)
    // should resolve to our reply post with parentSourceUrl = Eva's stored URL
    const dbAdapter = {
      first: h.firstDb.bind(h),
      query: h.queryDb.bind(h),
      execute: async (sql: string, params?: unknown[]) => {
        await h.executeDb(sql, params);
        return { changes: 0 };
      },
      batch: async (statements: { sql: string; params?: unknown[] }[]) => {
        for (const stmt of statements) await h.executeDb(stmt.sql, stmt.params);
      },
      transaction: async <T>(fn: () => Promise<T>) => fn(),
    };
    const fakeRuntime = { db: dbAdapter } as unknown as SumiRuntime;
    const site = await getSiteSettings(dbAdapter, "https://example.test");
    const resolved = await resolveTargetPostFromUri(
      fakeRuntime,
      site,
      new URL("https://community.example.org/users/eva/statuses/999001")
    );
    expect(resolved).toEqual({
      postId: reply.id,
      targetUrl: `https://example.test${reply.urlPath}`,
      parentSourceUrl: "https://community.example.org/@eva/999001",
    });
  });
});
