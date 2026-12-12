import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Micropub, media and v1 extension API", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("rejects unauthenticated requests to protected endpoints", async () => {
    expect((await h.request("/api/v1/status")).status).toBe(401);
    expect((await h.request("/micropub?q=config")).status).toBe(401);
    expect((await h.request("/api/v1/health")).status).toBe(200);
  });

  it("supports standard Micropub config, create, source, update and delete", async () => {
    const cfgRes = await h.request("/micropub?q=config", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { "media-endpoint"?: string; sumi: { api: string } };
    expect(cfg["media-endpoint"]).toBe("https://example.test/media");
    expect(cfg.sumi.api).toBe("https://example.test/api/v1");

    const createRes = await h.request("/micropub", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: ["h-entry"],
        properties: {
          name: ["Micropub Note"],
          content: ["Published over **Micropub**."],
          category: ["indieweb"],
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const location = createRes.headers.get("location");
    expect(location).toMatch(/^https:\/\/example\.test\/\d{4}\/\d{2}\/\d{2}\/micropub-note\/$/);

    const sourceRes = await h.request(`/micropub?q=source&url=${encodeURIComponent(location!)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(sourceRes.status).toBe(200);
    const source = (await sourceRes.json()) as { properties: { name: string[] } };
    expect(source.properties.name).toEqual(["Micropub Note"]);

    const updateRes = await h.request("/micropub", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "update",
        url: location,
        replace: { name: ["Updated Micropub Note"] },
      }),
    });
    expect(updateRes.status).toBe(204);

    const pageRes = await h.request(new URL(location!).pathname);
    expect(await pageRes.text()).toContain("Updated Micropub Note");

    const delRes = await h.request("/micropub", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "delete", url: location }),
    });
    expect(delRes.status).toBe(204);
    expect((await h.request(new URL(location!).pathname)).status).toBe(404);
  });

  it("uploads and serves media via configured storage and degrades gracefully when unconfigured", async () => {
    await h.setMediaEnabled(false);
    const form = new FormData();
    form.append("file", new File(["hello-image-bytes"], "photo.png", { type: "image/png" }));

    const noMediaRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    expect(noMediaRes.status).toBe(503);
    const noMediaJson = (await noMediaRes.json()) as { error: string };
    expect(noMediaJson.error).toBe("media_storage_not_configured");

    await h.setMediaEnabled(true);
    const form2 = new FormData();
    form2.append("file", new File(["hello-image-bytes"], "photo.png", { type: "image/png" }));
    const uploadRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form2,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { path: string; url: string };
    expect(uploaded.path).toMatch(/^\/media\/\d{4}\/\d{2}\/.+-photo\.png$/);

    const serveRes = await h.request(uploaded.path);
    expect(serveRes.status).toBe(200);
    expect(serveRes.headers.get("content-type")).toBe("image/png");
    expect(new TextDecoder().decode(await serveRes.arrayBuffer())).toBe("hello-image-bytes");
  });

  it("exports plain Markdown files with frontmatter and sumi.json", async () => {
    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Exportable Essay",
        markdown: "Plain text lives forever.",
        categories: ["Writing"],
        publishedAt: "2026-11-22T09:00:00.000Z",
      }),
    });

    const exportRes = await h.request("/api/v1/export", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(exportRes.status).toBe(200);
    const bundle = (await exportRes.json()) as { files: { path: string; content: string }[] };
    expect(bundle.files.some((f) => f.path === "sumi.json")).toBe(true);
    const mdFile = bundle.files.find((f) => f.path === "content/posts/2026-11-22-exportable-essay.md");
    expect(mdFile?.content).toContain("title: Exportable Essay");
    expect(mdFile?.content).toContain("Plain text lives forever.");
  });

  it("keeps Markdown images and structured post.photos in sync across create and update", async () => {
    // 1. Image only in Markdown -> automatically reflected in post.photos
    const createRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Walk in the park\n\n![Autumn leaves](/media/2026/12/leaves.jpg)",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      markdown: string;
      photos: Array<{ url: string; alt?: string; width?: number; height?: number }>;
    };
    expect(created.photos).toEqual([{ url: "/media/2026/12/leaves.jpg", alt: "Autumn leaves" }]);

    // 2. Patching Markdown to change alt text and add a second photo updates post.photos automatically
    const patchRes = await h.request(`/api/v1/posts/${created.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Walk in the park\n\n![Golden leaves](/media/2026/12/leaves.jpg)\n\n![Coffee cup](/media/2026/12/coffee.jpg)",
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      markdown: string;
      photos: Array<{ url: string; alt?: string }>;
    };
    expect(patched.photos).toEqual([
      { url: "/media/2026/12/leaves.jpg", alt: "Golden leaves" },
      { url: "/media/2026/12/coffee.jpg", alt: "Coffee cup" },
    ]);

    // 3. Removing images from Markdown clears post.photos
    const clearRes = await h.request(`/api/v1/posts/${created.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ markdown: "Text only now." }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { photos: Array<{ url: string }> };
    expect(cleared.photos).toEqual([]);

    // 4. Creating with photos only -> automatically appended to Markdown
    const photoOnlyRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Attached only",
        photos: [{ url: "/media/2026/12/attached.jpg", alt: "Harbour", width: 1200, height: 800 }],
      }),
    });
    expect(photoOnlyRes.status).toBe(201);
    const photoOnly = (await photoOnlyRes.json()) as {
      markdown: string;
      photos: Array<{ url: string; alt?: string; width?: number; height?: number }>;
    };
    expect(photoOnly.markdown).toContain("![Harbour](/media/2026/12/attached.jpg)");
    expect(photoOnly.photos).toEqual([
      { url: "/media/2026/12/attached.jpg", alt: "Harbour", width: 1200, height: 800 },
    ]);

    // 5. Video only in Markdown -> automatically reflected in post.videos, and removing it clears post.videos
    const vidCreateRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: 'Short clip\n\n<video controls playsinline poster="/media/2026/12/p.jpg" src="/media/2026/12/clip.mp4"></video>',
      }),
    });
    expect(vidCreateRes.status).toBe(201);
    const vidCreated = (await vidCreateRes.json()) as {
      id: string;
      markdown: string;
      poster: string | null;
      videos: Array<{ url: string; poster?: string }>;
    };
    expect(vidCreated.videos).toEqual([{ url: "/media/2026/12/clip.mp4", poster: "/media/2026/12/p.jpg" }]);
    expect(vidCreated.poster).toBe("/media/2026/12/p.jpg");

    const vidClearRes = await h.request(`/api/v1/posts/${vidCreated.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ markdown: "Clip removed." }),
    });
    expect(vidClearRes.status).toBe(200);
    const vidCleared = (await vidClearRes.json()) as { videos: Array<{ url: string }> };
    expect(vidCleared.videos).toEqual([]);
  });
});
