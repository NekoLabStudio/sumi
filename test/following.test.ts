import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encode as cborEncode, toBytes, toCidLink } from "@atcute/cbor";
import { CODEC_DCBOR, create as createCid, fromString as cidFromString, toString as cidToString } from "@atcute/cid";
import { writeCarStream } from "@atcute/car";
import { MemoryBlockStore, NodeStore, NodeWrangler } from "@atcute/mst";
import { P256PrivateKeyExportable } from "@atcute/crypto";
import { createTestHarness, type TestHarness } from "./setup.js";

async function buildCarWithRecords(
  did: string,
  records: Array<{ collection: string; rkey: string; record: Record<string, unknown> }>
): Promise<Uint8Array> {
  const blocks = new MemoryBlockStore();
  const nodeStore = new NodeStore(blocks);
  const wrangler = new NodeWrangler(nodeStore);
  let mstRoot: string | null = null;

  for (const item of records) {
    const cbor = cborEncode({ $type: item.collection, ...item.record });
    const cid = await createCid(CODEC_DCBOR, cbor);
    const cidStr = cidToString(cid);
    const copy = new Uint8Array(new ArrayBuffer(cbor.byteLength));
    copy.set(cbor);
    await blocks.put(cidStr, copy);
    mstRoot = await wrangler.putRecord(mstRoot, `${item.collection}/${item.rkey}`, toCidLink(cid));
  }

  const key = await P256PrivateKeyExportable.createKeypair();
  const unsigned = {
    did,
    version: 3,
    data: toCidLink(cidFromString(mstRoot!)),
    rev: "3lbfollowrev001",
    prev: null,
  };
  const sig = await key.sign(cborEncode(unsigned));
  const commitBytes = cborEncode({ ...unsigned, sig: toBytes(sig) });
  const commitCid = await createCid(CODEC_DCBOR, commitBytes);
  const commitCidStr = cidToString(commitCid);
  const commitCopy = new Uint8Array(new ArrayBuffer(commitBytes.byteLength));
  commitCopy.set(commitBytes);
  await blocks.put(commitCidStr, commitCopy);

  const carBlocks = Array.from(blocks.blocks.entries()).map(([cid, data]) => ({
    cid: cidFromString(cid).bytes,
    data,
  }));
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const ch of writeCarStream([toCidLink(commitCid)], carBlocks)) {
    chunks.push(ch);
    total += ch.byteLength;
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    merged.set(ch, off);
    off += ch.byteLength;
  }
  return merged;
}

