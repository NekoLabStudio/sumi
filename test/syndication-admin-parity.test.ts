import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeBufferFreshness } from "../src/syndication/credentials.js";
import { createTestHarness, type TestHarness } from "./setup.js";

function extractCookie(res: Response): string {
  const m = (res.headers.get("set-cookie") ?? "").match(/sumi_session=[^;]+/);
  return m ? m[0] : "";
}

describe("DB-backed syndication, OAuth, styled RSS, collections import and admin Lists/Following", () => {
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

  it("computes Buffer API key 365-day freshness with 30-day warning", () => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.parse("2026-12-05T12:00:00.000Z");

    expect(computeBufferFreshness(null, now).status).toBe("fresh");
    expect(computeBufferFreshness(new Date(now + day).toISOString(), now).status).toBe("fresh");
    expect(computeBufferFreshness(new Date(now - 30 * day).toISOString(), now).status).toBe("fresh");
    expect(computeBufferFreshness(new Date(now - 334 * day).toISOString(), now).status).toBe("fresh");

    const soon = computeBufferFreshness(new Date(now - 340 * day).toISOString(), now);
    expect(soon.status).toBe("expiring_soon");
    expect(soon.daysRemaining).toBe(25);

    const expired = computeBufferFreshness(new Date(now - 366 * day).toISOString(), now);
    expect(expired.status).toBe("expired");
    expect(expired.daysRemaining).toBe(0);
  });

  it("returns from Flickr only to the exact Inkstead callback after saving credentials", async () => {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    await h.setMockFetch(async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/request_token")) return new Response("oauth_token=request&oauth_token_secret=secret");
      if (url.endsWith("/access_token")) return new Response("oauth_token=access&oauth_token_secret=private&username=reader");
      return new Response(null, { status: 404 });
    });
    for (const [returnTo, expected] of [
      ["inkstead://syndication", "inkstead://syndication?connected=flickr"],
      ["inkstead://syndication.attacker", "/admin/social?connected=flickr"],
    ]) {
      const start = await h.request("/api/v1/syndication/oauth/flickr/start", {
        method: "POST", headers, body: JSON.stringify({ consumerKey: "key", consumerSecret: "secret", returnTo }),
      });
      expect(start.status).toBe(200);
      const [challenge] = await h.queryDb<{ id: string }>("SELECT id FROM auth_challenges WHERE kind LIKE 'flickr_oauth:%'");
      const callback = `/admin/social/oauth/flickr/callback?state=${challenge!.id}&oauth_token=request&oauth_verifier=ok`;
      const result = await h.request(callback, { headers });
      expect(result.headers.get("location")).toBe(expected);
    }
  });

  it("connects providers in SQLite, discovers Buffer channels, never leaks secrets, and completes Mastodon OAuth", async () => {
    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://api.buffer.com") {
        return new Response(
          JSON.stringify({
            data: {
              account: {
                organizations: [
                  {
                    channels: [
                      { id: "ch-x", service: "twitter", name: "samplewriter", displayName: "Writer on X", isDisconnected: false },
                      { id: "ch-li", service: "linkedin", name: "writer", displayName: "Writer LinkedIn", isDisconnected: false },
                      { id: "ch-masto", service: "mastodon", name: "writer", displayName: "Excluded Mastodon", isDisconnected: false },
                    ],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://mastodon.example/api/v1/apps" && init?.method === "POST") {
        return new Response(JSON.stringify({ client_id: "cid-1", client_secret: "csec-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://mastodon.example/oauth/token" && init?.method === "POST") {
        return new Response(JSON.stringify({ access_token: "masto_oauth_tok_123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://mastodon.example/api/v1/accounts/verify_credentials") {
        return new Response(JSON.stringify({ username: "writer" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    // 1. Connect Buffer via REST API -> returns live channels excluding Mastodon.
    const putBuf = await h.request("/api/v1/syndication/providers/buffer", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "buf_secret_key_abc" }),
    });
    expect(putBuf.status).toBe(200);
    const bufBody = (await putBuf.json()) as {
      ok: boolean;
      channels: Array<{ target: string; canonicalService: string }>;
      freshness: { status: string };
    };
    expect(bufBody.ok).toBe(true);
    expect(bufBody.freshness.status).toBe("fresh");
    expect(bufBody.channels.map((c) => c.target)).toEqual(["buffer:x@samplewriter", "buffer:linkedin@writer"]);

    // 2. Verify secrets never appear in /api/v1/site, /api/v1/export or /api/v1/syndication/providers.
    const siteText = await (await h.request("/api/v1/site", { headers: { authorization: `Bearer ${token}` } })).text();
    const exportText = await (await h.request("/api/v1/export", { headers: { authorization: `Bearer ${token}` } })).text();
    const providersText = await (
      await h.request("/api/v1/syndication/providers", { headers: { authorization: `Bearer ${token}` } })
    ).text();
    expect(siteText).not.toContain("buf_secret_key_abc");
    expect(exportText).not.toContain("buf_secret_key_abc");
    expect(providersText).not.toContain("buf_secret_key_abc");

    // 3. One-click Mastodon OAuth flow (dynamic app registration -> authorize redirect -> callback).
    const sessionRes = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = extractCookie(sessionRes);

    const startRes = await h.request("/api/v1/syndication/oauth/mastodon/start", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ instanceUrl: "mastodon.example" }),
    });
    expect(startRes.status).toBe(200);
    const { authorizeUrl } = (await startRes.json()) as { authorizeUrl: string };
    const authParsed = new URL(authorizeUrl);
    expect(authParsed.origin).toBe("https://mastodon.example");
    const state = authParsed.searchParams.get("state")!;
    expect(state).toBeTruthy();

    const cbRes = await h.request(
      `/admin/social/oauth/mastodon/callback?code=authcode999&state=${encodeURIComponent(state)}`,
      { headers: { cookie } }
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe("/admin/social?connected=mastodon");

    // Status now reports both Mastodon and Buffer configured!
    const status = (await (
      await h.request("/api/v1/status", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as {
      capabilities: {
        configuredSyndicationProviders: Record<string, boolean>;
        bufferFreshness: { status: string } | null;
      };
    };
    expect(status.capabilities.configuredSyndicationProviders.mastodon).toBe(true);
    expect(status.capabilities.configuredSyndicationProviders.buffer).toBe(true);
    expect(status.capabilities.bufferFreshness?.status).toBe("fresh");

    // Disconnecting removes both credential and targets.
    const delRes = await h.request("/api/v1/syndication/providers/mastodon", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    const statusAfter = (await (
      await h.request("/api/v1/status", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { capabilities: { configuredSyndicationProviders: Record<string, boolean> } };
    expect(statusAfter.capabilities.configuredSyndicationProviders.mastodon).toBe(false);
  });

  it("shows the first readable line of notes without attachment markup in the admin list", async () => {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const session = await h.request("/auth/session", { method: "POST", headers, body: JSON.stringify({ token }) });
    const cookie = extractCookie(session);
    for (const post of [
      { markdown: "📍 **Bay**, Island\n📷 Compact camera\n![Image](/media/sample-1.jpg)" },
      { markdown: "![Image](/media/sample-2.jpg)\n\n[Travel & food](https://example.org)\nSecond line" },
      { markdown: "![Image](/media/sample-3.jpg)" },
      { title: "A Sample Article", markdown: "Hidden article body" },
    ]) {
      const response = await h.request("/api/v1/posts", { method: "POST", headers, body: JSON.stringify(post) });
      expect(response.ok).toBe(true);
    }
    const html = await (await h.request("/admin", { headers: { cookie } })).text();
    expect(html).toContain(">📍 Bay, Island</a>");
    expect(html).toContain(">Travel &amp; food</a>");
    expect(html).toContain(">Photo</a>");
    expect(html).toContain(">A Sample Article</a>");
    expect(html).toContain("1 photo");
    expect(html).not.toMatch(/Compact camera|Second line|Hidden article body|!\[Image\]|img-458/);
  });

  it("renders JS-styled RSS feeds with content:encoded and serves /_sumi/feed.js", async () => {
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Styled Feed Post", markdown: "Hello **RSS** readers." }),
    });

    const rssRes = await h.request("/feed.xml");
    expect(rssRes.status).toBe(200);
    expect(rssRes.headers.get("content-type")).toContain("application/xml");
    const xml = await rssRes.text();
    expect(xml).toContain('xmlns:content="http://purl.org/rss/1.0/modules/content/"');
    expect(xml).toContain('<script xmlns="http://www.w3.org/1999/xhtml" src="/_sumi/feed.js"></script>');
    expect(xml).toContain("<content:encoded><![CDATA[");
    expect(xml).toContain("<strong>RSS</strong>");

    const scriptRes = await h.request("/_sumi/feed.js");
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get("content-type")).toContain("application/javascript");
    const feedJs = await scriptRes.text();
    expect(feedJs).toContain("This is a web feed");
    expect(() => new Function(feedJs)).not.toThrow();
  });

  it("imports collections, renders /admin/lists and /admin/following, and publishes opt-in /blogroll.opml", async () => {
    const importRes = await h.request("/api/v1/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        files: [
          {
            path: "sumi.json",
            content: JSON.stringify({
              title: "Imported Journal", author: "Writer",
              collections: {
                wishlist: {
                  title: "Wishlist",
                  layout: "grid",
                  visibility: "unlisted",
                  reservations: { enabled: true },
                  fields: [{ name: "price", type: "text", label: "Price" }],
                },
              },
            }),
          },
          {
            path: "content/collections/wishlist/offset-guitar.md",
            content: `---\ntitle: "Offset Guitar"\nprice: "£999"\n---\nA classic offset guitar.\n`,
          },
        ],
      }),
    });
    expect(importRes.status).toBe(200);
    const imp = (await importRes.json()) as {
      importedCollections: number;
      importedCollectionItems: number;
    };
    expect(imp.importedCollections).toBe(1);
    expect(imp.importedCollectionItems).toBe(1);

    // Public unlisted wishlist renders imported item.
    const pubList = await h.request("/wishlist/");
    expect(pubList.status).toBe(200);
    const pubHtml = await pubList.text();
    expect(pubHtml).toContain("Offset Guitar");
    expect(pubHtml).toContain("noindex");

    // Add one standalone follow and one lens_only follow; both default to inBlogroll: false.
    await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://journal.example.net/feeds/main", title: "Example Journal", role: "standalone" }),
    });
    await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://hnrss.org/newest", title: "HN Private Lens", role: "lens_only" }),
    });

    const listedBefore = (await (
      await h.request("/api/v1/following", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { items: Array<{ id: string; role: string; inBlogroll: boolean; displayName: string | null; feedUrl: string | null }> };
    const standaloneItem = listedBefore.items.find((i) => i.role === "standalone")!;
    const lensOnlyItem = listedBefore.items.find((i) => i.role === "lens_only")!;
    expect(standaloneItem.inBlogroll).toBe(false);
    expect(lensOnlyItem.inBlogroll).toBe(false);

    // Admin session
    const sessionRes = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = extractCookie(sessionRes);

    // Following is hidden until Sync Following (features.feedSync) is enabled.
    const postsHtmlBefore = await (await h.request("/admin", { headers: { cookie } })).text();
    expect(postsHtmlBefore).not.toContain('href="/admin/following"');
    expect((await h.request("/admin/following", { headers: { cookie } })).status).toBe(302);
    expect((await h.request("/blogroll.opml")).status).toBe(404);

    // Enable Sync Following -> Following page becomes available, but /blogroll.opml stays 404 until user picks recommendations.
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { feedSync: true } }),
    });
    expect((await h.request("/blogroll.opml")).status).toBe(404);
    expect(await (await h.request("/")).text()).not.toContain('rel="blogroll"');
    expect(await (await h.request("/feed.xml")).text()).not.toContain("<source:blogroll>");

    // Opting in a lens_only item keeps inBlogroll false; opting in a standalone item publishes /blogroll.opml and advertises it.
    const lensPatch = (await (
      await h.request(`/api/v1/following/${encodeURIComponent(lensOnlyItem.id)}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ inBlogroll: true }),
      })
    ).json()) as { item: { inBlogroll: boolean } };
    expect(lensPatch.item.inBlogroll).toBe(false);

    const standalonePatch = (await (
      await h.request(`/api/v1/following/${encodeURIComponent(standaloneItem.id)}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ inBlogroll: true }),
      })
    ).json()) as { item: { inBlogroll: boolean } };
    expect(standalonePatch.item.inBlogroll).toBe(true);

    const rename = (displayName: string) => h.request(`/api/v1/following/${encodeURIComponent(standaloneItem.id)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ displayName }),
    });
    expect((await rename("   ")).status).toBe(400);
    expect(await (await rename("  Example Journal renamed  ")).json()).toMatchObject({
      item: { id: standaloneItem.id, inBlogroll: true, displayName: "Example Journal renamed", feedUrl: standaloneItem.feedUrl },
    });
    const opmlRes = await h.request("/blogroll.opml");
    expect(opmlRes.status).toBe(200);
    const opml = await opmlRes.text();
    expect(opml).toContain("Example Journal renamed");
    expect(opml).not.toContain("HN Private Lens");
    expect(await (await h.request("/")).text()).toContain('rel="blogroll"');
    expect(await (await h.request("/feed.xml")).text()).toContain("<source:blogroll>");

    const adminPages = [
      "/admin",
      "/admin/pages",
      "/admin/write",
      "/admin/lists",
      "/admin/lists/wishlist",
      "/admin/following",
      "/admin/appearance",
      "/admin/social",
      "/admin/settings",
      "/admin/setup",
    ];
    for (const pagePath of adminPages) {
      const res = await h.request(pagePath, { headers: { cookie } });
      expect(res.status, pagePath).toBe(200);
      const html = await res.text();
      if (pagePath === "/admin/following") {
        expect(html).toContain("Example Journal renamed");
        expect(html).not.toContain("HN Private Lens");
        expect(html).not.toContain("private reader source");
      }
      if (pagePath !== "/admin/setup") {
        expect(html, `${pagePath} should load Sumi Drive`).toContain('src="/_sumi/runtime.js"');
        expect(html, `${pagePath} should declare navigation root`).toContain('id="admin-root"');
        for (const formMatch of html.matchAll(/<form\b([^>]*)>/gi)) {
          expect(formMatch[1], `form on ${pagePath} must opt out of Drive submit`).toContain('data-sumi-navigation="false"');
        }
      }
      // Every inline <script> tag must parse cleanly (JSON or JS).
      for (const match of html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
        const attrs = match[1] ?? "";
        const body = match[2]?.trim();
        if (!body) continue;
        if (/type=["']application\/json["']/i.test(attrs)) {
          expect(() => JSON.parse(body), `invalid JSON script on ${pagePath}`).not.toThrow();
        } else {
          expect(() => new Function("sumiOnCleanup", body), `invalid inline script on ${pagePath}`).not.toThrow();
        }
      }
    }
    // The themed wishlist includes navigation JSON alongside the reservation script.
    for (const match of pubHtml.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
      const body = match[2]?.trim();
      if (!body) continue;
      if (/type=["']application\/json["']/i.test(match[1] ?? "")) {
        expect(() => JSON.parse(body), "invalid JSON on /wishlist/").not.toThrow();
      } else {
        expect(() => new Function(body), "invalid inline script on /wishlist/").not.toThrow();
      }
    }
    const listDetailHtml = await (await h.request("/admin/lists/wishlist", { headers: { cookie } })).text();
    expect(listDetailHtml).toContain("Unlimited");
    expect(listDetailHtml).toContain('data-edit-item="offset-guitar"');
    expect(await (await h.request("/admin/appearance", { headers: { cookie } })).text()).toContain('id="ap-upload-theme-btn"');
    const writeBeforeCats = await (await h.request("/admin/write", { headers: { cookie } })).text();
    expect(writeBeforeCats).toContain("Schedule for later");
    expect(writeBeforeCats).not.toContain('id="ed-categories-wrap"');

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ categories: ["Notes", "Photography"] }),
    });
    const writeWithCats = await (await h.request("/admin/write", { headers: { cookie } })).text();
    expect(writeWithCats).toContain('id="ed-categories-wrap"');
    expect(writeWithCats).toContain('data-cat="Notes"');
    expect(writeWithCats).toContain('data-cat="Photography"');
    expect(await (await h.request("/admin/settings", { headers: { cookie } })).text()).toContain('id="st-categories-form"');
  });

  it("syncs inbound Flickr comments into Replies and sends outbound replies via flickr.photos.comments.addComment", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://photos.example",
        features: { syndication: true },
        syndicationConfig: { targets: ["flickr"], settings: {} },
      }),
    });

    const seenFlickrCalls: Array<{ url: string; method: string; body?: string }> = [];
    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      seenFlickrCalls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });

      if (url.includes("method=flickr.test.login")) {
        return new Response(
          JSON.stringify({
            stat: "ok",
            user: { id: "11111@N01", username: { _content: "writer_photos" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.startsWith("https://up.flickr.com/services/upload/")) {
        return new Response(`<?xml version="1.0"?><rsp stat="ok"><photoid>54321098</photoid></rsp>`, {
          status: 200,
          headers: { "content-type": "text/xml" },
        });
      }
      if (url.includes("method=flickr.photos.comments.getList")) {
        return new Response(
          JSON.stringify({
            stat: "ok",
            comments: {
              photo_id: "54321098",
              comment: [
                {
                  id: "c-own",
                  author: "11111@N01",
                  authorname: "writer_photos",
                  datecreate: "1730000100",
                  permalink: "https://www.flickr.com/photos/writer_photos/54321098/#comment1",
                  _content: "My own note",
                },
                {
                  id: "c-friend",
                  author: "99999@N02",
                  authorname: "alice_cam",
                  realname: "Alice Lens",
                  iconserver: "65535",
                  iconfarm: 66,
                  datecreate: "1730000200",
                  permalink: "https://www.flickr.com/photos/writer_photos/54321098/#comment2",
                  _content: "Love the light on this shot!",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://api.flickr.com/services/rest/" && method === "POST") {
        return new Response(
          JSON.stringify({
            stat: "ok",
            comment: {
              id: "c-reply-1",
              permalink: "https://www.flickr.com/photos/writer_photos/54321098/#comment3",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const putFlickr = await h.request("/api/v1/syndication/providers/flickr", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        consumerKey: "fk-key",
        consumerSecret: "fk-secret",
        accessToken: "fk-token",
        tokenSecret: "fk-token-secret",
        userNsid: "11111@N01",
      }),
    });
    expect(putFlickr.status).toBe(200);

    const uploadForm = new FormData();
    uploadForm.append("file", new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "sunset.jpg", { type: "image/jpeg" }));
    const mediaRes = await h.request("/api/v1/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: uploadForm,
    });
    expect(mediaRes.status).toBe(201);
    const media = (await mediaRes.json()) as { path: string };

    // 1. Publish photo post -> syndicates to Flickr and stores photo ID 54321098
    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Golden Hour",
        markdown: "Captured on film.",
        photos: [{ url: media.path, alt: "Sunset" }],
      }),
    });
    expect(postRes.status).toBe(201);
    const post = (await postRes.json()) as { id: string };
    await h.runScheduled();

    // 2. Sync replies -> pulls Alice's comment and skips owner's own comment
    const syncRes = await h.request("/api/v1/replies/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(syncRes.status).toBe(200);
    const syncSummary = (await syncRes.json()) as { checkedPosts: number; syncedReplies: number };
    expect(syncSummary.syncedReplies).toBe(1);

    const wmRes = await h.request(`/api/v1/webmentions?postId=${encodeURIComponent(post.id)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const wmData = (await wmRes.json()) as { items: Array<{ authorName: string; contentText: string; sourceUrl: string }> };
    expect(wmData.items).toHaveLength(1);
    expect(wmData.items[0]?.authorName).toBe("Alice Lens");
    expect(wmData.items[0]?.contentText).toBe("Love the light on this shot!");

    // 3. Send outbound reply targeting Alice's Flickr comment permalink -> calls flickr.photos.comments.addComment
    const replyRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: wmData.items[0]!.sourceUrl,
        markdown: "Thank you Alice!",
      }),
    });
    expect(replyRes.status).toBe(201);
    await h.runScheduled();

    const addCommentCall = seenFlickrCalls.find(
      (c) => c.url === "https://api.flickr.com/services/rest/" && c.method === "POST"
    );
    expect(addCommentCall).toBeTruthy();
    expect(addCommentCall?.body).toContain("method=flickr.photos.comments.addComment");
    expect(addCommentCall?.body).toContain("photo_id=54321098");
    expect(addCommentCall?.body).toContain("comment_text=Thank+you+Alice%21");
  });
});
