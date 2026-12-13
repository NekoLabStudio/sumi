import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { createTestHarness } from "./setup.js";

const { JSDOM } = createRequire(import.meta.url)("jsdom");

it("keeps full gifts visible only to their reservers across reloads and private links", async () => {
  const h = await createTestHarness();
  const windows: Array<{ close(): void }> = [];
  try {
    const headers = { authorization: "Bearer " + await h.createAdminToken(), "content-type": "application/json" };
    const create = async (path: string, body: object) => {
      const res = await h.request("/api/v1/collections" + path, {
        method: "POST", headers, body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
    };
    await create("", { name: "gifts", title: "Gifts", reservations: { enabled: true }, groupBy: "category" });
    await create("/gifts/items", { title: "Record", fields: { category: "Vinyl" } });
    const url = "https://example.test/gifts/";
    const storageKey = "sumi.reservations.gifts";
    const page = () => h.request("/gifts/").then((r) => r.text());
    function open(html: string, saved: string | null = "{}", address = url) {
      const { window } = new JSDOM(html, { url: address, runScripts: "outside-only" });
      windows.push(window);
      const find = (selector: string) => window.document.querySelector(selector);
      if (saved === null) {
        Object.defineProperty(window, "localStorage", { get() { throw new Error("Storage blocked"); } });
      } else {
        window.localStorage.setItem(storageKey, saved);
      }
      window.confirm = () => true;
      window.fetch = (path: string, options: RequestInit) => h.request(path, options);
      window.eval(find(".sumi-collection script").textContent);
      return { find, saved: () => window.localStorage.getItem(storageKey) };
    }

    const initial = await page();
    const visitor = open(initial);
    visitor.find(".res-btn").click();
    visitor.find("#res-name").value = "Sam";
    visitor.find("#res-submit").click();
    await vi.waitFor(() => expect(visitor.find("#res-done").hidden).toBe(false));
    const link = visitor.find("#res-private-link").value;
    expect(link).toMatch(/^https:\/\/example.test\/gifts\/#reservation=.+/);
    const full = await page();
    expect(full).not.toContain(link.split("=")[1]);
    const other = open(full);
    expect(other.find(".col-item").hidden).toBe(true);
    expect(other.find(".col-group").hidden).toBe(true);
    expect(other.find("#res-empty").hidden).toBe(false);

    // Reopen stale HTML from before the gift was reserved.
    const returning = open(initial, visitor.saved());
    await vi.waitFor(() => expect(returning.find(".res-link")?.textContent).toBe("Cancel reservation"));
    expect(returning.find(".col-item").hidden).toBe(false);
    const device = open(full, "{}", link);
    await vi.waitFor(() => expect(device.find(".res-link")).toBeTruthy());
    expect(device.find(".col-item").hidden).toBe(false);
    device.find(".res-link").click();
    await vi.waitFor(() => expect(device.find(".res-btn")).toBeTruthy());
    expect(device.find(".res-link")).toBeNull();

    const again = open(await page());
    again.find(".res-btn").click();
    again.find("#res-name").value = "Another visitor";
    again.find("#res-submit").click();
    await vi.waitFor(() => expect(again.find("#res-done").hidden).toBe(false));
    const expired = open(await page(), visitor.saved(), link);
    await vi.waitFor(() => expect(expired.find("#res-feedback").textContent).toContain("no longer valid"));
    expect(expired.find(".col-item").hidden).toBe(true);
    expect(expired.find(".res-link")).toBeNull();

    // A second gift has two units. Reserving one without storage must still
    // offer a portable cancellation link and leave the other unit available.
    await create("/gifts/items", { title: "Mug", fields: { category: "Kitchen", quantity: 2 } });
    const blocked = open(await page(), null);
    blocked.find(".res-btn").click();
    blocked.find("#res-name").value = "Pat";
    blocked.find("#res-submit").click();
    await vi.waitFor(() => expect(blocked.find("#res-done").hidden).toBe(false));
    expect(blocked.find("#res-save-note").textContent).toContain("could not save");
    expect(blocked.find(".res-link")).toBeTruthy();
    const partial = open(await page());
    expect(partial.find(".res-status").textContent).toBe("1 of 2 reserved");
    expect(partial.find(".res-btn").closest(".col-item").hidden).toBe(false);
    expect(partial.find(".res-link")).toBeNull();
    const recovered = open(await page(), null, blocked.find("#res-private-link").value);
    await vi.waitFor(() => expect(recovered.find(".res-link")).toBeTruthy());
    recovered.find(".res-link").click();
    await vi.waitFor(() => expect(recovered.find(".res-status").textContent).toBe("2 available"));
  } finally {
    for (const window of windows) window.close();
    await h.cleanup();
  }
});
