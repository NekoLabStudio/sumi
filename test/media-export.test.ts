import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { crc32, readStoredZipArchive } from "../src/content/zip.js";
import { S3MediaStore } from "../src/storage/s3.js";
import { createTestHarness, type TestHarness } from "./setup.js";

/**
 * Generates a valid uncompressed PNG of arbitrary width x height (pure TS, no deps).
 * Uses PNG deflate stored blocks so `@cf-wasm/photon` decodes and resizes it cleanly.
 */
function makeSolidPng(width: number, height: number): Uint8Array {
  const rowLen = 1 + width * 4;
  const raw = new Uint8Array(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const p = base + 1 + x * 4;
      raw[p] = 154;
      raw[p + 1] = 59;
      raw[p + 2] = 38;
      raw[p + 3] = 255;
    }
  }

  // Build zlib stream with uncompressed deflate blocks (max 65535 bytes per block)
  const blocks: Uint8Array[] = [];
  blocks.push(new Uint8Array([0x78, 0x01])); // zlib header (CMF, FLG)
  let offset = 0;
  while (offset < raw.length) {
    const chunkLen = Math.min(65535, raw.length - offset);
    const isLast = offset + chunkLen >= raw.length ? 1 : 0;
    const header = new Uint8Array(5);
    header[0] = isLast;
    header[1] = chunkLen & 0xff;
    header[2] = (chunkLen >>> 8) & 0xff;
    const nlen = ~chunkLen & 0xffff;
    header[3] = nlen & 0xff;
    header[4] = (nlen >>> 8) & 0xff;
    blocks.push(header, raw.subarray(offset, offset + chunkLen));
    offset += chunkLen;
  }

  // Adler-32 checksum
  let a = 1;
  let b = 0;
  for (let i = 0; i < raw.length; i++) {
    a = (a + raw[i]!) % 65521;
    b = (b + a) % 65521;
  }
  const adler = new Uint8Array(4);
  new DataView(adler.buffer).setUint32(0, ((b << 16) | a) >>> 0, false);
  blocks.push(adler);

  const idatSize = blocks.reduce((acc, item) => acc + item.length, 0);
  const idatData = new Uint8Array(idatSize);
  let pos = 0;
  for (const blk of blocks) {
    idatData.set(blk, pos);
    pos += blk.length;
  }

  function chunk(type: string, data: Uint8Array): Uint8Array {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", idatData), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const png = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    png.set(part, p);
    p += part.length;
  }
  return png;
}

