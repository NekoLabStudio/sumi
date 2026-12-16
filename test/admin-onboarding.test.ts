import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "./setup.js";

describe("Guided onboarding and multi-section admin workspace", () => {
  let h!: TestHarness;
  let token = "";
  let cookie = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
    const sess = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("redirects first-time browser sign-in to guided onboarding and saves setup choices", async () => {
    const formLogin = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, returnTo: "/admin" }).toString(),
    });
    expect(formLogin.status).toBe(302);
    expect(formLogin.headers.get("location")).toBe("/admin/setup");

    const setupPage = await h.request("/admin/setup", { headers: { cookie } });
    expect(setupPage.status).toBe(200);
    const setupHtml = await setupPage.text();
    expect(setupHtml).toContain("Name your site");
    expect(setupHtml).toContain("Choose a theme");
    expect(setupHtml).toContain("Choose how you sign in");
    expect(setupHtml).toContain("Username &amp; password");
    expect(setupHtml).toContain("Connect the wider web");

    const completeRes = await h.request("/api/v1/onboarding/complete", {
      method: "POST",
      headers: { cookie, origin: "https://example.test", "content-type": "application/json" },
      body: JSON.stringify({
        title: "Writer's Notebook",
        author: "Writer",
        themeId: "minimal",
        themeSettings: { accentColor: "#2563eb" },
        features: { activitypub: true, atprotoPds: true },
        activitypubConfig: { handle: "writer", domain: "identity.example.org" },
        pdsConfig: { handle: "example.test", publishBskyPost: true, publishStandardDocument: true },
      }),
    });
    expect(completeRes.status).toBe(200);

    // Subsequent browser sign-in now lands straight on /admin
    const secondLogin = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, returnTo: "/admin" }).toString(),
    });
    expect(secondLogin.status).toBe(302);
    expect(secondLogin.headers.get("location")).toBe("/admin");
  });

  it("renders all admin sections, post editor and live Markdown preview", async () => {
    const created = (await (await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Editable Post", markdown: "Draft body." }),
    })).json()) as { id: string };

    const routes = [
      "/admin",
      "/admin/write",
      `/admin/edit/${created.id}`,
      "/admin/pages",
      "/admin/replies",
      "/admin/appearance",
      "/admin/social",
      "/admin/settings",
    ];
    for (const path of routes) {
      const res = await h.request(path, { headers: { cookie } });
      expect(res.status, `GET ${path}`).toBe(200);
    }

    // Live Markdown preview endpoint
    const previewRes = await h.request("/api/v1/preview", {
      method: "POST",
      headers: { cookie, origin: "https://example.test", "content-type": "application/json" },
      body: JSON.stringify({ markdown: "Hello **preview**." }),
    });
    expect(previewRes.status).toBe(200);
    expect(((await previewRes.json()) as { html: string }).html).toContain("<strong>preview</strong>");
  });
});
