import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Phase 0: IndieAuth sumi_api, Collections, Wishlist Reservations and Lens-aware Following", () => {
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

  it("exposes sumi_api in IndieAuth metadata, persists site categories, and reports capabilities on /api/v1/status", async () => {
    const metaRes = await h.request("/.well-known/oauth-authorization-server");
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as { sumi_api: string; scopes_supported: string[] };
    expect(meta.sumi_api).toMatch(/\/api\/v1$/);
    expect(meta.scopes_supported).toContain("admin");

    const patchRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ categories: ["Notes", "Guitars", "Notes"] }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { categories: string[] };
    expect(patched.categories).toEqual(["Notes", "Guitars"]);

    const status = (await (
      await h.request("/api/v1/status", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as {
      capabilities: {
        collectionsEnabled: boolean;
        reservationsEnabled: boolean;
        configuredSyndicationProviders: Record<string, boolean>;
      };
      site: { categories: string[] };
    };
    expect(status.capabilities.collectionsEnabled).toBe(true);
    expect(status.capabilities.reservationsEnabled).toBe(true);
    expect(typeof status.capabilities.configuredSyndicationProviders.mastodon).toBe("boolean");
    expect(status.site.categories).toEqual(["Notes", "Guitars"]);
  });

  it("manages Collections, public/unlisted pages, Wishlist Reservations with revealAt privacy, and export parity", async () => {
    // 1. Create unlisted Wishlist with reservations and a public Reading list
    const wishRes = await h.request("/api/v1/collections", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "wishlist",
        title: "Wishlist",
        visibility: "unlisted",
        navigation: false,
        layout: "grid",
        groupBy: "category",
        reservations: { enabled: true, defaultRevealDate: "2099-12-25" },
        fields: [
          { key: "category", label: "Category", type: "text" },
          { key: "price", label: "Price", type: "text" },
          { key: "url", label: "Link", type: "url" },
        ],
      }),
    });
    expect(wishRes.status).toBe(201);

    const readRes = await h.request("/api/v1/collections", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "reading",
        title: "Reading",
        visibility: "public",
        layout: "list",
      }),
    });
    expect(readRes.status).toBe(201);

    // 2. Add items: single quantity (surprise future reveal) + explicit past reveal item
    const item1Res = await h.request("/api/v1/collections/wishlist/items", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Electric Guitar",
        fields: { category: "Guitars", price: "£999", url: "https://example.com/guitar" },
        markdown: "Butterscotch blonde.",
      }),
    });
    expect(item1Res.status).toBe(201);
    const item1 = (await item1Res.json()) as { slug: string };

    const item2Res = await h.request("/api/v1/collections/wishlist/items", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Coffee Grinder",
        fields: { quantity: 2, reveal_at: "2020-01-01" },
      }),
    });
    expect(item2Res.status).toBe(201);
    const item2 = (await item2Res.json()) as { slug: string };

    // 3. Sitemap lists public /reading/ and excludes unlisted /wishlist/
    const sitemap = await (await h.request("/sitemap.xml")).text();
    expect(sitemap).toContain("/reading/");
    expect(sitemap).not.toContain("/wishlist/");

    // 4. Unlisted page renders noindex and Reserve button
    const wishHtml = await (await h.request("/wishlist/")).text();
    expect(wishHtml).toContain('name="robots" content="noindex, nofollow"');
    expect(wishHtml).toContain("Electric Guitar");
    expect(wishHtml).toContain('<h2 class="group-heading">Guitars</h2>');
    expect(wishHtml).not.toContain("Category: Guitars");
    expect(wishHtml).toContain("Price: £999");
    expect(wishHtml).toContain("Reserve");

    // A theme without collection.liquid still supplies the layout, CSS and navigation.
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const theme = await h.request("/api/v1/themes/blue-list", {
      method: "PUT", headers,
      body: JSON.stringify({
        name: "Blue list",
        manifest: { id: "blue-list", name: "Blue list", version: "1.0.0", feedAccentColor: "#23a6d5" },
        files: {
          "layout.liquid": "<!doctype html><html><head><title>{{ meta.title | escape }}</title></head>" +
            "<body><nav>{{ theme.id }}</nav>{{ content }}<footer>Theme footer</footer></body></html>",
          "home.liquid": "Home",
        },
      }),
    });
    expect(theme.status).toBe(200);
    await h.request("/api/v1/site", { method: "PATCH", headers, body: JSON.stringify({ themeId: "blue-list" }) });
    const themed = await (await h.request("/wishlist/")).text();
    expect(themed).toContain("<nav>blue-list</nav>");
    expect(themed).toContain("<footer>Theme footer</footer>");
    expect(themed).toContain("--col-accent: var(--link, var(--accent, #23a6d5))");
    expect(themed).toContain('id="res-dialog"');
    expect(themed).toContain('data-sumi-track href="/wishlist/"');
    expect(themed).toContain('name="robots" content="noindex, nofollow"');
    expect(themed.match(/<!doctype html>/gi)).toHaveLength(1);
    expect(themed).not.toContain("#9a3b26");
    expect(await (await h.request("/reading/")).text()).toContain("<nav>blue-list</nav>");

    // 5. Public visitor reserves item1 (single quantity, defaultRevealDate 2099-12-25)
    const r1Res = await h.request("/_sumi/collections/wishlist/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: item1.slug, name: "Sample Guest", email: "guest@example.org" }),
    });
    expect(r1Res.status).toBe(201);
    const r1 = (await r1Res.json()) as { id: string; cancelToken: string };
    expect(r1.cancelToken).toBeTruthy();
    const check = await h.request("/_sumi/collections/wishlist/public-status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(["expired", r1.cancelToken]),
    });
    expect(check.headers.get("cache-control")).toBe("no-store");
    const status = await check.text();
    expect(JSON.parse(status).matches).toEqual([null, item1.slug]);
    expect(status).not.toContain(r1.cancelToken);
    expect(status).not.toContain("Sample Guest");

    // Second reservation on single-quantity item fails with 409
    const r1Dup = await h.request("/_sumi/collections/wishlist/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: item1.slug, name: "Someone Else" }),
    });
    expect(r1Dup.status).toBe(409);

    // Owner checks revealed reservations -> item1 stays hidden because reveal date is in 2099
    const revealed1 = (await (
      await h.request("/_sumi/collections/wishlist/reservations", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { reservations: Record<string, unknown[]> };
    expect(revealed1.reservations[item1.slug]).toBeUndefined();

    // Owner edit/delete guard knows item1 is reserved without spoiling who
    const guard1 = (await (
      await h.request(`/_sumi/collections/wishlist/reservations/${item1.slug}/status`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { reserved: boolean };
    expect(guard1.reserved).toBe(true);

    // Public visitor reserves item2 (reveal_at 2020-01-01 -> immediately revealed to owner)
    const r2Res = await h.request("/_sumi/collections/wishlist/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: item2.slug, name: "Alice" }),
    });
    expect(r2Res.status).toBe(201);
    const r2 = (await r2Res.json()) as { id: string };

    const revealed2 = (await (
      await h.request("/_sumi/collections/wishlist/reservations", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { reservations: Record<string, Array<{ id: string; name: string }>> };
    expect(revealed2.reservations[item2.slug]).toHaveLength(1);
    expect(revealed2.reservations[item2.slug]![0]!.name).toBe("Alice");

    // Visitor cancels item1 with cancelToken
    const cancelRes = await h.request("/_sumi/collections/wishlist/reservations/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: item1.slug, cancelToken: r1.cancelToken }),
    });
    expect(cancelRes.status).toBe(200);

    const guard1After = (await (
      await h.request(`/_sumi/collections/wishlist/reservations/${item1.slug}/status`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { reserved: boolean };
    expect(guard1After.reserved).toBe(false);

    // Owner clears item2 reservation
    const clearRes = await h.request(`/_sumi/collections/wishlist/reservations/${item2.slug}?id=${encodeURIComponent(r2.id)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(clearRes.status).toBe(200);

    // Export bundle contains collections markdown + config
    const exportJson = (await (
      await h.request("/api/v1/export", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { files: Array<{ path: string; content: string }> };
    expect(exportJson.files.some((f) => f.path === `content/collections/wishlist/${item1.slug}.md`)).toBe(true);
    const sumiJsonFile = exportJson.files.find((f) => f.path === "sumi.json");
    expect(sumiJsonFile?.content).toContain('"wishlist"');

    // Anything other than a full item is a plain error, never shown as "already reserved"
    await h.executeDb("DROP TABLE collection_reservations");
    const broken = await h.request("/_sumi/collections/wishlist/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: item2.slug, name: "Someone" }),
    });
    expect(broken.status).toBe(500);
    expect(await broken.json()).toEqual({ error: "server_error", message: "Could not reserve this item. Please try again." });
  });

  it("keeps lens_only feeds out of ActivityPub/ATProto follows, promotes/demotes cleanly, and syncs Lenses", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://writer.example.org",
        features: { activitypub: true, atprotoPds: true },
        activitypubConfig: { handle: "writer" },
        pdsConfig: { did: "did:web:writer.example.org", handle: "writer.example.org" },
      }),
    });

    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://wire.example/.well-known/atproto-did") {
        return new Response("did:plc:wire123", { status: 200 });
      }
      if (url === "https://wire.example/" || url === "https://wire.example") {
        return new Response(
          JSON.stringify({
            id: "https://wire.example/actor",
            type: "Person",
            preferredUsername: "wire",
            inbox: "https://wire.example/inbox",
          }),
          { status: 200, headers: { "content-type": "application/activity+json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    // 1. Add as lens_only -> NO ActivityPub or ATProto follow created
    const lensOnlyRes = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://wire.example/",
        feedUrl: "https://wire.example/rss.xml",
        displayName: "Wire News",
        role: "lens_only",
      }),
    });
    expect(lensOnlyRes.status).toBe(201);
    const lensOnlyJson = (await lensOnlyRes.json()) as {
      items: Array<{ kind: string; role: string }>;
    };
    expect(lensOnlyJson.items).toHaveLength(1);
    expect(lensOnlyJson.items[0]!.kind).toBe("rss");
    expect(lensOnlyJson.items[0]!.role).toBe("lens_only");

    // PDS repo has zero app.bsky.graph.follow records
    const pdsBefore = (await (
      await h.request("/xrpc/com.atproto.repo.listRecords?repo=did:web:writer.example.org&collection=app.bsky.graph.follow")
    ).json()) as { records: unknown[] };
    expect(pdsBefore.records).toHaveLength(0);

    // 2. Promote to standalone -> discovers AP & ATProto and removes old lens_only placeholder
    const promoteRes = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://wire.example/",
        feedUrl: "https://wire.example/rss.xml",
        role: "standalone",
      }),
    });
    expect(promoteRes.status).toBe(201);
    const allAfterPromote = (await (
      await h.request("/api/v1/following", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { items: Array<{ kind: string; role: string }> };
    expect(allAfterPromote.items.map((i) => i.kind).sort()).toEqual(["activitypub", "atproto", "rss"]);

    // 3. Demote back to lens_only -> undoes AP & ATProto follows cleanly
    const demoteRes = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://wire.example/",
        feedUrl: "https://wire.example/rss.xml",
        role: "lens_only",
      }),
    });
    expect(demoteRes.status).toBe(200);
    expect(await h.queryDb("SELECT kind, role FROM following")).toEqual([{ kind: "rss", role: "lens_only" }]);

    const pdsAfter = (await (
      await h.request("/xrpc/com.atproto.repo.listRecords?repo=did:web:writer.example.org&collection=app.bsky.graph.follow")
    ).json()) as { records: unknown[] };
    expect(pdsAfter.records).toHaveLength(0);

    // 4. Lenses CRUD
    const putLens = await h.request("/api/v1/lenses/lens-world", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "World News",
        sourceFeedUrls: ["https://wire.example/rss.xml"],
        keywords: ["climate", "energy"],
        paused: false,
      }),
    });
    expect(putLens.status).toBe(200);

    const lenses = (await (
      await h.request("/api/v1/lenses", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { items: Array<{ id: string; title: string; keywords: string[] }> };
    expect(lenses.items).toHaveLength(1);
    expect(lenses.items[0]!.title).toBe("World News");
    expect(lenses.items[0]!.keywords).toEqual(["climate", "energy"]);

    const delLens = await h.request("/api/v1/lenses/lens-world", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(delLens.status).toBe(200);
  });

  it("protects list item images from abandoned media sweeps and prunes them on replace or delete", async () => {
    const upload = async (name: string) => {
      const form = new FormData();
      form.append("file", new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], name, { type: "image/jpeg" }));
      const res = await h.request("/api/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string; path: string; url: string };
    };

    const cover1 = await upload("list-cover-1.jpg");
    const bodyImg = await upload("list-body.jpg");
    const orphan = await upload("abandoned.jpg");

    await h.request("/api/v1/collections", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "wishlist", title: "Wishlist" }),
    });
    const createItem = await h.request("/api/v1/collections/wishlist/items", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        slug: "kettle",
        title: "Kettle",
        fields: { image: cover1.path },
        markdown: `Photo: ![Kettle](${bodyImg.path})`,
      }),
    });
    expect(createItem.status).toBe(201);

    // Scheduled cron sweep far in the future keeps BOTH list images and deletes only the orphan
    const summary = await h.runScheduled("2027-01-01T00:00:00.000Z");
    expect(summary.prunedMedia).toBe(1);
    expect((await h.request(cover1.path)).status).toBe(200);
    expect((await h.request(bodyImg.path)).status).toBe(200);
    expect((await h.request(orphan.path)).status).toBe(404);

    // Replacing the item's image prunes the old cover immediately
    const cover2 = await upload("list-cover-2.jpg");
    const updateItem = await h.request("/api/v1/collections/wishlist/items/kettle", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        fields: { image: cover2.path },
        markdown: `Photo: ![Kettle](${bodyImg.path})`,
      }),
    });
    expect(updateItem.status).toBe(200);
    expect((await h.request(cover1.path)).status).toBe(404);
    expect((await h.request(cover2.path)).status).toBe(200);

    // Deleting the entire collection prunes all remaining unreferenced item images
    const delCol = await h.request("/api/v1/collections/wishlist", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(delCol.status).toBe(204);
    expect((await h.request(cover2.path)).status).toBe(404);
    expect((await h.request(bodyImg.path)).status).toBe(404);
  });

  it("strips redundant mastodon/bluesky syndication when ActivityPub or ATProto PDS is enabled while keeping Pixelfed and Buffer", async () => {
    const res = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { syndication: true, activitypub: true, atprotoPds: true },
        syndicationConfig: {
          targets: ["mastodon", "bluesky", "pixelfed", "buffer:x", "buffer:linkedin"],
          settings: {},
        },
      }),
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { syndicationConfig: { targets: string[] } };
    expect(updated.syndicationConfig.targets).toEqual(["pixelfed", "buffer:x", "buffer:linkedin"]);
  });

  it("supports Sumi v2 wishlist parity: reveal date opt-out, honeypot, unlimited quantity and auto-hide after reveal", async () => {
    await h.request("/api/v1/collections", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "gifts",
        title: "Gift Ideas",
        visibility: "unlisted",
        layout: "grid",
        reservations: { enabled: true, defaultRevealDate: "2099-12-25" },
      }),
    });

    const addItem = async (title: string, fields: Record<string, unknown>) => {
      const res = await h.request("/api/v1/collections/gifts/items", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ title, fields }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { slug: string };
    };

    const socks = await addItem("Warm Socks", { quantity: "unlimited" });
    const mug = await addItem("Ceramic Mug", { quantity: 1 });
    const book = await addItem("Art Book", { quantity: 1 });

    // Rendered page includes reveal date checkbox/input and defaultRevealDate
    const htmlBefore = await (await h.request("/gifts/")).text();
    expect(htmlBefore).toContain("Hide who reserved it until a date");
    expect(htmlBefore).toContain('type="date"');
    expect(htmlBefore).toContain("2099-12-25");

    // Honeypot rejects bot submission
    const botRes = await h.request("/_sumi/collections/gifts/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: mug.slug, name: "Bot", website: "https://spam.invalid" }),
    });
    expect(botRes.status).toBe(400);

    // Invalid reveal date returns 400
    const badDateRes = await h.request("/_sumi/collections/gifts/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: mug.slug, name: "Alex", revealAt: "not-a-date" }),
    });
    expect(badDateRes.status).toBe(400);

    // Unlimited item accepts multiple reservations and stays available & visible
    for (const person of ["Sam", "Pat", "Jo"]) {
      const res = await h.request("/_sumi/collections/gifts/reservations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug: socks.slug, name: person, revealAt: "2020-01-01" }),
      });
      expect(res.status).toBe(201);
      const data = (await res.json()) as { available: boolean; reserved: boolean; hidden: boolean; limit: number | null };
      expect(data.limit).toBeNull();
      expect(data.available).toBe(true);
      expect(data.reserved).toBe(false);
      expect(data.hidden).toBe(false);
    }

    // Explicit opt-out (revealAt: null) does NOT inherit defaultRevealDate -> immediately revealed, NOT auto-hidden
    const mugRes = await h.request("/_sumi/collections/gifts/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: mug.slug, name: "Taylor", revealAt: null }),
    });
    expect(mugRes.status).toBe(201);
    const mugData = (await mugRes.json()) as { reserved: boolean; hidden: boolean; cancelToken: string };
    expect(mugData.reserved).toBe(true);
    expect(mugData.hidden).toBe(false);

    // Past revealAt on a fully reserved item marks it hidden: true
    const bookRes = await h.request("/_sumi/collections/gifts/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: book.slug, name: "Chris", revealAt: "2020-01-01" }),
    });
    expect(bookRes.status).toBe(201);
    const bookData = (await bookRes.json()) as { reserved: boolean; hidden: boolean; cancelToken: string };
    expect(bookData.reserved).toBe(true);
    expect(bookData.hidden).toBe(true);

    // Public status reports hidden: true for book, hidden: false for mug & socks
    const pubStatus = (await (await h.request("/_sumi/collections/gifts/public-status")).json()) as {
      items: Record<string, { hidden: boolean; available: boolean; count: number }>;
    };
    expect(pubStatus.items[book.slug]?.hidden).toBe(true);
    expect(pubStatus.items[mug.slug]?.hidden).toBe(false);
    expect(pubStatus.items[socks.slug]?.available).toBe(true);
    expect(pubStatus.items[socks.slug]?.count).toBe(3);

    // Unreserving book makes it visible and available again
    const unres = await h.request("/_sumi/collections/gifts/reservations/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: book.slug, cancelToken: bookData.cancelToken }),
    });
    expect(unres.status).toBe(200);
    const unresData = (await unres.json()) as { count: number; available: boolean; hidden: boolean };
    expect(unresData.count).toBe(0);
    expect(unresData.available).toBe(true);
    expect(unresData.hidden).toBe(false);
  });

  it("exposes public collections with sorted published items to theme templates while excluding unlisted collections and drafts", async () => {
    // Public releases collection sorted newest-first by release_date
    const relRes = await h.request("/api/v1/collections", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "releases",
        title: "Releases",
        path: "/releases/",
        visibility: "public",
        sortBy: "release_date",
        sortOrder: "desc",
        fields: [
          { key: "release_date", label: "Release Date", type: "date" },
          { key: "bandcamp", label: "Bandcamp", type: "url" },
        ],
      }),
    });
    expect(relRes.status).toBe(201);

    await h.request("/api/v1/collections/releases/items", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        slug: "older-ep",
        title: "Older EP",
        status: "published",
        fields: { release_date: "2025-05-01", bandcamp: "https://music.example.org/older" },
      }),
    });
    await h.request("/api/v1/collections/releases/items", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        slug: "newer-single",
        title: "Newer Single",
        status: "published",
        fields: { release_date: "2026-10-15", bandcamp: "https://music.example.org/newer" },
      }),
    });
    await h.request("/api/v1/collections/releases/items", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        slug: "unreleased-demo",
        title: "Unreleased Demo",
        status: "draft",
        fields: { release_date: "2027-01-01" },
      }),
    });

    // Unlisted collection that must NEVER leak into home.liquid
    const secretRes = await h.request("/api/v1/collections", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "secret_list",
        title: "Secret List",
        visibility: "unlisted",
      }),
    });
    expect(secretRes.status).toBe(201);
    await h.request("/api/v1/collections/secret_list/items", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Hidden Gift", status: "published" }),
    });

    // Install custom theme using collections.releases.items and a fragment collection.liquid
    const themeRes = await h.request("/api/v1/themes/col-test", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Collection Test",
        manifest: { id: "col-test", name: "Collection Test", version: "1.0.0" },
        files: {
          "layout.liquid": "<!doctype html><html><head><title>{{ meta.title }}</title></head><body data-theme='{{ theme.id }}'>{{ content }}</body></html>",
          "home.liquid":
            "<ol>{% for r in collections.releases.items %}<li>{{ r.title }}|{{ r.fields.bandcamp }}</li>{% endfor %}</ol>" +
            "<div id='names'>{% for c in collectionList %}{{ c.name }},{% endfor %}</div>" +
            "{% if collections.secret_list %}LEAKED{% endif %}",
          "collection.liquid": "<section id='col'><h1>{{ collection.title }}</h1>{% for it in items %}<span>{{ it.title }}</span>{% endfor %}</section>",
        },
      }),
    });
    expect(themeRes.status).toBe(200);

    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ themeId: "col-test" }),
    });

    const homeHtml = await (await h.request("/")).text();
    expect(homeHtml).toContain("Newer Single|https://music.example.org/newer");
    expect(homeHtml).toContain("Older EP|https://music.example.org/older");
    expect(homeHtml.indexOf("Newer Single")).toBeLessThan(homeHtml.indexOf("Older EP"));
    expect(homeHtml).not.toContain("Unreleased Demo");
    expect(homeHtml).not.toContain("secret_list");
    expect(homeHtml).not.toContain("LEAKED");

    const colHtml = await (await h.request("/releases/")).text();
    expect(colHtml).toContain("data-theme='col-test'");
    expect(colHtml).toContain("<section id='col'><h1>Releases</h1><span>Newer Single</span><span>Older EP</span></section>");
    expect(colHtml).not.toContain("Unreleased Demo");
  });

  it("auto-creates and non-destructively reconciles collections declared in theme.json on activation and active-theme updates", async () => {
    // 1. Upload a theme that declares a `releases` collection (not activated yet -> collection should not be created yet)
    const put1 = await h.request("/api/v1/themes/band-theme", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Band Theme",
        manifest: {
          id: "band-theme",
          name: "Band Theme",
          version: "1.0.0",
          collections: [
            {
              name: "releases",
              title: "Releases",
              path: "/releases/",
              visibility: "public",
              navigation: false,
              layout: "grid",
              sortBy: "release_date",
              sortOrder: "desc",
              fields: [
                { key: "release_date", label: "Release date", type: "date" },
                { key: "format", label: "Format", type: "select", options: ["Single", "EP"] },
                { key: "bandcamp", label: "Bandcamp", type: "url" },
              ],
            },
          ],
        },
        files: {
          "layout.liquid": "<!doctype html><html><body>{{ content }}</body></html>",
          "home.liquid": "<main>Band</main>",
        },
      }),
    });
    expect(put1.status).toBe(200);

    const beforeActivate = await h.request("/api/v1/collections/releases", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(beforeActivate.status).toBe(404);

    // 2. Activate the theme -> `releases` collection is created automatically
    const act = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ themeId: "band-theme" }),
    });
    expect(act.status).toBe(200);

    const afterActivate = (await (
      await h.request("/api/v1/collections/releases", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as {
      collection: {
        name: string;
        path: string;
        sortBy: string | null;
        sortOrder: string;
        fields: Array<{ key: string; type: string; options?: string[] }>;
      };
    };
    expect(afterActivate.collection.name).toBe("releases");
    expect(afterActivate.collection.path).toBe("/releases/");
    expect(afterActivate.collection.sortBy).toBe("release_date");
    expect(afterActivate.collection.sortOrder).toBe("desc");
    expect(afterActivate.collection.fields.map((f) => f.key)).toEqual(["release_date", "format", "bandcamp"]);

    // 3. Add a published item and customise the collection (add a user field + create a mismatched type + remove sortBy)
    await h.request("/api/v1/collections/releases/items", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        slug: "example-track",
        title: "Example Track",
        fields: { release_date: "2026-09-18", producer: "Example Studio" },
      }),
    });
    await h.request("/api/v1/collections/releases", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        sortBy: "",
        fields: [
          { key: "format", label: "Format", type: "text" },
          { key: "producer", label: "Producer", type: "text" },
        ],
      }),
    });

    // 4. Update the active theme with an extra `vinyl` field + extra `Album` option -> reconciles automatically without losing item or user field
    const put2 = await h.request("/api/v1/themes/band-theme", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Band Theme",
        manifest: {
          id: "band-theme",
          name: "Band Theme",
          version: "1.1.0",
          collections: [
            {
              name: "releases",
              title: "Releases",
              sortBy: "release_date",
              sortOrder: "desc",
              fields: [
                { key: "release_date", label: "Release date", type: "date" },
                { key: "format", label: "Format", type: "select", options: ["Single", "EP", "Album"] },
                { key: "bandcamp", label: "Bandcamp", type: "url" },
                { key: "vinyl", label: "Vinyl", type: "url" },
              ],
            },
          ],
        },
        files: {
          "layout.liquid": "<!doctype html><html><body>{{ content }}</body></html>",
          "home.liquid": "<main>Band v2</main>",
        },
      }),
    });
    expect(put2.status).toBe(200);

    const reconciled = (await (
      await h.request("/api/v1/collections/releases", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as {
      collection: {
        sortBy: string | null;
        sortOrder: string;
        fields: Array<{ key: string; type: string; options?: string[] }>;
      };
      items: Array<{ slug: string; fields: Record<string, unknown> }>;
    };
    expect(reconciled.collection.sortBy).toBe("release_date");
    expect(reconciled.collection.sortOrder).toBe("desc");
    const byKey = Object.fromEntries(reconciled.collection.fields.map((f) => [f.key, f]));
    expect(byKey.producer?.type).toBe("text");
    expect(byKey.format?.type).toBe("select");
    expect(byKey.format?.options).toEqual(["Single", "EP", "Album"]);
    expect(byKey.bandcamp?.type).toBe("url");
    expect(byKey.vinyl?.type).toBe("url");
    expect(reconciled.items).toHaveLength(1);
    expect(reconciled.items[0]?.slug).toBe("example-track");

    // 5. Deactivating the theme leaves the collection and its items intact
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ themeId: "editorial" }),
    });
    const afterDeactivate = (await (
      await h.request("/api/v1/collections/releases", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { items: unknown[] };
    expect(afterDeactivate.items).toHaveLength(1);
  });
});