describe("Media pipeline, video streaming, ZIP backup and v2 import", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("extracts image dimensions and generates responsive WebP variants when image processor is available", async () => {
    const png = makeSolidPng(800, 400);
    const form = new FormData();
    form.append("file", new File([png.buffer as ArrayBuffer], "landscape.png", { type: "image/png" }));

    const uploadRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as {
      path: string;
      width: number | null;
      height: number | null;
      variants: Record<string, string>;
    };
    expect(uploaded.width).toBe(800);
    expect(uploaded.height).toBe(400);

    if (h.adapter === "standalone") {
      // Standalone uses bundled @cf-wasm/photon so it generates a real 640w WebP variant!
      const v640 = uploaded.variants["640"];
      expect(v640).toBeTruthy();
      const varRes = await h.request(v640!);
      expect(varRes.status).toBe(200);
      expect(varRes.headers.get("content-type")).toBe("image/webp");
      const webpBytes = new Uint8Array(await varRes.arrayBuffer());
      expect(new TextDecoder().decode(webpBytes.subarray(0, 4))).toBe("RIFF");
    }
  });

  it("streams video with HTTP Range (206 / 416 / HEAD) and renders video in HTML and feeds", async () => {
    const videoBytes = new Uint8Array(1024);
    for (let i = 0; i < videoBytes.length; i++) videoBytes[i] = i % 256;

    const form = new FormData();
    form.append("file", new File([videoBytes.buffer as ArrayBuffer], "clip.mp4", { type: "video/mp4" }));
    const uploadRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { path: string; url: string; contentType: string };
    expect(uploaded.contentType).toBe("video/mp4");

    // Partial content range request
    const rangeRes = await h.request(uploaded.path, {
      headers: { range: "bytes=100-199" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toBe("bytes 100-199/1024");
    const chunk = new Uint8Array(await rangeRes.arrayBuffer());
    expect(chunk.byteLength).toBe(100);
    expect(chunk[0]).toBe(100);
    expect(chunk[99]).toBe(199);

    // Unsatisfiable range returns 416
    const badRange = await h.request(uploaded.path, {
      headers: { range: "bytes=5000-6000" },
    });
    expect(badRange.status).toBe(416);

    // HEAD returns headers with empty body
    const headRes = await h.request(uploaded.path, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(headRes.headers.get("content-length")).toBe("1024");

    // Publish video post and verify HTML + RSS enclosure + JSON Feed attachment
    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Ocean Clip",
        markdown: "Short clip from the coast.",
        videos: [{ url: uploaded.url, alt: "Waves rolling in" }],
        poster: "https://example.test/media/poster.jpg",
        publishedAt: "2026-11-23T10:00:00.000Z",
      }),
    });
    expect(postRes.status).toBe(201);
    const post = (await postRes.json()) as { urlPath: string };

    const html = await (await h.request(post.urlPath)).text();
    expect(html).toContain("<video ");
    expect(html).toContain(`src="${uploaded.url}"`);
    expect(html).toContain('poster="https://example.test/media/poster.jpg"');

    const rss = await (await h.request("/feed.xml")).text();
    expect(rss).toContain(`<enclosure url="${uploaded.url}"`);
    expect(rss).toContain('type="video/mp4"');

    const jsonFeed = (await (await h.request("/feed.json")).json()) as {
      items: { attachments?: { url: string; mime_type: string }[] }[];
    };
    expect(jsonFeed.items[0]?.attachments?.[0]).toEqual({
      url: uploaded.url,
      mime_type: "video/mp4",
      title: "Waves rolling in",
    });
  });

  it("imports individual v2 files at their original paths and safely retries interrupted uploads", async () => {
    const cookie = await h.createSessionCookie();
    const upload = (path: string, body = "picture") => h.request("/api/v1/import/media?path=" + encodeURIComponent(path), {
      method: "PUT", headers: { origin: "https://example.test", cookie, "content-type": "image/jpeg" }, body,
    });
    const path = "content/media/2020/old photo.jpg";
    expect((await h.request("/api/v1/import/media?path=media/photo.jpg", { method: "PUT" })).status).toBe(401);
    expect((await upload("content/media/../oops.jpg")).status).toBe(400);
    expect((await upload("media/unsafe.jpg", "<html>not a photo</html>")).status).toBe(415);
    expect(await (await upload(path)).json()).toEqual({ result: "stored" });
    expect(await (await upload(path)).json()).toEqual({ result: "unchanged" });
    expect((await upload(path, "different")).status).toBe(409);
    const served = await h.request("/media/2020/old%20photo.jpg");
    expect(new TextDecoder().decode(await served.arrayBuffer())).toBe("picture");
    await h.deleteMedia("media/2020/old photo.jpg");
    expect(await (await upload(path)).json()).toEqual({ result: "stored" });
    expect((await h.request("/media/2020/old%20photo.jpg")).status).toBe(200);
    await h.setMediaEnabled(false);
    expect((await upload(path)).status).toBe(503);
  });

  it("imports repeated slugs by local calendar day and preserves edit dates on retries", async () => {
    const token = await h.createAdminToken();
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const files = [
      { path: "sumi.json", content: JSON.stringify({
        site: { timezone: "Europe/London", avatar: "/assets/avatar.jpg" },
        pagination: { postsPerPage: 10 }, feeds: { limit: 1 }, inkstead: { categories: ["Trips"] },
      }) },
      ...["2025-06-01", "2025-06-02"].map((date) => ({
        path: `content/posts/${date}-trip.md`,
        content: [
          "---", `date: ${date}T23:30:00+0000`, "lastmod: 2025-07-04T10:30:00+0100",
          "syndication:", "  bluesky:", "    uri: at://did:plc:test/app.bsky.feed.post/key",
          "    cid: testcid", "    url: javascript:invalid", "---", "A trip",
        ].join("\n"),
      })),
      { path: "content/posts/2024-01-01-old.md", content: "---\nurl_path: /2024/01/old/\n---\nOld" },
    ];
    const load = async () => (await h.request("/api/v1/import", {
      method: "POST", headers, body: JSON.stringify({ files }),
    })).json();
    expect(await load()).toMatchObject({ importedPosts: 3, skippedPosts: 0 });
    expect(await load()).toMatchObject({ importedPosts: 0, skippedPosts: 3 });
    expect(await (await h.request("/api/v1/site", { headers })).json()).toMatchObject({
      postsPerPage: 10, feedLimit: 1, timezone: "Europe/London", avatar: "/assets/avatar.jpg", categories: ["Trips"],
    });
    const posts = await (await h.request("/api/v1/posts", { headers })).json() as { items: { urlPath: string }[] };
    expect(posts.items.map((p) => p.urlPath)).toEqual(["/2025/06/03/trip/", "/2025/06/02/trip/", "/2024/01/01/old/"]);
    expect(posts.items[0]).toMatchObject({
      updatedAt: "2025-07-04T09:30:00.000Z",
      syndication: { bluesky: { uri: "at://did:plc:test/app.bsky.feed.post/key", cid: "testcid" } },
    });
    expect(JSON.stringify(posts)).not.toContain("javascript:");
    expect((await h.request("/2024/01/01/old/")).status).toBe(200);
    const feed = await (await h.request("/feed.json")).json() as { items: unknown[] };
    expect(feed.items).toHaveLength(1);
  });

  it("exports a full ZIP backup with sumi.json, Markdown and media files, and imports a Sumi v2 site", async () => {
    const form = new FormData();
    form.append("file", new File(["sample-binary"], "note.txt", { type: "text/plain" }));
    const upRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    const uploaded = (await upRes.json()) as { path: string };

    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Backed Up Post",
        markdown: "Full ownership.",
        publishedAt: "2026-11-24T12:00:00.000Z",
      }),
    });

    const zipRes = await h.request("/api/v1/export.zip", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    const entries = readStoredZipArchive(zipBytes);
    expect(entries.has("sumi.json")).toBe(true);
    expect(entries.has("content/posts/2026-11-24-backed-up-post.md")).toBe(true);
    const mediaRel = `content${uploaded.path}`;
    expect(entries.has(mediaRel)).toBe(true);
    expect(new TextDecoder().decode(entries.get(mediaRel)!)).toBe("sample-binary");

    // Import a v2 site bundle
    const importRes = await h.request("/api/v1/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        files: [
          {
            path: "sumi.json",
            content: JSON.stringify({
              site: {
                title: "Imported v2 Site",
                url: "https://example.test",
                author: "Ivo",
                description: "Brought over from v2.",
              },
            }),
          },
          {
            path: "content/posts/2025-06-15-first-v2-post.md",
            content: [
              "---",
              "title: First v2 Post",
              "date: 2025-06-15T08:30:00Z",
              "categories:",
              "  - Archive",
              "---",
              "",
              "Written in **Sumi v2**.",
            ].join("\n"),
          },
          {
            path: "content/pages/about.md",
            content: "---\ntitle: About\n---\n\nHello from the about page.",
          },
          {
            path: "content/media/2025/06/cover.txt",
            content: btoa("v2-media-content"),
            encoding: "base64",
            contentType: "text/plain",
          },
        ],
      }),
    });
    expect(importRes.status).toBe(200);
    const summary = (await importRes.json()) as {
      siteUpdated: boolean;
      importedPosts: number;
      importedPages: number;
      importedMedia: number;
    };
    expect(summary.siteUpdated).toBe(true);
    expect(summary.importedPosts).toBe(1);
    expect(summary.importedPages).toBe(1);
    expect(summary.importedMedia).toBe(1);

    const v2PostRes = await h.request("/2025/06/15/first-v2-post/");
    expect(v2PostRes.status).toBe(200);
    expect(await v2PostRes.text()).toContain("Written in <strong>Sumi v2</strong>.");

    const v2PageRes = await h.request("/about/");
    expect(v2PageRes.status).toBe(200);
    expect(await v2PageRes.text()).toContain("Hello from the about page.");

    const v2MediaRes = await h.request("/media/2025/06/cover.txt");
    expect(v2MediaRes.status).toBe(200);
    expect(await v2MediaRes.text()).toBe("v2-media-content");
    await h.runScheduled(new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString());
    expect((await h.request("/media/2025/06/cover.txt")).status).toBe(200);
  });

  it("automatically deletes media when no longer referenced by any post and sweeps abandoned uploads", async () => {
    const upload = async (name: string, content: string) => {
      const form = new FormData();
      form.append("file", new File([content], name, { type: "image/png" }));
      const res = await h.request("/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      return (await res.json()) as { id: string; path: string };
    };

    const imgA = await upload("only-post1.png", "photo-a");
    const imgB = await upload("shared.png", "photo-b");
    const imgInline = await upload("inline.png", "photo-inline");
    const abandoned = await upload("abandoned.png", "never-used");

    const post1 = (await (await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Post One",
        markdown: `Look ![inline](${imgInline.path})`,
        photos: [{ url: imgA.path }, { url: imgB.path }],
      }),
    })).json()) as { id: string };

    const post2 = (await (await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Post Two",
        markdown: "Reuses shared image.",
        photos: [{ url: imgB.path }],
      }),
    })).json()) as { id: string };

    // Removing imgA from post1 deletes imgA immediately while imgB and imgInline stay alive
    await h.request(`/api/v1/posts/${post1.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ photos: [{ url: imgB.path }] }),
    });
    expect((await h.request(imgA.path)).status).toBe(404);
    expect((await h.request(imgB.path)).status).toBe(200);
    expect((await h.request(imgInline.path)).status).toBe(200);

    // Deleting post1 removes imgInline, keeps imgB because post2 still references it
    await h.request(`/api/v1/posts/${post1.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect((await h.request(imgInline.path)).status).toBe(404);
    expect((await h.request(imgB.path)).status).toBe(200);

    // Deleting post2 removes imgB now that nothing references it
    await h.request(`/api/v1/posts/${post2.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect((await h.request(imgB.path)).status).toBe(404);

    // Abandoned upload survives within the 24h grace period, then gets swept after 24h
    const nowSummary = await h.runScheduled();
    expect(nowSummary.prunedMedia).toBe(0);
    expect((await h.request(abandoned.path)).status).toBe(200);

    const futureIso = new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString();
    const futureSummary = await h.runScheduled(futureIso);
    expect(futureSummary.prunedMedia).toBe(1);
    expect((await h.request(abandoned.path)).status).toBe(404);
  });
  it("imports hand-written v2 front matter the way v2 read it", async () => {
    const res = await h.request("/api/v1/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        files: [
          {
            path: "content/posts/2025-07-01-colon.md",
            content: "---\ntitle: Note: a thing\ndate: 2025-07-01\ncategory: Music\nvideo: /media/clip.mp4\n---\n\nBody.",
          },
          {
            path: "content/posts/2025-07-02-bracket.md",
            content: "---\ntitle: [Draft] ideas, mostly\ndate: 2025-07-02\nalt: A red guitar\nphotos:\n  - /media/guitar.jpg\n---\n\nBody.",
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const rows = await h.queryDb<{ title: string; categories_json: string; videos_json: string; photos_json: string }>(
      "SELECT title, categories_json, videos_json, photos_json FROM posts ORDER BY published_at"
    );
    expect(rows.map((r) => r.title)).toEqual(["Note: a thing", "[Draft] ideas, mostly"]);
    expect(JSON.parse(rows[0]!.categories_json)).toEqual(["Music"]);
    expect(JSON.parse(rows[0]!.videos_json)).toEqual([expect.objectContaining({ url: "/media/clip.mp4" })]);
    expect(JSON.parse(rows[1]!.photos_json)).toEqual([expect.objectContaining({ url: "/media/guitar.jpg", alt: "A red guitar" })]);
  });

  it("round-trips awkward titles, replies and list items through export and re-import without duplicates", async () => {
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const awkward = [
      { title: "1984", categories: ["007", "1.0"] },
      { title: "true", categories: ["null"] },
      { title: "Note: a colon, then # a hash", categories: ["Hello, world"] },
      { title: 'She said "hi" --- twice', categories: [] },
    ];
    for (const [i, post] of awkward.entries()) {
      const res = await h.request("/api/v1/posts", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ ...post, markdown: `Body ${i}.`, publishedAt: `2026-01-0${i + 1}T10:00:00.000Z` }),
      });
      expect(res.status).toBe(201);
    }
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ kind: "reply", markdown: "Agreed.", inReplyTo: "https://example.org/a-post" }),
    });
    await h.request("/api/v1/collections", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "gear", title: "Gear" }),
    });
    await h.request("/api/v1/collections/gear/items", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ slug: "amp", title: "2112", fields: { price: "42" } }),
    });

    const bundle = (await (await h.request("/api/v1/export", { headers: auth })).json()) as {
      files: Array<{ path: string; content: string }>;
    };

    const target = await createTestHarness();
    try {
      const targetToken = await target.createAdminToken();
      const targetAuth = { authorization: `Bearer ${targetToken}`, "content-type": "application/json" };
      const importBody = JSON.stringify({ files: bundle.files });
      const first = await target.request("/api/v1/import", { method: "POST", headers: targetAuth, body: importBody });
      expect(first.status).toBe(200);
      const again = await target.request("/api/v1/import", { method: "POST", headers: targetAuth, body: importBody });
      expect(again.status).toBe(200);

      const posts = await target.queryDb<{ kind: string; title: string | null; categories_json: string }>(
        "SELECT kind, title, categories_json FROM posts ORDER BY published_at ASC"
      );
      expect(posts.filter((p) => p.kind === "reply")).toHaveLength(1);
      const byTitle = new Map(posts.filter((p) => p.kind === "post").map((p) => [p.title, JSON.parse(p.categories_json)]));
      expect(byTitle.size).toBe(awkward.length);
      for (const post of awkward) {
        expect(byTitle.get(post.title)).toEqual(post.categories);
      }

      const items = await target.queryDb<{ title: string; fields_json: string }>(
        "SELECT title, fields_json FROM collection_items WHERE collection_name = 'gear'"
      );
      expect(items).toHaveLength(1);
      expect(items[0]!.title).toBe("2112");
      expect(JSON.parse(items[0]!.fields_json)).toEqual({ price: "42" });
    } finally {
      await target.cleanup();
    }
  });

  it("exports and maps every entry on sites with more than 500 posts", async () => {
    const now = new Date().toISOString();
    await h.executeDb(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 520)
       INSERT INTO posts (id, kind, slug, url_path, markdown, html, status, published_at, updated_at)
       SELECT 'bulk-' || i, 'post', 'bulk-' || i, '/bulk-' || i || '/', 'x', '<p>x</p>', 'published', ?, ? FROM n`,
      [now, now]
    );
    const bundle = (await (
      await h.request("/api/v1/export", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { files: Array<{ path: string }> };
    expect(bundle.files.filter((f) => f.path.startsWith("content/posts/"))).toHaveLength(520);

    const sitemap = await (await h.request("/sitemap.xml")).text();
    expect(sitemap.match(/\/bulk-\d+\//g)).toHaveLength(520);
  });
});

describe("S3 media storage", () => {
  it("accepts self-hosted endpoints on private networks", async () => {
    const seen: string[] = [];
    const store = new S3MediaStore(
      { endpoint: "http://192.168.1.20:9000", bucket: "media", region: "auto", accessKeyId: "a", secretAccessKey: "b" },
      (async (input: RequestInfo | URL) => {
        seen.push(String(input));
        return new Response(null, { status: 200 });
      }) as typeof fetch
    );
    await store.put("media/2026/12/a.jpg", new Uint8Array([1]), { contentType: "image/jpeg" });
    expect(seen).toEqual(["http://192.168.1.20:9000/media/media/2026/12/a.jpg"]);
  });

  it("lists every object, however many pages the bucket returns", async () => {
    const pages = 60;
    const store = new S3MediaStore(
      { endpoint: "https://s3.example.com", bucket: "media", region: "auto", accessKeyId: "a", secretAccessKey: "b" },
      (async (input: RequestInfo | URL) => {
        const page = Number(new URL(String(input)).searchParams.get("continuation-token") ?? "0");
        const more = page + 1 < pages;
        return new Response(
          `<ListBucketResult><Contents><Key>media/${page}.jpg</Key><Size>1</Size></Contents>` +
            `<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page + 1}</NextContinuationToken>` : ""}</ListBucketResult>`
        );
      }) as typeof fetch
    );
    expect(await store.list("media/")).toHaveLength(pages);
  });
});