describe("Following discovery, reciprocity, site tags and migrations", () => {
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

  async function enableBothProtocols(): Promise<void> {
    const res = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Ivo's Site",
        url: "https://ivonunes.uk",
        features: { activitypub: true, atprotoPds: true },
        activitypubConfig: { handle: "ivo", domain: "nunes.uk" },
        pdsConfig: { did: "did:web:ivonunes.uk", handle: "ivonunes.uk" },
      }),
    });
    expect(res.status).toBe(200);
  }

  it("publishes both Fediverse network collections with first pages and only public actor IDs", async () => {
    await enableBothProtocols();
    const headers = { accept: "application/activity+json" };
    const get = async (url: string) => {
      const res = await h.request(url, { headers });
      expect(res.status).toBe(200);
      return await res.json() as { first: string; totalItems: number; next?: string; orderedItems?: string[] };
    };
    for (const path of ["followers", "following"]) {
      const root = await get("/users/ivo/" + path);
      expect(root.totalItems).toBe(0);
      expect(root.first).toContain("/users/ivo/" + path + "?cursor=0");
      expect((await get(root.first)).orderedItems ?? []).toEqual([]);
      expect((await h.request("/users/other/" + path, { headers })).status).toBe(404);
      expect((await h.request("/users/ivo/" + path + "?cursor=-1", { headers })).status).toBe(404);
    }
    await h.executeDb(`WITH RECURSIVE nums(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM nums WHERE i<41)
      INSERT INTO activitypub_followers (actor_uri, inbox_uri, accepted_at)
      SELECT 'https://social.test/users/' || i, 'https://social.test/inbox/' || i, '2026-01-01' FROM nums`, []);
    await h.executeDb(`INSERT INTO following (id,kind,target_id,status,created_at,updated_at)
      SELECT actor_uri,'activitypub',actor_uri,'accepted',accepted_at,accepted_at FROM activitypub_followers`, []);
    for (const [kind, status] of [["rss","active"], ["atproto","active"], ["activitypub","pending"], ["activitypub","rejected"]]) {
      const id = kind + "-" + status;
      await h.executeDb(`INSERT INTO following (id,kind,target_id,status,created_at,updated_at)
        VALUES (?,?,?,?,'2026-01-01','2026-01-01')`, [id, kind, "https://private.test/" + id, status]);
    }
    for (const path of ["followers", "following"]) {
      const root = await get("/users/ivo/" + path);
      expect(root.totalItems).toBe(41);
      const first = await get(root.first);
      expect(first.orderedItems).toHaveLength(40);
      expect(first.next).toBeTruthy();
      const last = await get(first.next!);
      expect(last.next).toBeUndefined();
      expect([...(first.orderedItems ?? []), ...(last.orderedItems ?? [])].sort())
        .toEqual(Array.from({ length: 41 }, (_, i) => "https://social.test/users/" + (i + 1)).sort());
    }
  });

  it("discovers ActivityPub via post attributedTo and ATProto via /.well-known/atproto-did (manton.org pattern), reciprocates on both, and unfollows both by URL", async () => {
    await enableBothProtocols();

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const accept = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("accept") ?? "";

      // Homepage returns 404 for AP JSON, normal HTML (with RSS + site.standard.publication) for browsers
      if (url === "https://manton.org/" || url === "https://manton.org" || url === "https://www.manton.org/") {
        if (accept.includes("activity+json")) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(
          `<!doctype html><html><head>
            <title>Manton Reece</title>
            <link rel="alternate" type="application/rss+xml" href="https://www.manton.org/feed.xml">
            <link rel="site.standard.publication" href="at://did:plc:manton123/site.standard.publication/abc">
          </head><body>Hello</body></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }

      if (url === "https://manton.org/.well-known/atproto-did") {
        return new Response("did:plc:manton123", { status: 200, headers: { "content-type": "text/plain" } });
      }

      if (url.includes("/.well-known/webfinger")) {
        return new Response("Not Found", { status: 404 });
      }

      if (url === "https://www.manton.org/feed.xml") {
        return new Response(
          `<rss version="2.0"><channel>
            <title>Manton Reece</title>
            <link>https://www.manton.org/</link>
            <item><link>https://www.manton.org/2026/12/04/post-1.html</link></item>
            <item><link>https://www.manton.org/2026/12/04/post-2.html</link></item>
          </channel></rss>`,
          { status: 200, headers: { "content-type": "application/rss+xml" } }
        );
      }

      if (url === "https://www.manton.org/2026/12/04/post-1.html" || url === "https://www.manton.org/2026/12/04/post-2.html") {
        return new Response(
          JSON.stringify({
            id: url,
            type: "Note",
            attributedTo: "https://manton.org/activitypub/manton",
          }),
          { status: 200, headers: { "content-type": "application/activity+json" } }
        );
      }

      if (url === "https://manton.org/activitypub/manton") {
        return new Response(
          JSON.stringify({
            id: "https://manton.org/activitypub/manton",
            type: "Person",
            preferredUsername: "manton",
            name: "Manton Reece",
            url: "https://www.manton.org/",
            inbox: "https://micro.blog/activitypub/manton/inbox",
          }),
          { status: 200, headers: { "content-type": "application/activity+json" } }
        );
      }

      if (url.startsWith("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile")) {
        return new Response(
          JSON.stringify({ did: "did:plc:manton123", handle: "manton.org", displayName: "Manton Reece" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response("Not Found", { status: 404 });
    });

    // Model an Accept arriving at the earliest possible moment: the
    // outgoing activity has just been enqueued and send() hasn't returned.
    await h.executeDb(`CREATE TRIGGER immediate_accept AFTER INSERT ON jobs
      WHEN NEW.type = 'activitypub:task'
      BEGIN
        UPDATE following SET status = 'accepted'
        WHERE kind = 'activitypub' AND status = 'pending' AND instr(NEW.payload_json, activity_id) > 0;
      END`);
    const followRes = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://manton.org" }),
    });
    expect(followRes.status).toBe(201);
    const body = (await followRes.json()) as {
      created: number;
      discovered: number;
      items: Array<{ id: string; kind: string; targetId: string; rkey: string | null; activityId: string | null; feedUrl: string | null }>;
    };
    expect(body.discovered).toBe(2);
    expect(body.created).toBe(2);

    const apRow = body.items.find((i) => i.kind === "activitypub");
    const atRow = body.items.find((i) => i.kind === "atproto");
    expect(apRow?.targetId).toBe("https://manton.org/activitypub/manton");
    expect(apRow?.activityId).toContain("#follow-");
    expect(apRow).toMatchObject({ status: "accepted" });
    const retry = () => h.request("/api/v1/following/" + apRow!.id + "/retry", {
      method: "POST", headers: { authorization: `Bearer ${token}` },
    });
    expect((await retry()).status).toBe(409);
    await h.executeDb("UPDATE following SET status = 'pending', in_blogroll = 1 WHERE id = ?", [apRow!.id]);
    expect((await retry()).status).toBe(200);
    const [retried] = await h.queryDb<{ status: string; activity_id: string; in_blogroll: number }>(
      "SELECT status, activity_id, in_blogroll FROM following WHERE id = ?", [apRow!.id]
    );
    expect(retried).toMatchObject({ status: "accepted", in_blogroll: 1 });
    expect(retried?.activity_id).not.toBe(apRow?.activityId);
    expect((await retry()).status).toBe(409);
    expect(apRow?.feedUrl).toBe("https://www.manton.org/feed.xml");
    expect(atRow?.targetId).toBe("did:plc:manton123");
    expect(atRow?.rkey).toBeTruthy();

    // PDS repo contains app.bsky.graph.follow
    const listRecRes = await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:ivonunes.uk&collection=app.bsky.graph.follow"
    );
    expect(listRecRes.status).toBe(200);
    const listRecJson = (await listRecRes.json()) as { records: Array<{ value: { subject: string } }> };
    expect(listRecJson.records).toHaveLength(1);
    expect(listRecJson.records[0]!.value.subject).toBe("did:plc:manton123");

    // ActivityPub /users/ivo/following collection exposes Manton's actor
    const followingColRes = await h.request("/users/ivo/following", {
      headers: { accept: "application/activity+json" },
    });
    expect(followingColRes.status).toBe(200);
    const followingColJson = (await followingColRes.json()) as { totalItems: number; items?: unknown[]; orderedItems?: unknown[] };
    expect(followingColJson.totalItems).toBe(1);

    // Re-following the same URL is idempotent
    const repeatRes = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://manton.org" }),
    });
    expect(repeatRes.status).toBe(200);
    const repeatJson = (await repeatRes.json()) as { created: number; items: unknown[] };
    expect(repeatJson.created).toBe(0);
    expect(repeatJson.items).toHaveLength(2);

    // Unfollow by site URL removes both protocols cleanly
    const delRes = await h.request("/api/v1/following?url=https://manton.org", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { deleted: number; ids: string[] };
    expect(delJson.deleted).toBe(2);

    // PDS app.bsky.graph.follow record was deleted
    const afterRecRes = await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:ivonunes.uk&collection=app.bsky.graph.follow"
    );
    const afterRecJson = (await afterRecRes.json()) as { records: unknown[] };
    expect(afterRecJson.records).toHaveLength(0);
  });

  it("skips ActivityPub on multi-author feeds and stores plain RSS blogs as rss follows", async () => {
    await enableBothProtocols();

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const accept = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("accept") ?? "";

      if (url === "https://mag.example/" || url === "https://mag.example") {
        if (accept.includes("activity+json")) return new Response("Not Found", { status: 404 });
        return new Response(
          `<html><head><title>Indie Mag</title><link rel="alternate" type="application/rss+xml" href="https://mag.example/feed.xml"></head></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      if (url === "https://mag.example/feed.xml") {
        return new Response(
          `<rss version="2.0"><channel><title>Indie Mag</title><link>https://mag.example/</link>
            <item><link>https://mag.example/p1</link></item>
            <item><link>https://mag.example/p2</link></item>
          </channel></rss>`,
          { status: 200, headers: { "content-type": "application/rss+xml" } }
        );
      }
      // Multi-author: two different attributedTo actors
      if (url === "https://mag.example/p1") {
        return new Response(JSON.stringify({ id: url, type: "Note", attributedTo: "https://mag.example/users/alice" }), {
          status: 200,
          headers: { "content-type": "application/activity+json" },
        });
      }
      if (url === "https://mag.example/p2") {
        return new Response(JSON.stringify({ id: url, type: "Note", attributedTo: "https://mag.example/users/bob" }), {
          status: 200,
          headers: { "content-type": "application/activity+json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const res = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://mag.example" }),
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as {
      items: Array<{ kind: string; targetId: string; displayName: string | null; feedUrl: string | null }>;
    };
    expect(json.items).toHaveLength(1);
    expect(json.items[0]!.kind).toBe("rss");
    expect(json.items[0]!.displayName).toBe("Indie Mag");
    expect(json.items[0]!.feedUrl).toBe("https://mag.example/feed.xml");

    // RSS follows are NOT leaked into ActivityPub /users/ivo/following
    const apCol = await h.request("/users/ivo/following", {
      headers: { accept: "application/activity+json" },
    });
    const apColJson = (await apCol.json()) as { totalItems: number };
    expect(apColJson.totalItems).toBe(0);
  });

  it("decodes feed titles and never stores a non-web link from a feed", async () => {
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://jf.example/" || url === "https://jf.example") {
        return new Response(
          `<html><head><title>Tom &amp; Jerry&#39;s</title><link rel="alternate" type="application/feed+json" href="/feed.json"></head></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      if (url === "https://jf.example/feed.json") {
        return Response.json({
          version: "https://jsonfeed.org/version/1.1",
          title: "Tom & Jerry's",
          home_page_url: "javascript:alert(document.cookie)",
          items: [{ id: "1", url: "javascript:alert(1)" }],
        });
      }
      if (url === "https://cdata.example/feed.xml") {
        return new Response(
          `<rss version="2.0"><channel><title><![CDATA[Fish & <Chips>]]></title><link>javascript:alert(1)</link></channel></rss>`,
          { status: 200, headers: { "content-type": "application/rss+xml" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const jsonRes = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://jf.example" }),
    });
    expect(jsonRes.status).toBe(201);
    const rssRes = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ feedUrl: "https://cdata.example/feed.xml" }),
    });
    expect(rssRes.status).toBe(201);

    const rows = await h.queryDb<{ display_name: string | null; profile_url: string | null; site_url: string | null; feed_url: string | null }>(
      "SELECT display_name, profile_url, site_url, feed_url FROM following ORDER BY created_at ASC"
    );
    expect(rows.map((r) => r.display_name)).toEqual(expect.arrayContaining(["Tom & Jerry's", "Fish & <Chips>"]));
    for (const row of rows) {
      for (const link of [row.profile_url, row.site_url, row.feed_url]) {
        if (link) expect(link).toMatch(/^https:\/\//);
      }
    }
  });

  it("publishes ActivityPub & ATProto discovery tags in Sumi HTML and serves AP JSON via Accept header", async () => {
    await enableBothProtocols();

    const created = (await (await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Hello World", markdown: "My first federated post." }),
    })).json()) as { id: string; urlPath: string };

    // 1. Homepage HTML includes AP link, fediverse:creator and site.standard.publication
    const homeHtml = await (await h.request("/")).text();
    expect(homeHtml).toContain('type="application/activity+json"');
    expect(homeHtml).toContain('href="https://ivonunes.uk/users/ivo"');
    expect(homeHtml).toContain('name="fediverse:creator" content="@ivo@nunes.uk"');
    expect(homeHtml).toContain('rel="site.standard.publication" href="at://did:web:ivonunes.uk/site.standard.publication/self"');

    // 2. Homepage with Accept: application/activity+json returns Person actor JSON
    const homeApRes = await h.request("/", { headers: { accept: "application/activity+json" } });
    expect(homeApRes.status).toBe(200);
    expect(homeApRes.headers.get("vary")).toContain("Accept");
    const actor = (await homeApRes.json()) as { type: string; preferredUsername: string; following: string };
    expect(actor.type).toBe("Person");
    expect(actor.preferredUsername).toBe("ivo");
    expect(actor.following).toContain("/users/ivo/following");

    // 3. Post URL with Accept: application/activity+json returns Note JSON with attributedTo
    const postApRes = await h.request(created.urlPath, { headers: { accept: "application/activity+json" } });
    expect(postApRes.status).toBe(200);
    const note = (await postApRes.json()) as { type: string; attributedTo: string };
    expect(note.type).toBe("Note");
    expect(note.attributedTo).toContain("/users/ivo");
  });

  it("imports follows during Bluesky CAR and Mastodon CSV migrations and supports incremental GET ?since", async () => {
    const did = "did:plc:migrateduser1";
    const car = await buildCarWithRecords(did, [
      {
        collection: "app.bsky.graph.follow",
        rkey: "3lbfollow0001",
        record: { subject: "did:plc:friend1", createdAt: "2026-10-01T10:00:00.000Z" },
      },
      {
        collection: "app.bsky.graph.follow",
        rkey: "3lbfollow0002",
        record: { subject: "did:plc:friend2", createdAt: "2026-10-02T10:00:00.000Z" },
      },
    ]);

    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/xrpc/com.atproto.server.createSession")) {
        return new Response(JSON.stringify({ did, handle: "ivo.bsky.social", accessJwt: "jwt" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/xrpc/com.atproto.sync.getRepo")) {
        return new Response(car, { status: 200, headers: { "content-type": "application/vnd.ipld.car" } });
      }
      if (url.includes("/xrpc/com.atproto.sync.listBlobs")) {
        return new Response(JSON.stringify({ cids: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("mastodon.example/.well-known/webfinger")) {
        return new Response(
          JSON.stringify({
            subject: "acct:alice@mastodon.example",
            links: [{ rel: "self", type: "application/activity+json", href: "https://mastodon.example/users/alice" }],
          }),
          { status: 200, headers: { "content-type": "application/jrd+json" } }
        );
      }
      if (url === "https://mastodon.example/users/alice") {
        return new Response(
          JSON.stringify({
            id: "https://mastodon.example/users/alice",
            type: "Person",
            preferredUsername: "alice",
            name: "Alice",
            inbox: "https://mastodon.example/users/alice/inbox",
          }),
          { status: 200, headers: { "content-type": "application/activity+json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    // 1. Bluesky migration imports follows from CAR
    const bskyRes = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ identifier: "ivo.bsky.social", password: "secret" }),
    });
    expect(bskyRes.status).toBe(200);
    const bskySummary = (await bskyRes.json()) as { importedFollows: number };
    expect(bskySummary.importedFollows).toBe(2);

    const afterBskyIso = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 15));

    // 2. Mastodon migration with following_accounts.csv queues AP follow + derives .rss feedUrl
    const mastoRes = await h.request("/api/v1/migrate/mastodon", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "identity_only",
        followingCsv: "Account address,Show boosts,Notify on new posts\nalice@mastodon.example,true,false\n",
      }),
    });
    expect(mastoRes.status).toBe(200);
    const mastoSummary = (await mastoRes.json()) as { importedFollows: number };
    expect(mastoSummary.importedFollows).toBe(1);

    // 3. GET /api/v1/following?since=... returns only the newly migrated Mastodon follow
    const sinceRes = await h.request(`/api/v1/following?since=${encodeURIComponent(afterBskyIso)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(sinceRes.status).toBe(200);
    const sinceJson = (await sinceRes.json()) as {
      items: Array<{ id: string; kind: string; handle: string; feedUrl: string; source: string }>;
    };
    expect(sinceJson.items).toHaveLength(1);
    expect(sinceJson.items[0]!.kind).toBe("activitypub");
    expect(sinceJson.items[0]!.handle).toBe("alice@mastodon.example");
    expect(sinceJson.items[0]!.feedUrl).toBe("https://mastodon.example/@alice.rss");
    expect(sinceJson.items[0]!.source).toBe("mastodon-migration");

    // 4. DELETE /api/v1/following/:id removes a single item cleanly
    const delOne = await h.request(`/api/v1/following/${encodeURIComponent(sinceJson.items[0]!.id)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(delOne.status).toBe(200);

    const allRes = await h.request("/api/v1/following", {
      headers: { authorization: `Bearer ${token}` },
    });
    const allJson = (await allRes.json()) as { total: number; items: Array<{ source: string; feedUrl: string }> };
    expect(allJson.total).toBe(2);
    expect(allJson.items.every((i) => i.source === "bluesky-migration")).toBe(true);
    expect(allJson.items[0]!.feedUrl).toContain("https://bsky.app/profile/did:plc:friend");
  });

  it("verifies failed imports only for the authenticated matching feed", async () => {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    await h.request("/api/v1/site", { method: "PATCH", headers, body: JSON.stringify({ features: { feedSync: true } }) });
    const feedUrl = "https://gone.example/feed.xml";
    await h.setMockFetch(async url => url === feedUrl
      ? new Response("<rss version='2.0'><channel><title>Example</title></channel></rss>", { headers: { "content-type": "application/rss+xml" } })
      : new Response(null, { status: 404 }));
    const created = await h.request("/api/v1/following", { method: "POST", headers, body: JSON.stringify({ feedUrl }) });
    expect(created.status).toBe(201);
    const [row] = await h.queryDb<{ id: string; target_id: string; updated_at: string }>("SELECT id, target_id, updated_at FROM following");
    const path = "/api/v1/following/" + row!.id + "/import-failure";
    const report = { feedUrl, targetId: row!.target_id, reason: "gone", updatedAt: row!.updated_at };
    const body = JSON.stringify(report);
    await h.setMockFetch(async () => new Response(null, { status: 410 }));
    expect((await h.request(path, { method: "POST", body })).status).toBe(401);
    const missingRevision = JSON.stringify({ ...report, updatedAt: undefined });
    expect((await h.request(path, { method: "POST", headers, body: missingRevision })).status).toBe(400);
    const stale = JSON.stringify({ ...report, targetId: "other" });
    expect(await (await h.request(path, { method: "POST", headers, body: stale })).json()).toEqual({ deleted: false });
    expect(await (await h.request(path, { method: "POST", headers, body })).json()).toEqual({ deleted: true });
    expect(await h.queryDb("SELECT id FROM following")).toHaveLength(0);
  });

  it("persists features.feedSync on site settings and exposes it via /api/v1/site and /api/v1/status", async () => {
    const initialSite = (await (
      await h.request("/api/v1/site", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { features: { feedSync: boolean } };
    expect(initialSite.features.feedSync).toBe(false);

    const patchRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { feedSync: true } }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { features: { feedSync: boolean } };
    expect(patched.features.feedSync).toBe(true);

    const status = (await (
      await h.request("/api/v1/status", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { capabilities: { features: { feedSync: boolean } }; site: { features: { feedSync: boolean } } };
    expect(status.capabilities.features.feedSync).toBe(true);
    expect(status.site.features.feedSync).toBe(true);
  });

  it("signs actor fetches when following an Authorized Fetch ActivityPub handle", async () => {
    await enableBothProtocols();

    const actorUri = "https://mastodon.social/ap/users/115487472395213241";
    let sawSignedActorFetch = false;

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (url.startsWith("https://mastodon.social/.well-known/webfinger")) {
        return new Response(
          JSON.stringify({
            subject: "acct:ivo_nunes@mastodon.social",
            links: [{ rel: "self", type: "application/activity+json", href: actorUri }],
          }),
          { headers: { "content-type": "application/jrd+json" } }
        );
      }
      if (url === actorUri) {
        const sig = headers.get("signature");
        if (!sig || !sig.includes('keyId="https://ivonunes.uk/users/ivo#main-key"')) {
          return new Response(JSON.stringify({ error: "Request not signed" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        sawSignedActorFetch = true;
        return new Response(
          JSON.stringify({
            "@context": "https://www.w3.org/ns/activitystreams",
            id: actorUri,
            type: "Person",
            preferredUsername: "ivo_nunes",
            name: "Ivo Nunes",
            url: "https://mastodon.social/@ivo_nunes",
            inbox: `${actorUri}/inbox`,
          }),
          { headers: { "content-type": "application/activity+json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const res = await h.request("/api/v1/following", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: "@ivo_nunes@mastodon.social" }),
    });
    expect(res.status).toBe(201);
    expect(sawSignedActorFetch).toBe(true);
    const json = (await res.json()) as {
      items: Array<{ kind: string; targetId: string; handle: string }>;
    };
    expect(json.items.some((f) => f.kind === "activitypub" && f.targetId === actorUri)).toBe(true);
  });
});
