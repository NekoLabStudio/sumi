import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveDefaultActivityPubHandle } from "../src/db/site.js";
import { encodeThemeBinary } from "../src/themes/files.js";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Public site rendering, themes and feeds", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("keeps photo caption lines in previews, existing posts, excerpts, RSS and JSON feeds", async () => {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const caption = "📍 Port, Coast\u00a0\n📷 Film camera\n🔭 Prime 35mm f/2\n🎞️ Colour film 200";
    const markdown = caption + "\n\n![](/media/port.jpeg)";
    const paragraph = "<p>" + caption.replaceAll("\n", "<br>") + "</p>";
    const preview = await h.request("/api/v1/preview", {
      method: "POST", headers, body: JSON.stringify({ markdown: markdown.replaceAll("\n", "\r\n") }),
    });
    expect((await preview.json() as { html: string }).html).toContain(paragraph);

    // Simulate a post imported before this Worker upgrade, with stale HTML.
    const date = "2026-03-27T12:00:00.000Z";
    const path = "/2026/03/27/port-coast/";
    await h.executeDb(
      `INSERT INTO posts (id, slug, url_path, markdown, html, excerpt_html, categories_json, published_at, updated_at)
       VALUES ('port', 'port-coast', ?, ?, 'stale', 'stale', '["Coast"]', ?, ?)`,
      [path, markdown, date, date]
    );
    await h.executeDb("DELETE FROM _migrations WHERE id = '0013_markdown_line_breaks'");
    const migrate = await h.request("/api/v1/admin/migrate", { method: "POST", headers });
    expect(migrate.status).toBe(200);
    expect(await h.firstDb("SELECT markdown, excerpt_html, updated_at, published_at FROM posts WHERE id = 'port'"))
      .toEqual({ markdown, excerpt_html: paragraph, updated_at: date, published_at: date });
    expect(await h.queryDb("SELECT id FROM jobs")).toHaveLength(0);
    for (const page of ["/", path]) {
      expect(await (await h.request(page)).text()).toContain(paragraph);
    }
    for (const base of ["", "/categories/coast"]) {
      const rss = await (await h.request(base + "/feed.xml")).text();
      expect(rss).toContain("<description><![CDATA[" + paragraph);
      expect(rss).toContain("<content:encoded><![CDATA[" + paragraph);
      expect(rss).toContain('src="https://example.test/media/port.jpeg"');
      const feed = await (await h.request(base + "/feed.json")).json() as {
        items: { content_html: string; content_text: string }[];
      };
      expect(feed.items[0]?.content_html).toContain(paragraph);
      expect(feed.items[0]?.content_text).toBe(caption.replace("\u00a0", ""));
    }
  });

  it("renders the editorial home page with IndieAuth/Micropub links and Sumi navigation runtime", async () => {
    const createRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Hello Sumi",
        markdown: "First paragraph.\n\nSecond paragraph with **bold** text.",
        categories: ["Notes", "Indie Web"],
        publishedAt: "2026-11-20T10:00:00.000Z",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { urlPath: string };
    expect(created.urlPath).toBe("/2026/11/20/hello-sumi/");

    const homeRes = await h.request("/");
    expect(homeRes.status).toBe(200);
    const html = await homeRes.text();
    expect(html).toContain("Test Journal");
    expect(html).toContain("Hello Sumi");
    expect(html).toContain("Continue reading");
    expect(html).toContain('rel="indieauth-metadata"');
    expect(html).toContain('rel="micropub"');
    expect(html).toContain("data-sumi-navigation");
    expect(html).toContain("/_sumi/runtime.js");

    const postRes = await h.request(created.urlPath);
    expect(postRes.status).toBe(200);
    const postHtml = await postRes.text();
    expect(postHtml).toContain("<strong>bold</strong>");
    expect(postHtml).toContain("&#35;Notes");

    const catRes = await h.request("/categories/indie-web/");
    expect(catRes.status).toBe(200);
    expect(await catRes.text()).toContain("Hello Sumi");

    const runtimeRes = await h.request("/_sumi/runtime.js");
    expect(runtimeRes.status).toBe(200);
    expect(await runtimeRes.text()).toContain("bootSumiRuntime");
  });

  it("serves valid RSS, JSON feed and sitemap", async () => {
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Feed Entry",
        markdown: "Checking feeds. See [the archive](/archive/) and ![chart](/media/2026/11/chart.png).",
        categories: ["Updates"],
        publishedAt: "2026-11-21T12:00:00.000Z",
      }),
    });

    const rssRes = await h.request("/feed.xml");
    expect(rssRes.status).toBe(200);
    const rss = await rssRes.text();
    expect(rss).toContain("<rss version=\"2.0\"");
    expect(rss).toContain("<title>Feed Entry</title>");
    expect(rss).toContain("https://example.test/2026/11/21/feed-entry/");
    // Feed readers have no page to resolve site-relative links against
    expect(rss).toContain('href="https://example.test/archive/"');
    expect(rss).toContain('src="https://example.test/media/2026/11/chart.png"');

    const jsonRes = await h.request("/feed.json");
    expect(jsonRes.status).toBe(200);
    const feed = (await jsonRes.json()) as { version: string; items: { title: string; content_html: string }[] };
    expect(feed.version).toBe("https://jsonfeed.org/version/1.1");
    expect(feed.items[0]?.title).toBe("Feed Entry");
    expect(feed.items[0]?.content_html).toContain('src="https://example.test/media/2026/11/chart.png"');

    const sitemapRes = await h.request("/sitemap.xml");
    expect(sitemapRes.status).toBe(200);
    expect(await sitemapRes.text()).toContain("https://example.test/2026/11/21/feed-entry/");
  });

  it("shows a post's photos and videos in feed items after its text, once each", async () => {
    const post = async (body: Record<string, unknown>) =>
      h.request("/api/v1/posts", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    await post({
      markdown: "📍 Bay, Island",
      photos: [{ url: "/media/2026/06/bay.jpg", alt: "The harbour" }],
      publishedAt: "2026-06-15T16:55:00.000Z",
    });
    await post({
      markdown: "A clip",
      videos: [{ url: "/media/2026/06/clip.mp4" }],
      poster: "/media/2026/06/clip.jpg",
      publishedAt: "2026-06-14T10:00:00.000Z",
    });
    // A v2 import keeps the photo inline in its Markdown and in `photos`
    await post({
      markdown: "Imported\n\n![Image](/media/sample-1.jpg)",
      photos: [{ url: "/media/sample-1.jpg" }],
      publishedAt: "2026-06-13T10:00:00.000Z",
    });

    const rss = await (await h.request("/feed.xml")).text();
    expect(rss).toContain('<img src="https://example.test/media/2026/06/bay.jpg" alt="The harbour">');
    expect(rss.split('src="https://example.test/media/2026/06/clip.mp4"').length - 1).toBe(2);
    // Once in <description> and once in <content:encoded>
    expect(rss.split("https://example.test/media/2026/06/bay.jpg").length - 1).toBe(2);
    expect(rss.split("https://example.test/media/sample-1.jpg").length - 1).toBe(2);

    const feed = (await (await h.request("/feed.json")).json()) as { items: { content_html: string }[] };
    expect(feed.items[0]?.content_html).toBe('<p>📍 Bay, Island</p>\n<p><img src="https://example.test/media/2026/06/bay.jpg" alt="The harbour"></p>');
    expect((feed.items[2]?.content_html ?? "").split("/media/sample-1.jpg").length - 1).toBe(1);
  });

  it("switches between built-in and custom Liquid themes", async () => {
    const saveTheme = await h.request("/api/v1/themes/my-custom-theme", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "My Custom Theme",
        manifest: { feedAccentColor: "#23a6d5" },
        files: {
          "home.liquid": "<div class=\"custom-notebook\">Custom {{ site.title }}</div>",
        },
      }),
    });
    expect(saveTheme.status).toBe(200);

    const switchRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ themeId: "my-custom-theme" }),
    });
    expect(switchRes.status).toBe(200);

    const home = await h.request("/");
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("Custom Test Journal");
    const script = await (await h.request("/_sumi/feed.js")).text();
    expect(script).toContain("#23a6d5");
    expect(script).not.toContain("#9a3b26");
  });

  it("returns 404 for unknown paths and drafts", async () => {
    const draftRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Secret Draft",
        markdown: "Not published yet.",
        status: "draft",
      }),
    });
    const draft = (await draftRes.json()) as { urlPath: string };

    expect((await h.request(draft.urlPath)).status).toBe(404);
    expect((await h.request("/does-not-exist/")).status).toBe(404);
  });

  it("serves theme public/ static HTML, binary assets and custom Liquid pages at the site root", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const woff2Bytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00]);
    const aasaJson = JSON.stringify({ applinks: { apps: [], details: [] } });

    const saveTheme = await h.request("/api/v1/themes/example-studio", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Example Studio",
        files: {
          "home.liquid": "<main>Home {{ site.title }}</main>",
          "assets/icon.png": encodeThemeBinary(pngBytes),
          "public/sampleapp/indieauth/index.html":
            '<!doctype html><html><head><link rel="redirect_uri" href="https://example.test/sampleapp/indieauth/callback/"></head><body class="h-app">Sample App</body></html>',
          "public/sampleapp/buffer/callback/index.html":
            '<!doctype html><html><body><script>location.replace("sampleapp://buffer-oauth/callback"+location.search);</script></body></html>',
          "public/sampleapp/index.liquid":
            "<!doctype html><html><head><title>Sample App on {{ site.title }}</title></head><body>Standalone Liquid</body></html>",
          "public/colophon.liquid":
            "<section class=\"colophon\">Colophon for {{ site.title }}</section>",
          "public/assets/sampleapp-icon.png": encodeThemeBinary(pngBytes),
          "public/fonts/display.woff2": encodeThemeBinary(woff2Bytes),
          "public/.well-known/apple-app-site-association": aasaJson,
        },
      }),
    });
    expect(saveTheme.status).toBe(200);

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ themeId: "example-studio" }),
    });

    // Standalone IndieAuth HTML page served verbatim (not wrapped in layout.liquid)
    const indieRes = await h.request("/sampleapp/indieauth/");
    expect(indieRes.status).toBe(200);
    expect(indieRes.headers.get("content-type")).toContain("text/html");
    const indieHtml = await indieRes.text();
    expect(indieHtml).toContain('rel="redirect_uri"');
    expect(indieHtml).not.toContain("<header");

    // Buffer OAuth callback works with query params and without trailing slash
    const bufRes = await h.request("/sampleapp/buffer/callback?code=abc&state=xyz");
    expect(bufRes.status).toBe(200);
    expect(await bufRes.text()).toContain("sampleapp://buffer-oauth/callback");

    // Standalone Liquid page under public/ renders Liquid vars without double-wrapping
    const productRes = await h.request("/sampleapp/");
    expect(productRes.status).toBe(200);
    const productHtml = await productRes.text();
    expect(productHtml).toContain("<title>Sample App on Test Journal</title>");
    expect(productHtml).toContain("Standalone Liquid");

    // Fragment Liquid page under public/ wraps in layout.liquid
    const colophonRes = await h.request("/colophon/");
    expect(colophonRes.status).toBe(200);
    const colophonHtml = await colophonRes.text();
    expect(colophonHtml).toContain("Colophon for Test Journal");
    expect(colophonHtml).toContain('<header class="site-header');

    // Binary assets decode byte-for-byte with proper MIME types at both root and /_sumi/theme/
    const rootPngRes = await h.request("/assets/sampleapp-icon.png");
    expect(rootPngRes.status).toBe(200);
    expect(rootPngRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await rootPngRes.arrayBuffer())).toEqual(pngBytes);

    const fontRes = await h.request("/fonts/display.woff2");
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("content-type")).toBe("font/woff2");
    expect(new Uint8Array(await fontRes.arrayBuffer())).toEqual(woff2Bytes);

    const themePngRes = await h.request("/_sumi/theme/example-studio/assets/icon.png");
    expect(themePngRes.status).toBe(200);
    expect(themePngRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await themePngRes.arrayBuffer())).toEqual(pngBytes);

    // .well-known/apple-app-site-association works as application/json
    const aasaRes = await h.request("/.well-known/apple-app-site-association");
    expect(aasaRes.status).toBe(200);
    expect(aasaRes.headers.get("content-type")).toContain("application/json");
    expect(await aasaRes.text()).toBe(aasaJson);

    // Raw .liquid template source is never exposed
    expect((await h.request("/_sumi/theme/example-studio/home.liquid")).status).toBe(404);
    expect((await h.request("/colophon.liquid")).status).toBe(404);
    expect((await h.request("/sampleapp/index.liquid")).status).toBe(404);

    // Regular published page takes priority over a public/ file at the same slug
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "page",
        slug: "colophon",
        title: "DB Colophon",
        markdown: "From SQLite page.",
      }),
    });
    const overrideRes = await h.request("/colophon/");
    expect(overrideRes.status).toBe(200);
    expect(await overrideRes.text()).toContain("From SQLite page.");
  });

  it("renders all 8 built-in themes cleanly with IndieWeb microformats2 and serves a valid /admin/write Markdown editor", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        description: "Personal notes and photography.",
        avatar: "/media/avatar.jpg",
        social: [{ name: "Mastodon", url: "https://mastodon.example/@writer", relMe: true }],
      }),
    });

    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Lead Essay",
        markdown: "Opening paragraph.\n\nSecond paragraph.",
        categories: ["Essays"],
      }),
    });
    const post = (await postRes.json()) as { id: string; urlPath: string };

    // Add an untitled note (must NOT emit fabricated p-name so Post Type Discovery identifies it as a note)
    const noteRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "A short untitled note for microformats checking.",
        categories: ["Essays"],
      }),
    });
    const note = (await noteRes.json()) as { urlPath: string };

    // Add a static page and an approved webmention + syndication link on the lead essay
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "page",
        slug: "about",
        title: "About",
        markdown: "About this site.",
      }),
    });
    await h.executeDb(
      `UPDATE posts SET syndication_json = ? WHERE id = ?`,
      [JSON.stringify({ mastodon: { status: "published", url: "https://mastodon.example/@writer/12345" } }), post.id]
    );
    await h.executeDb(
      `INSERT INTO webmentions (id, post_id, target_url, source_url, kind, author_name, author_url, content_text, published_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "wm-mf2-1",
        post.id,
        `https://example.test${post.urlPath}`,
        "https://reader.example/reply/1",
        "reply",
        "Alex",
        "https://reader.example/",
        "Great essay!",
        "2026-12-06T12:00:00.000Z",
        "approved",
        "2026-12-06T12:00:00.000Z",
        "2026-12-06T12:00:00.000Z",
      ]
    );

    const themesRes = await h.request("/api/v1/themes", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(themesRes.status).toBe(200);
    const { items } = (await themesRes.json()) as { items: Array<{ id: string; source: string }> };
    const builtinIds = items.filter((t) => t.source === "builtin").map((t) => t.id);
    expect(builtinIds).toEqual([
      "editorial",
      "minimal",
      "broadsheet",
      "folio",
      "notebook",
      "terminal",
      "nocturne",
      "zine",
    ]);

    for (const id of builtinIds) {
      const sw = await h.request("/api/v1/site", {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ themeId: id }),
      });
      expect(sw.status).toBe(200);

      const homeRes = await h.request("/");
      expect(homeRes.status, `home with theme ${id}`).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml, `home title for ${id}`).toContain("Lead Essay");
      expect(homeHtml, `home h-card for ${id}`).toContain("h-card");
      expect(homeHtml, `home u-url u-uid for ${id}`).toContain("u-url u-uid");
      expect(homeHtml, `home p-note for ${id}`).toContain("p-note");
      expect(homeHtml, `home h-feed for ${id}`).toContain('class="h-feed"');
      expect(homeHtml, `home h-entry for ${id}`).toContain("h-entry");
      expect(homeHtml, `home dt-published for ${id}`).toContain("dt-published");
      expect(homeHtml, `home p-author for ${id}`).toContain("p-author h-card");
      expect(homeHtml, `home rel=me for ${id}`).toContain('rel="me"');
      expect(homeHtml, `home no fabricated note p-name for ${id}`).not.toContain(
        '<data class="p-name" value="A short untitled note'
      );

      const entryRes = await h.request(post.urlPath);
      expect(entryRes.status, `post with theme ${id}`).toBe(200);
      const entryHtml = await entryRes.text();
      expect(entryHtml, `post h-entry for ${id}`).toContain("single-entry h-entry");
      expect(entryHtml, `post u-url u-uid for ${id}`).toContain("u-url u-uid");
      expect(entryHtml, `post e-content for ${id}`).toContain('class="e-content"');
      expect(entryHtml, `post p-category for ${id}`).toContain('class="p-category"');
      expect(entryHtml, `post u-syndication for ${id}`).toContain('class="u-syndication" rel="syndication"');
      expect(entryHtml, `post u-comment h-cite for ${id}`).toContain("u-comment h-cite");
      expect(entryHtml, `post webmention p-content for ${id}`).toContain("webmention-body p-content");

      const noteEntryRes = await h.request(note.urlPath);
      expect(noteEntryRes.status, `note with theme ${id}`).toBe(200);
      const noteHtml = await noteEntryRes.text();
      expect(noteHtml, `note has no fabricated p-name for ${id}`).not.toContain('<data class="p-name"');

      const pageRes = await h.request("/about/");
      expect(pageRes.status, `page with theme ${id}`).toBe(200);
      const pageHtml = await pageRes.text();
      expect(pageHtml, `page h-entry for ${id}`).toContain("page-content h-entry");

      const catRes = await h.request("/categories/essays/");
      expect(catRes.status, `category with theme ${id}`).toBe(200);
      const catHtml = await catRes.text();
      expect(catHtml, `category h-feed for ${id}`).toContain('class="h-feed"');
      expect(catHtml, `category h-entry for ${id}`).toContain("h-entry");

      const cssRes = await h.request(`/_sumi/theme/${id}/styles.css`);
      expect(cssRes.status, `styles.css for ${id}`).toBe(200);
      expect(cssRes.headers.get("content-type")).toContain("text/css");
    }

    // Verify /admin/write renders upgraded Markdown toolbar and valid client JS
    const sess = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
    const editorRes = await h.request("/admin/write", { headers: { cookie } });
    expect(editorRes.status).toBe(200);
    const editorHtml = await editorRes.text();
    expect(editorHtml).toContain('data-md-action="bold"');
    expect(editorHtml).toContain('data-ed-mode="split"');
    expect(editorHtml).toContain('id="ed-focus-btn"');
    const scriptMatch = /<script type="text\/sumi-page" id="admin-page-script">([\s\S]*?)<\/script>/.exec(editorHtml);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });

  it("stores custom theme static files in MediaStore, requires storage enabled and round-trips custom themes via export/import", async () => {
    // 1. Disabling media storage blocks custom theme upload and GitHub install (503)
    await h.setMediaEnabled(false);
    const blockedPut = await h.request("/api/v1/themes/blocked-theme", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Blocked Theme",
        files: { "styles.css": "body { color: red; }" },
      }),
    });
    expect(blockedPut.status).toBe(503);
    const blockedBody = (await blockedPut.json()) as { error: string };
    expect(blockedBody.error).toBe("media_storage_not_configured");

    const blockedGh = await h.request("/api/v1/themes/github", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ repo: "owner/repo" }),
    });
    expect(blockedGh.status).toBe(503);
    await h.setMediaEnabled(true);

    // 2. Saving a custom theme stores .liquid templates in theme_files and static files in MediaStore
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const putRes = await h.request("/api/v1/themes/studio", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Studio Theme",
        files: {
          "home.liquid": "<section class='studio-home'>Hello Studio</section>",
          "styles.css": "body { background: #fafafa; }",
          "public/brand.png": encodeThemeBinary(pngBytes),
        },
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as {
      id: string;
      versionHash: string;
      staticFiles: Record<string, { storageKey: string }>;
    };
    expect(saved.versionHash).toMatch(/^[a-f0-9]{12}$/);
    expect(saved.staticFiles["styles.css"]?.storageKey).toBe(`themes/studio/${saved.versionHash}/styles.css`);
    expect(saved.staticFiles["public/brand.png"]?.storageKey).toBe(`themes/studio/${saved.versionHash}/public/brand.png`);

    // Legacy files_json stays empty so DO SQLite never hits the 2 MiB row limit
    const themeRow = await h.firstDb<{ files_json: string }>("SELECT files_json FROM themes WHERE id = ?", ["studio"]);
    expect(themeRow?.files_json).toBe("{}");

    // Versioned asset URL serves with immutable caching
    const versionedCss = await h.request(`/_sumi/theme/studio/v/${saved.versionHash}/styles.css`);
    expect(versionedCss.status).toBe(200);
    expect(versionedCss.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await versionedCss.text()).toContain("background: #fafafa");

    // ZIP export includes themes/studio/... and does not pollute content/media/themes/...
    const zipRes = await h.request("/api/v1/export.zip", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(zipRes.status).toBe(200);
    const zipText = new TextDecoder("latin1").decode(new Uint8Array(await zipRes.arrayBuffer()));
    expect(zipText).toContain("themes/studio/theme.json");
    expect(zipText).toContain("themes/studio/home.liquid");
    expect(zipText).toContain("themes/studio/public/brand.png");
    expect(zipText).not.toContain("content/media/themes/");

    // Deleting the custom theme removes theme_files rows cleanly
    const delRes = await h.request("/api/v1/themes/studio", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(204);
    const remainingFiles = await h.queryDb("SELECT * FROM theme_files WHERE theme_id = ?", ["studio"]);
    expect(remainingFiles).toHaveLength(0);

    // Importing a theme bundle restores templates and static binary files cleanly
    const importRes = await h.request("/api/v1/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        files: [
          {
            path: "themes/restored-theme/theme.json",
            content: JSON.stringify({ id: "restored-theme", name: "Restored Theme", version: "1.0.0" }),
          },
          {
            path: "themes/restored-theme/home.liquid",
            content: "<div>Restored Home</div>",
          },
          {
            path: "themes/restored-theme/public/logo.png",
            content: encodeThemeBinary(pngBytes).replace(/^base64:/, ""),
            encoding: "base64",
          },
        ],
      }),
    });
    expect(importRes.status).toBe(200);
    const importSummary = (await importRes.json()) as { importedThemes: number };
    expect(importSummary.importedThemes).toBe(1);

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ themeId: "restored-theme" }),
    });
    const restoredLogo = await h.request("/logo.png");
    expect(restoredLogo.status).toBe(200);
    expect(new Uint8Array(await restoredLogo.arrayBuffer())).toEqual(pngBytes);
  });

  it("renders responsive srcset, sizes and dimensions on post photos and inline Markdown images", async () => {
    await h.executeDb(
      `INSERT INTO media (id, r2_key, filename, content_type, size_bytes, width, height, variants_json, sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "med-resp-1",
        "media/2026/12/abc123-hero.webp",
        "hero.webp",
        "image/webp",
        180_000,
        2000,
        1333,
        JSON.stringify({
          "640": "/media/2026/12/abc123-640w.webp",
          "1280": "/media/2026/12/abc123-1280w.webp",
        }),
        "abc123",
        "2026-12-06T12:00:00.000Z",
      ]
    );

    await h.executeDb(
      `INSERT INTO media (id, r2_key, filename, content_type, size_bytes, width, height, variants_json, sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "med-resp-2",
        "media/2026/12/abc123-inline.webp",
        "inline.webp",
        "image/webp",
        160_000,
        2000,
        1333,
        JSON.stringify({
          "640": "/media/2026/12/abc123-640w.webp",
          "1280": "/media/2026/12/abc123-1280w.webp",
        }),
        "abc124",
        "2026-12-06T12:00:01.000Z",
      ]
    );

    const createRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Responsive Photo Essay",
        markdown: "Inline check:\n\n![Inline mountain](/media/2026/12/abc123-inline.webp)",
        photos: [{ url: "/media/2026/12/abc123-hero.webp", alt: "Attached mountain" }],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { urlPath: string };

    const expectedSrcset =
      "/media/2026/12/abc123-640w.webp 640w, /media/2026/12/abc123-1280w.webp 1280w, /media/2026/12/abc123-hero.webp 2000w";
    const expectedInlineSrcset =
      "/media/2026/12/abc123-640w.webp 640w, /media/2026/12/abc123-1280w.webp 1280w, /media/2026/12/abc123-inline.webp 2000w";

    const homeHtml = await (await h.request("/")).text();
    expect(homeHtml).toContain(`srcset="${expectedSrcset}"`);
    expect(homeHtml).toContain('width="2000" height="1333"');

    const postHtml = await (await h.request(created.urlPath)).text();
    // Both attached photo gallery AND inline Markdown <img> receive srcset + dimensions
    expect(postHtml).toContain(`srcset="${expectedSrcset}"`);
    expect(postHtml).toContain(`srcset="${expectedInlineSrcset}"`);
    expect(postHtml).toContain('decoding="async"');
  });

  it("redirects www <-> apex counterparts permanently while preserving path, query string and HTTP method", async () => {
    // Default harness site URL is https://example.test (apex) -> www.example.test redirects to apex
    const wwwGet = await h.request("https://www.example.test/2026/12/hello/?ref=nav");
    expect(wwwGet.status).toBe(301);
    expect(wwwGet.headers.get("location")).toBe("https://example.test/2026/12/hello/?ref=nav");

    const wwwPost = await h.request("https://www.example.test/webmention", { method: "POST" });
    expect(wwwPost.status).toBe(308);
    expect(wwwPost.headers.get("location")).toBe("https://example.test/webmention");

    // Switching site URL to https://www.example.test -> apex example.test redirects to www
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://www.example.test" }),
    });
    const apexGet = await h.request("https://example.test/about/?src=card");
    expect(apexGet.status).toBe(301);
    expect(apexGet.headers.get("location")).toBe("https://www.example.test/about/?src=card");

    // ActivityPub & ATProto PDS operate under the naked domain (example.test) when the site lives on www.example.test
    await h.request("https://www.example.test/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { activitypub: true, atprotoPds: true },
        activitypubConfig: { handle: "alex" },
      }),
    });

    const wfRes = await h.request("https://example.test/.well-known/webfinger?resource=acct:alex@example.test");
    expect(wfRes.status).toBe(200);
    const wfJson = (await wfRes.json()) as { subject: string; links: Array<{ rel: string; href?: string }> };
    expect(wfJson.subject).toBe("acct:alex@example.test");
    expect(wfJson.links.some((l) => l.rel === "self" && l.href === "https://www.example.test/users/alex")).toBe(true);

    const didRes = await h.request("https://example.test/.well-known/atproto-did");
    expect(didRes.status).toBe(200);
    expect((await didRes.text()).trim()).toBe("did:web:example.test");

    const descRes = await h.request("https://www.example.test/xrpc/com.atproto.server.describeServer");
    expect(descRes.status).toBe(200);
    const descJson = (await descRes.json()) as { did: string; availableUserDomains: string[] };
    expect(descJson.did).toBe("did:web:example.test");
    expect(descJson.availableUserDomains).toEqual([".example.test"]);

    const wwwHomeHtml = await (await h.request("https://www.example.test/")).text();
    expect(wwwHomeHtml).toContain('name="fediverse:creator" content="@alex@example.test"');
  });

  it("derives sensible default ActivityPub handles from the site domain instead of owner", async () => {
    expect(deriveDefaultActivityPubHandle("https://www.examplegroup.test")).toBe("examplegroup");
    expect(deriveDefaultActivityPubHandle("https://examplegroup.test")).toBe("examplegroup");
    expect(deriveDefaultActivityPubHandle("https://notes.writer.example.org")).toBe("notes");
    expect(deriveDefaultActivityPubHandle("https://my-blog.writer.workers.dev")).toBe("my-blog");
    expect(deriveDefaultActivityPubHandle("http://localhost:8787")).toBe("me");
    expect(deriveDefaultActivityPubHandle("http://127.0.0.1:3030")).toBe("me");

    const statusRes = await h.request("/api/v1/status", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { site: { activitypubConfig: { handle: string } } };
    expect(statusJson.site.activitypubConfig.handle).toBe("example");
  });

  it("allows clearing author and falls back to the site name in templates and feeds", async () => {
    const patchRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Example Group", author: "" }),
    });
    expect(patchRes.status).toBe(200);
    const updated = (await patchRes.json()) as { title: string; author: string };
    expect(updated.title).toBe("Example Group");
    expect(updated.author).toBe("");

    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "New Single", markdown: "Out now." }),
    });

    const homeHtml = await (await h.request("/")).text();
    expect(homeHtml).toContain('<a class="p-name u-url" href="/">Example Group</a>');

    const jsonFeed = (await (await h.request("/feed.json")).json()) as {
      authors?: Array<{ name?: string }>;
    };
    expect(jsonFeed.authors?.[0]?.name).toBe("Example Group");
  });

  it("exposes titled articles and optional sitemap.xml.liquid overrides to custom themes", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ postsPerPage: 1 }),
    });

    const artRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Major Release",
        markdown: "Long-form announcement.",
        publishedAt: "2026-12-01T10:00:00.000Z",
      }),
    });
    const article = (await artRes.json()) as { urlPath: string };

    const noteRes1 = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Quick status update one.",
        publishedAt: "2026-12-02T10:00:00.000Z",
      }),
    });
    const note1 = (await noteRes1.json()) as { urlPath: string };

    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Quick status update two.",
        publishedAt: "2026-12-03T10:00:00.000Z",
      }),
    });

    await h.request("/api/v1/pages", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Privacy", slug: "privacy", markdown: "Policy text." }),
    });

    const putTheme = await h.request("/api/v1/themes/articles-only", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Articles Only",
        files: {
          "layout.liquid":
            '<!doctype html><html><head>{% if post and post.kind != "page" and post.title == blank %}<meta name="robots" content="noindex, follow">{% endif %}</head><body>{{ content }}</body></html>',
          "home.liquid":
            '<ul>{% for a in articles %}<li>{{ a.title }}</li>{% endfor %}</ul>',
          "post.liquid": "<article>{{ post.html }}</article>",
          "page.liquid": "<section>{{ page.html }}</section>",
          "public/news/index.liquid":
            '<ul class="news">{% for a in articles %}<li>{{ a.title }}</li>{% endfor %}</ul>',
          "sitemap.xml.liquid":
            '<?xml version="1.0" encoding="utf-8"?><urlset>{% for a in articles %}<url><loc>{{ base }}{{ a.urlPath }}</loc></url>{% endfor %}</urlset>',
        },
      }),
    });
    expect(putTheme.status).toBe(200);

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ themeId: "articles-only" }),
    });

    // Home still shows the titled article even though postsPerPage=1 and newer untitled notes exist
    const homeHtml = await (await h.request("/")).text();
    expect(homeHtml).toContain("<li>Major Release</li>");
    expect(homeHtml).not.toContain("Quick status update");
    expect(homeHtml).not.toContain("noindex");

    // Public /news/ template receives only titled articles
    const newsHtml = await (await h.request("/news/")).text();
    expect(newsHtml).toContain("<li>Major Release</li>");
    expect(newsHtml).not.toContain("Quick status update");
    expect(newsHtml).not.toContain("noindex");

    // Untitled note page emits noindex; titled article and static page do not
    const noteHtml = await (await h.request(note1.urlPath)).text();
    expect(noteHtml).toContain('<meta name="robots" content="noindex, follow">');

    const articleHtml = await (await h.request(article.urlPath)).text();
    expect(articleHtml).not.toContain("noindex");

    const privacyHtml = await (await h.request("/privacy/")).text();
    expect(privacyHtml).not.toContain("noindex");

    // Custom sitemap.xml.liquid lists only titled articles
    const sitemapRes = await h.request("/sitemap.xml");
    expect(sitemapRes.status).toBe(200);
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain(article.urlPath);
    expect(sitemapXml).not.toContain(note1.urlPath);
  });

  it("derives contrast-safe light/dark accent colours and applies Appearance display toggles", async () => {
    // Switch to dark-only Nocturne with a very dark charcoal accent (#2c2a27)
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        themeId: "nocturne",
        features: { activitypub: true },
        activitypubConfig: { handle: "band" },
        themeSettings: {
          accentColor: "#2c2a27",
          fontStyle: "sans",
          homePostStyle: "full",
          showReplies: true,
          showSyndicationLinks: true,
          showFeedLinks: true,
          showCategories: true,
        },
      }),
    });

    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Long Essay",
        markdown: "Opening paragraph.\n\n<!--more-->\n\nSecond hidden-in-summary paragraph.",
        categories: ["Music"],
        syndication: {
          mastodon: { status: "published", id: "12345", url: "https://social.example.org/@band/12345" },
          flickr: { status: "published", id: "999", url: "https://www.flickr.com/photos/band/999" },
        },
      }),
    });
    const post = (await postRes.json()) as { urlPath: string };

    // On Nocturne, #2c2a27 must NOT be injected raw onto dark background; it must be lifted to a readable light tint
    const homeHtml = await (await h.request("/")).text();
    expect(homeHtml).not.toContain("--link: #2c2a27");
    expect(homeHtml).toContain('--font-body: -apple-system, BlinkMacSystemFont');
    expect(homeHtml).toContain("Second hidden-in-summary paragraph.");

    // Native ActivityPub hides legacy Mastodon from "Also on" while keeping Flickr, and server-renders Replies prompt
    const postHtml = await (await h.request(post.urlPath)).text();
    expect(postHtml).toContain('<aside class="syndication">');
    expect(postHtml).toContain("Flickr");
    expect(postHtml).not.toContain('<li><a class="u-syndication" rel="syndication" href="https://social.example.org/@band/12345">Mastodon</a></li>');
    expect(postHtml).toContain('data-reply-handle="@band@example.test"');
    expect(postHtml).toContain("No replies yet. Reply on ");

    // Turn off Replies, Also on, Feed links and Categories in themeSettings
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        themeSettings: {
          accentColor: "",
          showReplies: false,
          showSyndicationLinks: false,
          showFeedLinks: false,
          showCategories: false,
          homePostStyle: "excerpts",
          fontStyle: "theme",
        },
      }),
    });

    const quietHomeHtml = await (await h.request("/")).text();
    expect(quietHomeHtml).not.toContain("Second hidden-in-summary paragraph.");
    expect(quietHomeHtml).not.toContain('class="nav-rss"');
    expect(quietHomeHtml).not.toContain(">JSON Feed</a>");
    // Feed auto-discovery stays intact in <head> even when visible links are hidden
    expect(quietHomeHtml).toContain('type="application/feed+json"');
    expect(quietHomeHtml).not.toContain('class="topic-bar"');
    expect(quietHomeHtml).not.toContain("/_sumi/replies.js");

    const quietPostHtml = await (await h.request(post.urlPath)).text();
    expect(quietPostHtml).not.toContain('<aside class="syndication">');
    expect(quietPostHtml).not.toContain('class="webmentions sumi-comments"');
    expect(quietPostHtml).not.toContain('class="categories"');
    // Hidden microformat u-syndication still preserved for IndieWeb tools
    expect(quietPostHtml).toContain('class="u-syndication" rel="syndication" hidden');
  });

  it("publishes Markdown counterparts (/index.md and *.md) and negotiates Accept: text/markdown out of the box", async () => {
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    const articleRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Markdown [Ready] Essay",
        markdown: "Clean **Markdown** body.",
        photos: [{ url: "/media/2026/12/photo.jpg", alt: "Sunset [view]" }],
        videos: [{ url: "/media/2026/12/clip.mp4", alt: "Demo clip" }],
        status: "published",
      }),
    });
    expect(articleRes.status).toBe(201);
    const article = (await articleRes.json()) as { urlPath: string };

    const noteRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        markdown: "Just a quick untitled note.",
        status: "published",
      }),
    });
    expect(noteRes.status).toBe(201);
    const note = (await noteRes.json()) as { urlPath: string };

    const pageRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        kind: "page",
        slug: "colophon",
        title: "Colophon",
        markdown: "Built with Sumi.",
        status: "published",
      }),
    });
    expect(pageRes.status).toBe(201);

    const draftRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Secret Draft",
        markdown: "Never leak this.",
        status: "draft",
      }),
    });
    expect(draftRes.status).toBe(201);
    const draft = (await draftRes.json()) as { urlPath: string };

    // 1. HTML pages advertise <link rel="alternate" type="text/markdown"> and Vary: Accept
    const homeHtmlRes = await h.request("/");
    expect(homeHtmlRes.status).toBe(200);
    expect(homeHtmlRes.headers.get("vary")).toContain("Accept");
    expect(await homeHtmlRes.text()).toContain('<link rel="alternate" type="text/markdown" href="/index.md">');

    const articleMdPath = `${article.urlPath.replace(/\/+$/, "")}.md`;
    const articleHtmlRes = await h.request(article.urlPath);
    expect(articleHtmlRes.status).toBe(200);
    expect(articleHtmlRes.headers.get("vary")).toContain("Accept");
    expect(await articleHtmlRes.text()).toContain(`<link rel="alternate" type="text/markdown" href="${articleMdPath}">`);

    const pageHtmlRes = await h.request("/colophon/");
    expect(pageHtmlRes.status).toBe(200);
    expect(pageHtmlRes.headers.get("vary")).toContain("Accept");
    expect(await pageHtmlRes.text()).toContain('<link rel="alternate" type="text/markdown" href="/colophon.md">');

    // 2. Direct /index.md, post .md and page .md endpoints
    const indexMdRes = await h.request("/index.md");
    expect(indexMdRes.status).toBe(200);
    expect(indexMdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(indexMdRes.headers.get("access-control-allow-origin")).toBe("*");
    const indexMd = await indexMdRes.text();
    expect(indexMd).toContain("# Test Journal");
    expect(indexMd).toContain(`## [Markdown \\[Ready\\] Essay](<${articleMdPath}>)`);
    expect(indexMd).toContain("Just a quick untitled note.");
    expect(indexMd).not.toContain("Secret Draft");

    const articleMdRes = await h.request(articleMdPath);
    expect(articleMdRes.status).toBe(200);
    expect(articleMdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const articleMd = await articleMdRes.text();
    expect(articleMd).toContain("# Markdown [Ready] Essay");
    expect(articleMd).toContain("Clean **Markdown** body.");
    expect(articleMd).toContain("![Sunset \\[view\\]](/media/2026/12/photo.jpg)");
    expect(articleMd).toContain('<video controls playsinline aria-label="Demo clip" src="/media/2026/12/clip.mp4"></video>');

    const noteMdRes = await h.request(`${note.urlPath.replace(/\/+$/, "")}.md`);
    expect(noteMdRes.status).toBe(200);
    expect(await noteMdRes.text()).toBe("Just a quick untitled note.\n");

    const pageMdRes = await h.request("/colophon.md");
    expect(pageMdRes.status).toBe(200);
    expect(await pageMdRes.text()).toBe("# Colophon\n\nBuilt with Sumi.\n");

    // 3. Drafts never leak on .md or via Accept: text/markdown
    const draftMdPath = `${draft.urlPath.replace(/\/+$/, "")}.md`;
    expect((await h.request(draftMdPath)).status).toBe(404);
    expect((await h.request(draft.urlPath, { headers: { accept: "text/markdown" } })).status).toBe(404);

    // 4. Content negotiation via Accept: text/markdown (and q=0 opt-out)
    const negHome = await h.request("/", { headers: { accept: "text/html;q=0.9, text/markdown;q=1.0" } });
    expect(negHome.status).toBe(200);
    expect(negHome.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(negHome.headers.get("vary")).toContain("Accept");
    expect(await negHome.text()).toBe(indexMd);

    const negArticle = await h.request(article.urlPath, { headers: { accept: "text/markdown" } });
    expect(negArticle.status).toBe(200);
    expect(negArticle.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(negArticle.headers.get("vary")).toContain("Accept");
    expect(await negArticle.text()).toBe(articleMd);

    const negPage = await h.request("/colophon/", { headers: { accept: "text/x-markdown" } });
    expect(negPage.status).toBe(200);
    expect(negPage.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await negPage.text()).toBe("# Colophon\n\nBuilt with Sumi.\n");

    const qZeroRes = await h.request(article.urlPath, { headers: { accept: "text/markdown;q=0, text/html" } });
    expect(qZeroRes.status).toBe(200);
    expect(qZeroRes.headers.get("content-type")).toContain("text/html");

    // 5. CORS OPTIONS preflight on .md endpoints
    const optIndex = await h.request("/index.md", { method: "OPTIONS" });
    expect(optIndex.status).toBe(204);
    expect(optIndex.headers.get("access-control-allow-origin")).toBe("*");

    const optPage = await h.request("/colophon.md", { method: "OPTIONS" });
    expect(optPage.status).toBe(204);
    expect(optPage.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("does not duplicate images or videos when media appears in both Markdown and structured post.photos/videos", async () => {
    const res = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Inline photo:\n\n![Inline alt](/media/2026/12/inline-once.jpg)",
        photos: [
          { url: "/media/2026/12/inline-once.jpg", alt: "Inline alt" },
          { url: "/media/2026/12/gallery-only.jpg", alt: "Gallery only" },
        ],
        status: "published",
      }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { urlPath: string };

    const html = await (await h.request(created.urlPath)).text();
    const inlineMatches = html.match(/\/media\/2026\/12\/inline-once\.jpg/g) ?? [];
    expect(inlineMatches.length).toBe(1);
    expect(html).toContain("/media/2026/12/gallery-only.jpg");
  });

  it("uses site.avatar as favicon and apple-touch-icon across built-in themes, custom themes and /favicon.ico fallback", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ avatar: "/media/2026/12/avatar.jpg" }),
    });

    // 1. Built-in theme emits both icon and apple-touch-icon
    const homeHtml = await (await h.request("/")).text();
    expect(homeHtml).toContain('<link rel="icon" href="/media/2026/12/avatar.jpg">');
    expect(homeHtml).toContain('<link rel="apple-touch-icon" href="/media/2026/12/avatar.jpg">');

    // 2. /favicon.ico and /apple-touch-icon.png fall back to site.avatar when the theme has no public/favicon.ico
    const favRes = await h.request("/favicon.ico", { redirect: "manual" });
    expect(favRes.status).toBe(302);
    expect(favRes.headers.get("location")).toBe("/media/2026/12/avatar.jpg");

    const touchRes = await h.request("/apple-touch-icon.png", { redirect: "manual" });
    expect(touchRes.status).toBe(302);
    expect(touchRes.headers.get("location")).toBe("/media/2026/12/avatar.jpg");

    // 3. Custom theme without <link rel="icon"> gets site.avatar auto-injected; theme public/favicon.ico overrides fallback
    const icoBytes = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
    const putTheme = await h.request("/api/v1/themes/custom-fav", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Custom Fav",
        manifest: { id: "custom-fav", name: "Custom Fav", version: "1.0.0" },
        files: {
          "layout.liquid": "<!doctype html><html><head><title>{{ site.title }}</title></head><body>{{ content }}</body></html>",
          "home.liquid": "<main>Hi</main>",
          "public/favicon.ico": encodeThemeBinary(icoBytes),
        },
      }),
    });
    expect(putTheme.status).toBe(200);
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ themeId: "custom-fav" }),
    });

    const customHomeHtml = await (await h.request("/")).text();
    expect(customHomeHtml).toContain('<link rel="icon" href="/media/2026/12/avatar.jpg">');
    expect(customHomeHtml).toContain('<link rel="apple-touch-icon" href="/media/2026/12/avatar.jpg">');

    const customFavRes = await h.request("/favicon.ico", { redirect: "manual" });
    expect(customFavRes.status).toBe(200);
    expect(new Uint8Array(await customFavRes.arrayBuffer())).toEqual(icoBytes);
  });
});
