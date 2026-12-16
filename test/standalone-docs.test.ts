import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkLocalTheme } from "../src/cli/theme-dev.js";
import { createTestHarness } from "./setup.js";

it("renders the documented API draft in the example theme only after publication", async () => {
  const guide = await readFile("docs/developers/building-a-theme.md", "utf8");
  const files: Record<string, string> = {};
  for (const [, name, source] of guide.matchAll(/`([\w-]+\.(?:json|liquid|css))`[^\n]*\n\n```\w+\n([\s\S]*?)\n```/g)) {
    if (name && source) files[name] = source;
  }
  expect(Object.keys(files).sort()).toEqual(["home.liquid", "layout.liquid", "styles.css", "theme.json"]);
  const dir = await mkdtemp(join(tmpdir(), "sumi-guide-"));
  try {
    for (const [name, contents] of Object.entries(files)) await writeFile(join(dir, name), contents);
    const check = await checkLocalTheme(dir);
    expect(check.errors).toEqual([]);
    expect(check.routesChecked).toBeGreaterThan(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const manifest = JSON.parse(files["theme.json"]!);
  delete files["theme.json"];
  const api = await readFile("docs/developers/api.md", "utf8");
  const draft = JSON.parse(api.match(/--data '([^']+)'/)![1]!);
  const h = await createTestHarness();
  try {
    const headers = { authorization: "Bearer " + await h.createAdminToken(), "content-type": "application/json" };
    const send = (method: string, path: string, data: unknown) =>
      h.request("/api/v1/" + path, { method, headers, body: JSON.stringify(data) });
    expect((await send("PUT", "themes/" + manifest.id, { name: manifest.name, manifest, files })).status).toBe(200);
    expect((await send("PATCH", "site", { themeId: manifest.id, title: "A & B" })).status).toBe(200);
    const created = await send("POST", "posts", draft);
    expect(created.status).toBe(201);
    const post = await created.json() as { id: string; status: string };
    expect(post.status).toBe("draft");
    expect(await (await h.request("/")).text()).toContain("Nothing published yet.");
    expect((await send("PATCH", "posts/" + post.id, { status: "published" })).status).toBe(200);
    const home = await (await h.request("/")).text();
    expect(home).toContain("A &amp; B");
    expect(home).toContain(draft.title);
    expect(home).toContain(draft.markdown);
    expect(home).not.toContain(">Newer</a>");
  } finally {
    await h.cleanup();
  }
});
