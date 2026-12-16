import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decode as cborDecode, encode as cborEncode, fromBytes, toBytes, toCidLink } from "@atcute/cbor";
import { CODEC_DCBOR, CODEC_RAW, create as createCid, fromString as cidFromString, toString as cidToString } from "@atcute/cid";
import { fromUint8Array as readCarBytes, writeCarStream } from "@atcute/car";
import { MemoryBlockStore, NodeStore, NodeWrangler } from "@atcute/mst";
import { P256PrivateKeyExportable, verifySigWithDidKey } from "@atcute/crypto";
import { buildZipArchive } from "../src/content/zip.js";
import { createTestHarness, type TestHarness } from "./setup.js";

async function buildSampleOldPdsCar(did: string, records: Array<{ collection: string; rkey: string; record: Record<string, unknown> }>) {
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
    rev: "3lbtestrev0001",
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

describe("Bluesky PDS and Mastodon ActivityPub account migrations", () => {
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

  it("migrates a Bluesky account (CAR + blobs + PLC cutover), links existing site posts and deduplicates cleanly", async () => {
    // 1. Existing essay already on Sumi site (referenced by canonical link in Bluesky)
    const essay = (await (await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Existing Essay",
        markdown: "Full essay on my own site.",
        publishedAt: "2026-11-10T10:00:00.000Z",
      }),
    })).json()) as { id: string; urlPath: string };

    // 2. Existing pre-syndicated note already carrying syndication.bluesky.id
    const preSyn = (await (await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Already synced note.",
        publishedAt: "2026-11-11T10:00:00.000Z",
        syndication: {
          bluesky: {
            status: "published",
            id: "at://did:plc:oldwriter/app.bsky.feed.post/3presyn",
            url: "https://bsky.app/profile/writer.example.net/post/3presyn",
          },
        },
      }),
    })).json()) as { id: string };

    const photoBytes = new TextEncoder().encode("migrated-bsky-photo");
    const photoCid = cidToString(await createCid(CODEC_RAW, photoBytes));

    const carBytes = await buildSampleOldPdsCar("did:plc:oldwriter", [
      {
        collection: "app.bsky.feed.post",
        rkey: "3essaylink",
        record: {
          text: `Existing Essay\n\nhttps://example.test${essay.urlPath}`,
          createdAt: "2026-11-10T10:01:00.000Z",
        },
      },
      {
        collection: "app.bsky.feed.post",
        rkey: "3presyn",
        record: {
          text: "Already synced note.",
          createdAt: "2026-11-11T10:00:00.000Z",
        },
      },
      {
        collection: "app.bsky.feed.post",
        rkey: "3newphoto",
        record: {
          text: "Sunset from the hills.",
          createdAt: "2026-11-12T18:00:00.000Z",
          embed: {
            $type: "app.bsky.embed.images",
            images: [{ image: { $type: "blob", ref: { $link: photoCid }, mimeType: "image/jpeg", size: photoBytes.byteLength }, alt: "Hills" }],
          },
        },
      },
      {
        collection: "app.bsky.feed.post",
        rkey: "3reply1",
        record: {
          text: "Totally agree!",
          createdAt: "2026-11-13T09:00:00.000Z",
          reply: {
            root: { uri: "at://did:plc:friend/app.bsky.feed.post/3fr", cid: "bafyfr" },
            parent: { uri: "at://did:plc:friend/app.bsky.feed.post/3fr", cid: "bafyfr" },
          },
        },
      },
    ]);

    let plcDirectorySubmitted = false;
    let oldPdsDeactivated = false;
    let relayCrawled = false;

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://old.pds.example/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:oldwriter", handle: "writer.example.net", accessJwt: "old-jwt" });
      }
      if (url.startsWith("https://old.pds.example/xrpc/com.atproto.sync.getRepo")) {
        return new Response(carBytes.slice().buffer, { headers: { "content-type": "application/vnd.ipld.car" } });
      }
      if (url.startsWith("https://old.pds.example/xrpc/com.atproto.sync.listBlobs")) {
        return Response.json({ cids: [photoCid] });
      }
      if (url.startsWith("https://old.pds.example/xrpc/com.atproto.sync.getBlob")) {
        return new Response(photoBytes.slice().buffer, { headers: { "content-type": "image/jpeg" } });
      }
      if (url === "https://old.pds.example/xrpc/com.atproto.identity.requestPlcOperationSignature") {
        return new Response(null, { status: 200 });
      }
      if (url === "https://old.pds.example/xrpc/com.atproto.identity.signPlcOperation") {
        return Response.json({ operation: { type: "plc_operation", sig: "signed-op" } });
      }
      if (url === "https://plc.directory/did%3Aplc%3Aoldwriter") {
        plcDirectorySubmitted = true;
        return new Response(null, { status: 200 });
      }
      if (url === "https://old.pds.example/xrpc/com.atproto.server.deactivateAccount") {
        oldPdsDeactivated = true;
        return new Response(null, { status: 200 });
      }
      if (url === "https://bsky.network/xrpc/com.atproto.sync.requestCrawl") {
        relayCrawled = true;
        return new Response(null, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const impRes = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        oldPdsUrl: "https://old.pds.example",
        identifier: "writer.example.net",
        password: "secret",
      }),
    });
    expect(impRes.status).toBe(200);
    const summary = (await impRes.json()) as {
      did: string;
      importedBlobs: number;
      linkedPosts: number;
      importedPosts: number;
      importedReplies: number;
    };
    expect(summary.did).toBe("did:plc:oldwriter");
    expect(summary.importedBlobs).toBe(1);
    expect(summary.linkedPosts).toBe(2); // Essay (by canonical link) + preSyn (by syndication ID)
    expect(summary.importedPosts).toBe(1); // Sunset photo note only!
    expect(summary.importedReplies).toBe(1); // Reply imported separately!

    // Existing essay now carries syndication.bluesky link without creating a duplicate post
    const postsList = (await (await h.request("/api/v1/posts?kind=post", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { total: number; items: { id: string; markdown: string; photos: { url: string }[] }[] };
    expect(postsList.total).toBe(3); // 2 existing + 1 new photo note (zero duplicates, reply excluded!)
    const importedPhotoPost = postsList.items.find((p) => p.markdown.startsWith("Sunset from the hills."));
    expect(importedPhotoPost?.photos[0]?.url).toMatch(/^\/media\//);
    expect(importedPhotoPost?.markdown).toContain(`](${importedPhotoPost!.photos[0]!.url})`);
    expect((await h.request(importedPhotoPost!.photos[0]!.url)).status).toBe(200);

    // Re-running import is 100% idempotent (zero new posts/replies created)
    const impRes2 = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        oldPdsUrl: "https://old.pds.example",
        identifier: "writer.example.net",
        password: "secret",
      }),
    });
    const summary2 = (await impRes2.json()) as { importedPosts: number; importedReplies: number; skippedDuplicates: number };
    expect(summary2.importedPosts).toBe(0);
    expect(summary2.importedReplies).toBe(0);
    expect(summary2.skippedDuplicates).toBe(4);

    // Complete 2-step PLC identity cutover (keeps all Bluesky followers on did:plc:oldwriter!)
    const reqRes = await h.request("/api/v1/migrate/bluesky/plc/request", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ oldPdsUrl: "https://old.pds.example", identifier: "writer.example.net", password: "secret" }),
    });
    expect(reqRes.status).toBe(200);

    const subRes = await h.request("/api/v1/migrate/bluesky/plc/submit", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        oldPdsUrl: "https://old.pds.example",
        identifier: "writer.example.net",
        password: "secret",
        plcToken: "ABC-123",
      }),
    });
    expect(subRes.status).toBe(200);
    expect(plcDirectorySubmitted).toBe(true);
    expect(oldPdsDeactivated).toBe(true);
    expect(relayCrawled).toBe(true);
  });

  it("never requests the account transfer while the old PDS's media list is incomplete", async () => {
    const carBytes = await buildSampleOldPdsCar("did:plc:oldwriter", [
      { collection: "app.bsky.feed.post", rkey: "3a", record: { text: "Hi", createdAt: "2026-11-12T18:00:00.000Z" } },
    ]);
    const blobs = await Promise.all(
      Array.from({ length: 25 }, async (_, i) => {
        const bytes = new TextEncoder().encode(`blob-${i}`);
        return { cid: cidToString(await createCid(CODEC_RAW, bytes)), bytes };
      })
    );
    let listingFails = true;
    let plcRequested = false;
    await h.setMockFetch(async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:oldwriter", handle: "writer.example.net", accessJwt: "old-jwt" });
      }
      if (url.pathname === "/xrpc/com.atproto.sync.getRepo") {
        return new Response(carBytes.slice().buffer, { headers: { "content-type": "application/vnd.ipld.car" } });
      }
      if (url.pathname === "/xrpc/com.atproto.sync.listBlobs") {
        // One blob per page, so 25 pages in all
        const page = Number(url.searchParams.get("cursor") ?? "0");
        if (listingFails && page === 1) return new Response("busy", { status: 503 });
        return Response.json({ cids: [blobs[page]!.cid], ...(page + 1 < blobs.length ? { cursor: String(page + 1) } : {}) });
      }
      if (url.pathname === "/xrpc/com.atproto.sync.getBlob") {
        const blob = blobs.find((b) => b.cid === url.searchParams.get("cid"))!;
        return new Response(blob.bytes.slice().buffer, { headers: { "content-type": "image/jpeg" } });
      }
      if (url.pathname === "/xrpc/com.atproto.identity.requestPlcOperationSignature") {
        plcRequested = true;
        return new Response(null, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });
    const migrate = () =>
      h.request("/api/v1/migrate/bluesky/import", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ oldPdsUrl: "https://old.pds.example", identifier: "writer.example.net", password: "secret", requestPlc: true }),
      });

    const failed = await migrate();
    expect(failed.status).toBe(400);
    expect(plcRequested).toBe(false);

    listingFails = false;
    const done = await migrate();
    expect(done.status).toBe(200);
    const summary = (await done.json()) as { totalBlobs: number; importedBlobs: number; plcTokenSent: boolean };
    expect(summary.totalBlobs).toBe(25);
    expect(summary.importedBlobs).toBe(25);
    expect(summary.plcTokenSent).toBe(true);
  });

  it("migrates a Mastodon archive (sets alsoKnownAs for follower move, skips boosts, deduplicates and preserves self-reply links)", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { activitypub: true },
        activitypubConfig: { handle: "writer" },
      }),
    });

    const essay = (await (await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Existing Essay",
        markdown: "Already on Sumi.",
        publishedAt: "2026-11-10T10:00:00.000Z",
      }),
    })).json()) as { id: string; urlPath: string };

    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://social.example.org/.well-known/webfinger")) {
        return Response.json({
          subject: "acct:writer@social.example.org",
          links: [{ rel: "self", type: "application/activity+json", href: "https://social.example.org/users/writer" }],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const outboxJson = {
      orderedItems: [
        { type: "Announce", object: "https://other.example/posts/boosted" },
        {
          type: "Create",
          object: {
            id: "https://social.example.org/users/writer/statuses/101",
            url: "https://social.example.org/@writer/101",
            published: "2026-11-10T10:02:00Z",
            content: `<p>Existing Essay <a href="https://example.test${essay.urlPath}">link</a></p>`,
          },
        },
        {
          type: "Create",
          object: {
            id: "https://social.example.org/users/writer/statuses/102",
            url: "https://social.example.org/@writer/102",
            published: "2026-11-14T12:00:00Z",
            content: "<p>Morning coffee walk.</p>",
            tag: [{ type: "Hashtag", name: "#coffee" }],
            attachment: [{ url: "media_attachments/coffee.jpg", mediaType: "image/jpeg", name: "Latte" }],
          },
        },
        {
          type: "Create",
          object: {
            id: "https://social.example.org/users/writer/statuses/103",
            url: "https://social.example.org/@writer/103",
            published: "2026-11-14T12:05:00Z",
            inReplyTo: "https://social.example.org/@writer/102",
            content: "<p>Follow-up reply to my own walk note.</p>",
          },
        },
      ],
    };

    const migRes = await h.request("/api/v1/migrate/mastodon", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "archive",
        alsoKnownAs: "@writer@social.example.org",
        outboxJson,
        mediaFiles: [
          {
            path: "media_attachments/coffee.jpg",
            contentBase64: btoa("coffee-jpeg-bytes"),
            contentType: "image/jpeg",
          },
        ],
      }),
    });
    expect(migRes.status).toBe(200);
    const summary = (await migRes.json()) as {
      alsoKnownAs: string[];
      linkedPosts: number;
      importedPosts: number;
      importedReplies: number;
      skippedBoosts: number;
      importedMedia: number;
    };
    expect(summary.alsoKnownAs).toContain("https://social.example.org/users/writer");
    expect(summary.skippedBoosts).toBe(1);
    expect(summary.linkedPosts).toBe(1);
    expect(summary.importedPosts).toBe(1);
    expect(summary.importedReplies).toBe(1);
    expect(summary.importedMedia).toBe(1);

    // Sumi ActivityPub Actor advertises alsoKnownAs so Mastodon's "Move to a different account" transfers followers
    const actorRes = await h.request("/users/writer", { headers: { accept: "application/activity+json" } });
    expect(actorRes.status).toBe(200);
    const actor = (await actorRes.json()) as { alsoKnownAs?: string | string[] };
    const akaList = Array.isArray(actor.alsoKnownAs) ? actor.alsoKnownAs : [actor.alsoKnownAs];
    expect(akaList).toContain("https://social.example.org/users/writer");

    // Verify self-reply's inReplyTo was rewritten to the imported post's canonical Sumi URL (no broken Mastodon link!)
    const repliesList = (await (await h.request("/api/v1/posts?kind=reply", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { items: { inReplyTo: string; markdown: string }[] };
    expect(repliesList.items.length).toBe(1);
    expect(repliesList.items[0]?.inReplyTo).toMatch(/^https:\/\/example\.test\/2026\/11\/14\/morning-coffee-walk\/$/);

    // Re-running migration creates zero duplicates
    const migRes2 = await h.request("/api/v1/migrate/mastodon", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "archive", outboxJson }),
    });
    const summary2 = (await migRes2.json()) as { linkedPosts: number; importedPosts: number; importedReplies: number };
    expect(summary2.importedPosts).toBe(0);
    expect(summary2.importedReplies).toBe(0);
    expect(summary2.linkedPosts).toBe(3);

    // Unlinking a saved alias removes it cleanly
    const unlinkRes = await h.request("/api/v1/migrate/mastodon/link", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ actorUri: "https://social.example.org/users/writer" }),
    });
    expect(unlinkRes.status).toBe(200);
    const unlinked = (await unlinkRes.json()) as { alsoKnownAs: string[] };
    expect(unlinked.alsoKnownAs).toEqual([]);
  });

  it("supports Mastodon read-only OAuth migration (posts, media, following and token revocation)", async () => {
    let oauthRevoked = false;
    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mastodon.example/api/v1/apps") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { scopes?: string };
        expect(body.scopes).toBe("read:accounts read:statuses read:follows");
        return Response.json({ client_id: "cid_mig", client_secret: "csec_mig" });
      }
      if (url === "https://mastodon.example/oauth/token") {
        return Response.json({ access_token: "masto_mig_tok" });
      }
      if (url === "https://mastodon.example/api/v1/accounts/verify_credentials") {
        return Response.json({ id: "42", username: "alex", url: "https://mastodon.example/@alex" });
      }
      if (url.startsWith("https://mastodon.example/.well-known/webfinger")) {
        return Response.json({
          subject: "acct:alex@mastodon.example",
          links: [{ rel: "self", type: "application/activity+json", href: "https://mastodon.example/users/alex" }],
        });
      }
      if (url.startsWith("https://mastodon.example/api/v1/accounts/42/statuses")) {
        return Response.json([
          {
            id: "s1",
            url: "https://mastodon.example/@alex/s1",
            created_at: "2026-11-18T10:00:00.000Z",
            content: "<p>Hello from OAuth import</p>",
            tags: [{ name: "indieweb" }],
            media_attachments: [],
          },
        ]);
      }
      if (url.startsWith("https://mastodon.example/api/v1/accounts/42/following")) {
        return Response.json([{ acct: "friend@remote.example", username: "friend" }]);
      }
      if (url.startsWith("https://remote.example/.well-known/webfinger")) {
        return Response.json({
          subject: "acct:friend@remote.example",
          links: [{ rel: "self", type: "application/activity+json", href: "https://remote.example/users/friend" }],
        });
      }
      if (url === "https://remote.example/users/friend") {
        return Response.json({
          id: "https://remote.example/users/friend",
          type: "Person",
          preferredUsername: "friend",
          name: "Friend",
          inbox: "https://remote.example/users/friend/inbox",
        });
      }
      if (url === "https://mastodon.example/oauth/revoke") {
        oauthRevoked = true;
        return new Response(null, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const startRes = await h.request("/api/v1/migrate/mastodon/oauth/start", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ handleOrInstance: "@alex@mastodon.example" }),
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as { authorizeUrl: string };
    const authUrl = new URL(started.authorizeUrl);
    expect(authUrl.origin).toBe("https://mastodon.example");
    const state = authUrl.searchParams.get("state")!;
    expect(state).toBeTruthy();

    const sessionCookie = await h.createSessionCookie();
    const cbRes = await h.request(
      `/admin/social/migrate/mastodon/callback?code=authcode123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: sessionCookie } }
    );
    expect(cbRes.status).toBe(302);
    const location = cbRes.headers.get("location")!;
    expect(location).toContain("masto_migrated=1");
    expect(location).toContain("posts=1");
    expect(location).toContain("follows=1");
    expect(oauthRevoked).toBe(true);

    const siteRes = await h.request("/api/v1/site", { headers: { authorization: `Bearer ${token}` } });
    const site = (await siteRes.json()) as { activitypubConfig: { alsoKnownAs: string[] } };
    expect(site.activitypubConfig.alsoKnownAs).toContain("https://mastodon.example/users/alex");
  });

  it("hardens Bluesky PDS migration: auto-discovers PDS, handles 2FA, chunks blobs, preserves recovery keys, re-signs head and keeps account inactive until cutover", async () => {
    const blobA = new TextEncoder().encode("photo-a");
    const blobB = new TextEncoder().encode("photo-b");
    const cidA = cidToString(await createCid(CODEC_RAW, blobA));
    const cidB = cidToString(await createCid(CODEC_RAW, blobB));

    const carBytes = await buildSampleOldPdsCar("did:plc:migrated2fa", [
      {
        collection: "app.bsky.feed.post",
        rkey: "3twophotos",
        record: {
          text: "Two photos from the coast.",
          createdAt: "2026-11-20T12:00:00.000Z",
          embed: {
            $type: "app.bsky.embed.images",
            images: [
              { image: { $type: "blob", ref: { $link: cidA }, mimeType: "image/jpeg", size: blobA.byteLength }, alt: "A" },
              { image: { $type: "blob", ref: { $link: cidB }, mimeType: "image/jpeg", size: blobB.byteLength }, alt: "B" },
            ],
          },
        },
      },
    ]);

    let loginCalls = 0;
    const capturedPlc: {
      body: { rotationKeys?: string[]; alsoKnownAs?: string[]; verificationMethods?: { atproto?: string } } | null;
    } = { body: null };
    const existingRecoveryKey = "did:key:zQ3shUserBackupRecoveryKey123";

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://alex.example/.well-known/atproto-did") {
        return new Response("did:plc:migrated2fa", { status: 200 });
      }
      if (url === "https://plc.directory/did%3Aplc%3Amigrated2fa") {
        if (init?.method === "POST") return new Response(null, { status: 200 });
        return Response.json({
          id: "did:plc:migrated2fa",
          service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://custom.pds.example" }],
        });
      }
      if (url === "https://plc.directory/did%3Aplc%3Amigrated2fa/data") {
        return Response.json({
          did: "did:plc:migrated2fa",
          rotationKeys: [existingRecoveryKey],
          alsoKnownAs: ["at://alex.example"],
        });
      }
      if (url === "https://custom.pds.example/xrpc/com.atproto.server.createSession") {
        loginCalls++;
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { authFactorToken?: string };
        if (!reqBody.authFactorToken) {
          return Response.json({ error: "AuthFactorTokenRequired", message: "Sign-in code sent" }, { status: 401 });
        }
        return Response.json({ did: "did:plc:migrated2fa", handle: "alex.example", accessJwt: "jwt-2fa-ok" });
      }
      if (url.startsWith("https://custom.pds.example/xrpc/com.atproto.sync.getRepo")) {
        return new Response(carBytes.slice().buffer, { headers: { "content-type": "application/vnd.ipld.car" } });
      }
      if (url.startsWith("https://custom.pds.example/xrpc/com.atproto.sync.listBlobs")) {
        return Response.json({ cids: [cidA, cidB] });
      }
      if (url.startsWith("https://custom.pds.example/xrpc/com.atproto.sync.getBlob")) {
        const cid = new URL(url).searchParams.get("cid");
        const data = cid === cidA ? blobA : blobB;
        return new Response(data.slice().buffer, { headers: { "content-type": "image/jpeg" } });
      }
      if (url === "https://custom.pds.example/xrpc/com.atproto.identity.requestPlcOperationSignature") {
        return new Response(null, { status: 200 });
      }
      if (url === "https://custom.pds.example/xrpc/com.atproto.identity.signPlcOperation") {
        capturedPlc.body = JSON.parse(String(init?.body ?? "{}")) as typeof capturedPlc.body;
        return Response.json({ operation: { type: "plc_operation", sig: "ok" } });
      }
      if (url === "https://custom.pds.example/xrpc/com.atproto.server.deactivateAccount") {
        return new Response(null, { status: 200 });
      }
      if (url === "https://bsky.network/xrpc/com.atproto.sync.requestCrawl") {
        return new Response(null, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });

    // 1. First login attempt without 2FA triggers 401 auth_factor_required (after auto-discovering custom.pds.example!)
    const no2faRes = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ identifier: "alex.example", password: "main-password", requestPlc: true }),
    });
    expect(no2faRes.status).toBe(401);
    expect(((await no2faRes.json()) as { error: string }).error).toBe("auth_factor_required");

    // 2. Disabling media storage refuses to migrate an account with blobs
    await h.setMediaEnabled(false);
    const noMediaRes = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        identifier: "alex.example",
        password: "main-password",
        authFactorToken: "12345-67890",
        requestPlc: true,
      }),
    });
    expect(noMediaRes.status).toBe(400);
    expect(((await noMediaRes.json()) as { message: string }).message).toContain("Media storage");
    await h.setMediaEnabled(true);

    // 3. Batch 1 downloads 1 of 2 blobs, keeps account inactive, defers PLC email until all blobs finish
    const batch1Res = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        identifier: "alex.example",
        password: "main-password",
        authFactorToken: "12345-67890",
        requestPlc: true,
        maxBlobsPerBatch: 1,
      }),
    });
    expect(batch1Res.status).toBe(200);
    const batch1 = (await batch1Res.json()) as {
      migrationSessionId: string;
      hasMoreBlobs: boolean;
      remainingBlobs: number;
      plcTokenSent: boolean;
    };
    expect(batch1.hasMoreBlobs).toBe(true);
    expect(batch1.remainingBlobs).toBe(1);
    expect(batch1.plcTokenSent).toBe(false);

    // Account MUST stay deactivated until PLC cutover completes
    const statusBefore = (await (await h.request("/xrpc/com.atproto.sync.getRepoStatus?did=did:plc:migrated2fa")).json()) as {
      active: boolean;
    };
    expect(statusBefore.active).toBe(false);

    // 4. Batch 2 reuses migrationSessionId (no second login!), finishes blobs, imports post and emails PLC code
    const loginCallsBeforeBatch2 = loginCalls;
    const batch2Res = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        migrationSessionId: batch1.migrationSessionId,
        requestPlc: true,
        maxBlobsPerBatch: 1,
      }),
    });
    expect(batch2Res.status).toBe(200);
    const batch2 = (await batch2Res.json()) as {
      hasMoreBlobs: boolean;
      remainingBlobs: number;
      plcTokenSent: boolean;
      importedPosts: number;
    };
    expect(batch2.hasMoreBlobs).toBe(false);
    expect(batch2.remainingBlobs).toBe(0);
    expect(batch2.plcTokenSent).toBe(true);
    expect(batch2.importedPosts).toBe(1);
    expect(loginCalls).toBe(loginCallsBeforeBatch2);

    // 5. Step 2 cutover reuses migrationSessionId (still zero extra logins!), preserves existing rotation key, activates PDS & emits firehose events
    const subRes = await h.request("/api/v1/migrate/bluesky/plc/submit", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        migrationSessionId: batch1.migrationSessionId,
        plcToken: "EMAIL-CODE-99",
      }),
    });
    expect(subRes.status).toBe(200);
    expect(loginCalls).toBe(loginCallsBeforeBatch2);
    expect(capturedPlc.body?.rotationKeys).toContain(existingRecoveryKey);
    expect(capturedPlc.body?.rotationKeys?.length).toBe(2);

    // Cryptographically verify that the exported CAR head commit is re-signed with Sumi's NEW #atproto key!
    const atprotoDidKey = capturedPlc.body?.verificationMethods?.atproto;
    expect(atprotoDidKey).toMatch(/^did:key:z/);
    const exportedCar = new Uint8Array(
      await (await h.request("/xrpc/com.atproto.sync.getRepo?did=did:plc:migrated2fa")).arrayBuffer()
    );
    const reader = readCarBytes(exportedCar);
    const headCid = reader.roots[0]!.$link;
    let headBytes: Uint8Array | null = null;
    for (const block of reader) {
      if (cidToString(block.cid) === headCid) {
        headBytes = block.bytes;
        break;
      }
    }
    expect(headBytes).toBeTruthy();
    const headCommit = cborDecode(headBytes!) as {
      did: string;
      version: number;
      data: unknown;
      rev: string;
      prev: unknown;
      sig: { $bytes: string };
    };
    const unsignedHeadBytes = cborEncode({
      did: headCommit.did,
      version: headCommit.version,
      data: headCommit.data,
      rev: headCommit.rev,
      prev: headCommit.prev,
    });
    const sigBytes = new Uint8Array(fromBytes(headCommit.sig));
    const dataBytes = new Uint8Array(unsignedHeadBytes);
    const sigValid = await verifySigWithDidKey(atprotoDidKey!, sigBytes, dataBytes);
    expect(sigValid).toBe(true);

    const statusAfter = (await (await h.request("/xrpc/com.atproto.sync.getRepoStatus?did=did:plc:migrated2fa")).json()) as {
      active: boolean;
      rev: string;
    };
    expect(statusAfter.active).toBe(true);
    expect(statusAfter.rev).toBeTruthy();

    // Firehose now has #identity, #account (active=true) and #sync activation frames
    const fhEvents = await h.queryDb<{ seq: number }>("SELECT seq FROM pds_firehose_events ORDER BY seq ASC");
    expect(fhEvents.length).toBeGreaterThanOrEqual(3);

    // Admin social page script compiles cleanly with zero JS syntax errors
    const sess = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
    const socialRes = await h.request("/admin/social", { headers: { cookie } });
    expect(socialRes.status).toBe(200);
    const socialHtml = await socialRes.text();
    expect(socialHtml).toContain("Sign in with Mastodon");
    expect(socialHtml).toContain("Import account and send transfer code");
    const scriptMatch = /<script type="text\/sumi-page" id="admin-page-script">([\s\S]*?)<\/script>/.exec(socialHtml);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });

  it("handles .bsky.social handle switch, private preferences, AppView proxy, migrate-out signing, facets, link-card/photo dedupe, Mastodon privacy guard and ZIP archive import", async () => {
    // 1. Existing long essay and a captionless photo post on Sumi
    const essay = (await (await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Long Essay On Indie Web",
        markdown:
          "This is a longer essay about owning your own corner of the internet with full syndication and durable links that exceed three hundred characters easily.",
        publishedAt: "2026-11-22T10:00:00.000Z",
      }),
    })).json()) as { id: string; urlPath: string };

    // Shared photo bytes cross-posted as a captionless photo to both Bluesky & Mastodon
    const sharedPhotoBytes = new TextEncoder().encode("shared-coastal-photo-bytes-for-dedupe");
    const sharedPhotoCid = cidToString(await createCid(CODEC_RAW, sharedPhotoBytes));

    // Mastodon ZIP archive containing: public photo post, private/followers-only post, DM, and following CSV
    const mastodonOutbox = {
      orderedItems: [
        {
          type: "Create",
          to: ["https://www.w3.org/ns/activitystreams#Public"],
          object: {
            id: "https://mastodon.example/users/alex/statuses/501",
            url: "https://mastodon.example/@alex/501",
            published: "2026-11-22T12:00:00Z",
            content: "",
            attachment: [{ url: "media_attachments/files/shared.jpg", mediaType: "image/jpeg", name: "Coast" }],
          },
        },
        {
          type: "Create",
          to: ["https://mastodon.example/users/alex/followers"],
          cc: [],
          object: {
            id: "https://mastodon.example/users/alex/statuses/502",
            url: "https://mastodon.example/@alex/502",
            published: "2026-11-22T12:05:00Z",
            content: "<p>Followers only secret post</p>",
          },
        },
        {
          type: "Create",
          to: ["https://other.example/users/bob"],
          cc: [],
          object: {
            id: "https://mastodon.example/users/alex/statuses/503",
            url: "https://mastodon.example/@alex/503",
            published: "2026-11-22T12:06:00Z",
            content: "<p>Private DM never publish this</p>",
          },
        },
      ],
    };
    const mastoZip = buildZipArchive([
      { path: "outbox.json", data: new TextEncoder().encode(JSON.stringify(mastodonOutbox)) },
      { path: "media_attachments/files/shared.jpg", data: sharedPhotoBytes },
    ]);

    const zipRes = await h.request("/api/v1/migrate/mastodon/archive-zip", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/zip" },
      body: mastoZip.slice().buffer,
    });
    expect(zipRes.status).toBe(200);
    const zipSummary = (await zipRes.json()) as {
      importedPosts: number;
      importedMedia: number;
      skippedPrivate: number;
    };
    expect(zipSummary.importedPosts).toBe(1);
    expect(zipSummary.importedMedia).toBe(1);
    expect(zipSummary.skippedPrivate).toBe(2);

    // Confirm neither the followers-only post nor the DM was published
    const afterMastoPosts = (await (await h.request("/api/v1/posts?kind=post", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { items: Array<{ markdown: string }> };
    expect(afterMastoPosts.items.some((p) => p.markdown.includes("secret") || p.markdown.includes("DM"))).toBe(false);

    // 2. Now migrate a *.bsky.social account with:
    //    - A link-card post referencing the existing essay (embed.external.uri) -> MUST dedupe!
    //    - A captionless photo post with the exact same sharedPhotoBytes -> MUST dedupe via media SHA-256!
    //    - A brand new post with a truncated UTF-8 facet URL -> MUST reconstruct full Markdown link!
    const facetText = "Read more at example.org/very/long/... today!";
    const byteStart = new TextEncoder().encode("Read more at ").byteLength;
    const byteEnd = byteStart + new TextEncoder().encode("example.org/very/long/...").byteLength;

    const bskyCar = await buildSampleOldPdsCar("did:plc:bskysocialuser", [
      {
        collection: "app.bsky.feed.post",
        rkey: "3carddedupe",
        record: {
          text: "New write-up on the blog",
          createdAt: "2026-11-22T10:02:00.000Z",
          embed: {
            $type: "app.bsky.embed.external",
            external: { uri: `https://example.test${essay.urlPath}`, title: "Long Essay On Indie Web" },
          },
        },
      },
      {
        collection: "app.bsky.feed.post",
        rkey: "3photodedupe",
        record: {
          text: "",
          createdAt: "2026-11-22T12:01:00.000Z",
          embed: {
            $type: "app.bsky.embed.images",
            images: [{ image: { $type: "blob", ref: { $link: sharedPhotoCid }, mimeType: "image/jpeg", size: sharedPhotoBytes.byteLength }, alt: "Coast" }],
          },
        },
      },
      {
        collection: "app.bsky.feed.post",
        rkey: "3facetlink",
        record: {
          text: facetText,
          createdAt: "2026-11-23T09:00:00.000Z",
          facets: [
            {
              index: { byteStart, byteEnd },
              features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://example.org/very/long/full-article" }],
            },
          ],
        },
      },
    ]);

    let capturedPlc: { alsoKnownAs?: string[] } | null = null;
    let proxiedServiceJwt = "";

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://old.bsky.example/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:bskysocialuser", handle: "alice.bsky.social", accessJwt: "bsky-jwt" });
      }
      if (url.startsWith("https://old.bsky.example/xrpc/com.atproto.sync.getRepo")) {
        return new Response(bskyCar.slice().buffer, { headers: { "content-type": "application/vnd.ipld.car" } });
      }
      if (url.startsWith("https://old.bsky.example/xrpc/com.atproto.sync.listBlobs")) {
        return Response.json({ cids: [sharedPhotoCid] });
      }
      if (url.startsWith("https://old.bsky.example/xrpc/com.atproto.sync.getBlob")) {
        return new Response(sharedPhotoBytes.slice().buffer, { headers: { "content-type": "image/jpeg" } });
      }
      if (url === "https://old.bsky.example/xrpc/app.bsky.actor.getPreferences") {
        return Response.json({ preferences: [{ $type: "app.bsky.actor.defs#savedFeedsPrefV2", items: [] }] });
      }
      if (url === "https://old.bsky.example/xrpc/com.atproto.identity.requestPlcOperationSignature") {
        return new Response(null, { status: 200 });
      }
      if (url === "https://plc.directory/did%3Aplc%3Abskysocialuser/data") {
        return Response.json({
          did: "did:plc:bskysocialuser",
          rotationKeys: ["did:key:zQ3shOldKey"],
          alsoKnownAs: ["at://alice.bsky.social"],
          verificationMethods: { atproto: "did:key:zQ3shOldSign" },
          services: { atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: "https://old.bsky.example" } },
        });
      }
      if (url === "https://plc.directory/did%3Aplc%3Abskysocialuser/log/audit") {
        return Response.json([{ cid: "bafyreiprevplccid123", nullified: false }]);
      }
      if (url === "https://old.bsky.example/xrpc/com.atproto.identity.signPlcOperation") {
        capturedPlc = JSON.parse(String(init?.body ?? "{}")) as { alsoKnownAs?: string[] };
        return Response.json({ operation: { type: "plc_operation", sig: "ok" } });
      }
      if (url === "https://plc.directory/did%3Aplc%3Abskysocialuser") {
        return new Response(null, { status: 200 });
      }
      if (url === "https://old.bsky.example/xrpc/com.atproto.server.deactivateAccount") {
        return new Response(null, { status: 200 });
      }
      if (url === "https://bsky.network/xrpc/com.atproto.sync.requestCrawl") {
        return new Response(null, { status: 200 });
      }
      if (url.startsWith("https://api.bsky.app/xrpc/app.bsky.feed.getTimeline")) {
        proxiedServiceJwt = new Headers(init?.headers).get("authorization") ?? "";
        return Response.json({ feed: [] });
      }
      return new Response("Not Found", { status: 404 });
    });

    const impRes = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        oldPdsUrl: "https://old.bsky.example",
        identifier: "alice.bsky.social",
        password: "main-password",
        requestPlc: true,
      }),
    });
    expect(impRes.status).toBe(200);
    const imp = (await impRes.json()) as {
      handle: string;
      handleChangedFrom?: string;
      migrationSessionId: string;
      importedPreferences: number;
      linkedPosts: number;
      importedPosts: number;
    };
    // *.bsky.social handle automatically switches to Sumi's domain (example.test)
    expect(imp.handleChangedFrom).toBe("alice.bsky.social");
    expect(imp.handle).toBe("example.test");
    expect(imp.importedPreferences).toBe(1);
    // Both the link-card essay AND the cross-posted captionless photo deduplicated! Only the facet note was added!
    expect(imp.linkedPosts).toBe(2);
    expect(imp.importedPosts).toBe(1);

    const allPosts = (await (await h.request("/api/v1/posts?kind=post", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { items: Array<{ markdown: string }> };
    expect(allPosts.items.length).toBe(3); // essay + shared photo + facet note (zero duplicates!)
    const facetPost = allPosts.items.find((p) => p.markdown.includes("Read more at"));
    expect(facetPost?.markdown).toContain("[example.org/very/long/...](https://example.org/very/long/full-article)");

    // Complete PLC cutover: stale at://alice.bsky.social is stripped and at://example.test is primary!
    const cutoverRes = await h.request("/api/v1/migrate/bluesky/plc/submit", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ migrationSessionId: imp.migrationSessionId, plcToken: "CODE-777" }),
    });
    expect(cutoverRes.status).toBe(200);
    expect((capturedPlc as { alsoKnownAs?: string[] } | null)?.alsoKnownAs).toEqual(["at://example.test"]);

    // Verify migrated preferences are served on Sumi PDS
    const prefsRes = await h.request("/xrpc/app.bsky.actor.getPreferences", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(prefsRes.status).toBe(200);
    expect(((await prefsRes.json()) as { preferences: unknown[] }).preferences).toHaveLength(1);

    // Verify AppView proxy works with ES256 service-auth JWT signed by Sumi's PDS key
    const tlRes = await h.request("/xrpc/app.bsky.feed.getTimeline?limit=10", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(tlRes.status).toBe(200);
    expect(proxiedServiceJwt).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    // Verify migrate-out endpoints (getServiceAuth + signPlcOperation + paginated listBlobs)
    const svcAuthRes = await h.request(
      "/xrpc/com.atproto.server.getServiceAuth?aud=did:web:newpds.example&lxm=com.atproto.server.createAccount",
      { headers: { authorization: `Bearer ${token}` } }
    );
    expect(svcAuthRes.status).toBe(200);
    expect(((await svcAuthRes.json()) as { token: string }).token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    const owner = { authorization: `Bearer ${token}` };
    await h.request("/xrpc/com.atproto.identity.requestPlcOperationSignature", { method: "POST", headers: owner });
    const challenge = await h.request("/api/v1/migrate/bluesky/plc/code", { headers: owner });
    const { code } = await challenge.json() as { code: string };
    const signOutRes = await h.request("/xrpc/com.atproto.identity.signPlcOperation", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ token: code, alsoKnownAs: ["at://example.test"] }),
    });
    expect(signOutRes.status).toBe(200);
    const signOutJson = (await signOutRes.json()) as { operation: { prev: string; sig: string } };
    expect(signOutJson.operation.prev).toBe("bafyreiprevplccid123");
    expect(signOutJson.operation.sig).toBeTruthy();

    const blobsRes = await h.request("/xrpc/com.atproto.sync.listBlobs?limit=1");
    expect(blobsRes.status).toBe(200);
    const blobsJson = (await blobsRes.json()) as { cids: string[] };
    expect(blobsJson.cids).toEqual([sharedPhotoCid]);
  });

  it("enforces explicit media-skip confirmation when R2 storage is disabled and fixes media MIME/avatar/audio/video edge cases", async () => {
    // 1x1 PNG bytes (valid PNG header + IHDR for dimension extraction & magic-byte MIME sniffing)
    const tinyPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x06,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    const tinyMp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

    // 1. With media storage DISABLED: Mastodon OAuth, Mastodon archive/ZIP, and Bluesky import require allowSkipMedia
    await h.setMediaEnabled(false);

    const sess = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
    const socialNoR2 = await h.request("/admin/social", { headers: { cookie } });
    expect(socialNoR2.status).toBe(200);
    const socialNoR2Html = await socialNoR2.text();
    expect(socialNoR2Html).toContain("mig-masto-storage-warn");
    expect(socialNoR2Html).toContain("mig-bsky-storage-warn");
    expect(socialNoR2Html).toContain("mig-masto-skip-media-ack");
    expect(socialNoR2Html).toContain("mig-bsky-skip-media-ack");
    expect(socialNoR2Html).toContain("data-migration-storage-setup");
    const scriptMatch = /<script type="text\/sumi-page" id="admin-page-script">([\s\S]*?)<\/script>/.exec(socialNoR2Html);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();

    const mastoOauthBlocked = await h.request("/api/v1/migrate/mastodon/oauth/start", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ handleOrInstance: "@alex@mastodon.example" }),
    });
    expect(mastoOauthBlocked.status).toBe(400);
    expect(((await mastoOauthBlocked.json()) as { error: string }).error).toBe("media_storage_confirmation_required");

    const sampleOutbox = {
      orderedItems: [
        {
          type: "Create",
          to: ["https://www.w3.org/ns/activitystreams#Public"],
          object: {
            id: "https://mastodon.example/users/alex/statuses/701",
            url: "https://mastodon.example/@alex/701",
            published: "2026-11-25T10:00:00Z",
            content: "<p>Text survives without R2.</p>",
            attachment: [{ url: "https://files.mastodon.example/photo.png?v=1", mediaType: "image/png", name: "Skipped" }],
          },
        },
        {
          type: "Create",
          to: ["https://www.w3.org/ns/activitystreams#Public"],
          object: {
            id: "https://mastodon.example/users/alex/statuses/702",
            url: "https://mastodon.example/@alex/702",
            published: "2026-11-25T10:05:00Z",
            content: "",
            attachment: [{ url: "https://files.mastodon.example/only-photo.png", mediaType: "image/png" }],
          },
        },
      ],
    };

    const mastoArchiveBlocked = await h.request("/api/v1/migrate/mastodon", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "archive", outboxJson: sampleOutbox }),
    });
    expect(mastoArchiveBlocked.status).toBe(400);
    expect(((await mastoArchiveBlocked.json()) as { error: string }).error).toBe("media_storage_confirmation_required");

    // Step 1 identity_only STILL succeeds without R2!
    const identityOnlyOk = await h.request("/api/v1/migrate/mastodon", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "identity_only", alsoKnownAs: "https://mastodon.example/users/alex" }),
    });
    expect(identityOnlyOk.status).toBe(200);

    // With explicit allowSkipMedia: true, Mastodon archive imports text posts cleanly without hotlinking old server URLs
    const mastoArchiveSkipped = await h.request("/api/v1/migrate/mastodon", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "archive", outboxJson: sampleOutbox, allowSkipMedia: true }),
    });
    expect(mastoArchiveSkipped.status).toBe(200);
    const skipSummary = (await mastoArchiveSkipped.json()) as { importedPosts: number; skippedMedia: number };
    expect(skipSummary.importedPosts).toBe(1); // media-only post skipped cleanly
    expect(skipSummary.skippedMedia).toBe(2);
    const postsAfterSkip = (await (await h.request("/api/v1/posts?kind=post", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { items: Array<{ markdown: string; photos: unknown[] }> };
    expect(postsAfterSkip.items[0]?.markdown).toBe("Text survives without R2.");
    expect(postsAfterSkip.items[0]?.photos).toEqual([]); // zero hotlinked URLs!

    // Bluesky without allowSkipMedia is blocked upfront, and WITH allowSkipMedia: true imports text + skips blobs cleanly
    const bskyPngCid = cidToString(await createCid(CODEC_RAW, tinyPng));
    const bskyAvatarCid = cidToString(await createCid(CODEC_RAW, tinyPng));
    const bskyVideoBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const bskyVideoCid = cidToString(await createCid(CODEC_RAW, bskyVideoBytes));
    const carBytes = await buildSampleOldPdsCar("did:plc:mediatest", [
      {
        collection: "app.bsky.actor.profile",
        rkey: "self",
        record: {
          displayName: "Media Tester",
          avatar: { $type: "blob", ref: { $link: bskyAvatarCid }, mimeType: "image/png", size: tinyPng.byteLength },
        },
      },
      {
        collection: "app.bsky.feed.post",
        rkey: "3bskytextphoto",
        record: {
          text: "Bluesky post with PNG.",
          createdAt: "2026-11-26T10:00:00.000Z",
          embed: {
            $type: "app.bsky.embed.images",
            images: [{ image: { $type: "blob", ref: { $link: bskyPngCid }, mimeType: "image/png", size: tinyPng.byteLength }, alt: "Tiny PNG" }],
          },
        },
      },
      {
        collection: "app.bsky.feed.post",
        rkey: "3bskyquotevid",
        record: {
          text: "Quote with video.",
          createdAt: "2026-11-26T11:00:00.000Z",
          embed: {
            $type: "app.bsky.embed.recordWithMedia",
            record: { uri: "at://did:plc:other/app.bsky.feed.post/3q", cid: "bafyq" },
            media: {
              $type: "app.bsky.embed.video",
              video: { $type: "blob", ref: { $link: bskyVideoCid }, mimeType: "video/mp4", size: bskyVideoBytes.byteLength },
              alt: "Nested video alt",
            },
          },
        },
      },
    ]);

    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://old.pds.example/xrpc/com.atproto.server.createSession") {
        return Response.json({ did: "did:plc:mediatest", handle: "tester.bsky.social", accessJwt: "jwt-m" });
      }
      if (url.startsWith("https://old.pds.example/xrpc/com.atproto.sync.getRepo")) {
        return new Response(carBytes.slice().buffer, { headers: { "content-type": "application/vnd.ipld.car" } });
      }
      if (url.startsWith("https://old.pds.example/xrpc/com.atproto.sync.listBlobs")) {
        return Response.json({ cids: [bskyAvatarCid, bskyVideoCid] });
      }
      if (url.startsWith("https://old.pds.example/xrpc/com.atproto.sync.getBlob")) {
        const cid = new URL(url).searchParams.get("cid");
        const payload = cid === bskyVideoCid ? bskyVideoBytes : tinyPng;
        // Deliberately return application/octet-stream to test record-MIME + magic-byte sniffing!
        return new Response(payload.slice().buffer, { headers: { "content-type": "application/octet-stream" } });
      }
      if (url === "https://old.pds.example/xrpc/app.bsky.actor.getPreferences") {
        return Response.json({ preferences: [] });
      }
      return new Response("Not Found", { status: 404 });
    });

    const bskyBlocked = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ oldPdsUrl: "https://old.pds.example", identifier: "tester.bsky.social", password: "pw" }),
    });
    expect(bskyBlocked.status).toBe(400);
    expect(((await bskyBlocked.json()) as { error: string }).error).toBe("media_storage_confirmation_required");

    const bskyAllowedSkip = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        oldPdsUrl: "https://old.pds.example",
        identifier: "tester.bsky.social",
        password: "pw",
        allowSkipMedia: true,
      }),
    });
    expect(bskyAllowedSkip.status).toBe(200);
    const bskySkipData = (await bskyAllowedSkip.json()) as { importedPosts: number; skippedMedia: number; importedBlobs: number };
    expect(bskySkipData.importedBlobs).toBe(0);
    expect(bskySkipData.skippedMedia).toBe(2);
    expect(bskySkipData.importedPosts).toBe(2);

    // 2. Now re-enable media storage and verify:
    //    - Mastodon ZIP with /system/media_attachments/..., audio attachment (not pushed to photos!), and actor.json + avatar.png
    await h.setMediaEnabled(true);
    const richMastoZip = buildZipArchive([
      { path: "actor.json", data: JSON.stringify({ type: "Person", icon: { type: "Image", url: "avatar.png", mediaType: "image/png" } }) },
      { path: "avatar.png", data: tinyPng },
      {
        path: "outbox.json",
        data: JSON.stringify({
          orderedItems: [
            {
              type: "Create",
              to: ["https://www.w3.org/ns/activitystreams#Public"],
              object: {
                id: "https://mastodon.example/users/alex/statuses/801",
                url: "https://mastodon.example/@alex/801",
                published: "2026-11-27T09:00:00Z",
                content: "<p>Photo and audio clip.</p>",
                attachment: [
                  { url: "/system/media_attachments/files/001/pic.png?size=orig", mediaType: "image/png", name: "Pic" },
                  { url: "media_attachments/files/001/clip.mp3", mediaType: "audio/mpeg", name: "Voice note" },
                ],
              },
            },
          ],
        }),
      },
      { path: "media_attachments/files/001/pic.png", data: tinyPng },
      { path: "media_attachments/files/001/clip.mp3", data: tinyMp3 },
    ]);

    const richZipRes = await h.request("/api/v1/migrate/mastodon/archive-zip", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/zip" },
      body: richMastoZip.slice().buffer,
    });
    expect(richZipRes.status).toBe(200);
    const richZipData = (await richZipRes.json()) as { importedPosts: number; importedMedia: number; importedAvatar?: boolean };
    expect(richZipData.importedPosts).toBe(1);
    expect(richZipData.importedMedia).toBe(2);
    expect(richZipData.importedAvatar).toBe(true);

    const siteAfterAvatar = (await (await h.request("/api/v1/site", { headers: { authorization: `Bearer ${token}` } })).json()) as {
      avatar: string | null;
    };
    expect(siteAfterAvatar.avatar).toMatch(/^\/media\/.*avatar\.png$/);

    const postsAfterRichZip = (await (await h.request("/api/v1/posts?kind=post", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as {
      items: Array<{ markdown: string; photos: Array<{ url: string; width?: number; height?: number }> }>;
    };
    const audioPhotoPost = postsAfterRichZip.items.find((p) => p.markdown.includes("Photo and audio clip."));
    expect(audioPhotoPost?.photos).toHaveLength(1); // Only the PNG, NOT the MP3!
    expect(audioPhotoPost?.photos[0]?.width).toBe(8);
    expect(audioPhotoPost?.photos[0]?.height).toBe(6);
    expect(audioPhotoPost?.markdown).toContain(`](${audioPhotoPost?.photos[0]?.url})`);
    expect(audioPhotoPost?.markdown).toContain("[Voice note](/media/");

    // 3. Re-run Bluesky import on a fresh site state (delete previous pds_records) with media ENABLED
    //    and verify application/octet-stream getBlob response sniffs PNG/MP4, extracts 8x6 dims, and preserves recordWithMedia video alt!
    await h.executeDb("DELETE FROM pds_records");
    await h.executeDb("DELETE FROM posts WHERE markdown LIKE '%Bluesky post%' OR markdown LIKE '%Quote with video%'");
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ avatar: null }),
    });

    const bskyWithMedia = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ oldPdsUrl: "https://old.pds.example", identifier: "tester.bsky.social", password: "pw" }),
    });
    expect(bskyWithMedia.status).toBe(200);
    const bskyMediaData = (await bskyWithMedia.json()) as {
      importedBlobs: number;
      importedPosts: number;
      importedAvatar?: boolean;
    };
    expect(bskyMediaData.importedBlobs).toBe(2);
    expect(bskyMediaData.importedPosts).toBe(2);
    expect(bskyMediaData.importedAvatar).toBe(true);

    const bskyPosts = (await (await h.request("/api/v1/posts?kind=post", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as {
      items: Array<{
        markdown: string;
        photos: Array<{ url: string; width?: number; height?: number }>;
        videos: Array<{ url: string; contentType?: string; alt?: string }>;
      }>;
    };
    const pngPost = bskyPosts.items.find((p) => p.markdown.includes("Bluesky post with PNG."));
    expect(pngPost?.photos[0]?.url).toMatch(/\.png$/);
    expect(pngPost?.photos[0]?.width).toBe(8);
    expect(pngPost?.photos[0]?.height).toBe(6);
    expect(pngPost?.markdown).toContain(`](${pngPost?.photos[0]?.url})`);

    const vidPost = bskyPosts.items.find((p) => p.markdown.includes("Quote with video."));
    expect(vidPost?.videos[0]?.url).toMatch(/\.mp4$/);
    expect(vidPost?.videos[0]?.contentType).toBe("video/mp4");
    expect(vidPost?.videos[0]?.alt).toBe("Nested video alt");
  });

  it("migrates an existing Bluesky account whose custom domain handle already matches the Sumi site", async () => {
    // Enable Atmosphere first so Sumi is already serving did:web:example.test on /.well-known/atproto-did
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { atprotoPds: true } }),
    });
    const beforeWellKnown = await (await h.request("/.well-known/atproto-did")).text();
    expect(beforeWellKnown.trim()).toBe("did:web:example.test");

    const carBytes = await buildSampleOldPdsCar("did:plc:existingdomain", [
      {
        collection: "app.bsky.feed.post",
        rkey: "3samehost1",
        record: { text: "Migrating from my existing custom domain handle.", createdAt: "2026-12-01T12:00:00.000Z" },
      },
    ]);

    // Case 1: DNS-verified Bluesky handle (bsky.social resolveHandle returns did:plc, plc.directory returns real PDS)
    let hitSelfWellKnown = false;
    let hitSelfLogin = false;
    let signedInUrl = "";

    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://example.test/.well-known/atproto-did") {
        hitSelfWellKnown = true;
        return new Response("did:web:example.test", { status: 200 });
      }
      if (url.startsWith("https://example.test/xrpc/com.atproto.server.createSession")) {
        hitSelfLogin = true;
        return Response.json({ error: "AuthenticationRequired" }, { status: 401 });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.identity.resolveHandle?handle=example.test") {
        return Response.json({ did: "did:plc:existingdomain" });
      }
      if (url === "https://plc.directory/did%3Aplc%3Aexistingdomain") {
        return Response.json({
          id: "did:plc:existingdomain",
          service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.net" }],
        });
      }
      if (url === "https://pds.example.net/xrpc/com.atproto.server.createSession") {
        signedInUrl = url;
        return Response.json({ did: "did:plc:existingdomain", handle: "example.test", accessJwt: "bsky-jwt" });
      }
      if (url.startsWith("https://pds.example.net/xrpc/com.atproto.sync.getRepo")) {
        return new Response(carBytes.slice().buffer, { headers: { "content-type": "application/vnd.ipld.car" } });
      }
      if (url.startsWith("https://pds.example.net/xrpc/com.atproto.sync.listBlobs")) {
        return Response.json({ cids: [] });
      }
      return new Response("Not found", { status: 404 });
    });

    const migrateRes = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ identifier: "example.test", password: "bsky-password" }),
    });
    expect(migrateRes.status).toBe(200);
    const migrateData = (await migrateRes.json()) as { did: string; handle: string; oldPdsUrl: string; importedPosts: number };
    expect(hitSelfWellKnown).toBe(false);
    expect(hitSelfLogin).toBe(false);
    expect(signedInUrl).toBe("https://pds.example.net/xrpc/com.atproto.server.createSession");
    expect(migrateData.did).toBe("did:plc:existingdomain");
    expect(migrateData.handle).toBe("example.test");
    expect(migrateData.oldPdsUrl).toBe("https://pds.example.net");
    expect(migrateData.importedPosts).toBe(1);

    // /.well-known/atproto-did now serves the adopted did:plc
    const afterWellKnown = await (await h.request("/.well-known/atproto-did")).text();
    expect(afterWellKnown.trim()).toBe("did:plc:existingdomain");

    // Case 2: HTTP-only handle shadowed by Sumi's own did:web -> ignores self DID and falls back to https://bsky.social
    let fallbackLoginUrl = "";
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://bsky.social/xrpc/com.atproto.identity.resolveHandle?handle=example.test") {
        return Response.json({ did: "did:web:example.test" });
      }
      if (url === "https://bsky.social/xrpc/com.atproto.server.createSession") {
        fallbackLoginUrl = url;
        return Response.json({
          did: "did:plc:existingdomain",
          handle: "example.test",
          accessJwt: "bsky-fallback-jwt",
          didDoc: {
            service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.net" }],
          },
        });
      }
      if (url.startsWith("https://pds.example.net/xrpc/com.atproto.sync.getRepo")) {
        return new Response(carBytes.slice().buffer, { headers: { "content-type": "application/vnd.ipld.car" } });
      }
      if (url.startsWith("https://pds.example.net/xrpc/com.atproto.sync.listBlobs")) {
        return Response.json({ cids: [] });
      }
      return new Response("Not found", { status: 404 });
    });

    const fallbackRes = await h.request("/api/v1/migrate/bluesky/import", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ identifier: "example.test", password: "bsky-password" }),
    });
    expect(fallbackRes.status).toBe(200);
    expect(fallbackLoginUrl).toBe("https://bsky.social/xrpc/com.atproto.server.createSession");
  });

  it("re-announces an active migrated PDS account to the relay on /api/v1/admin/migrate once", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { atprotoPds: true },
        pdsConfig: { relayUrl: "https://relay.example.test", publishBskyPost: true, publishStandardDocument: true },
      }),
    });

    // Ensure PDS account row exists and mark active without pds:announced_v2 (simulating a pre-fix migrated site)
    const desc = await h.request("/xrpc/com.atproto.server.describeServer");
    expect(desc.status).toBe(200);
    await h.executeDb(
      "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:active', 'true', NULL)"
    );
    await h.executeDb("DELETE FROM kv_store WHERE key = 'pds:announced_v2'");

    let crawlCalls = 0;
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://relay.example.test/xrpc/com.atproto.sync.requestCrawl") {
        crawlCalls += 1;
        return new Response("{}", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });

    // First /api/v1/admin/migrate triggers re-announce (#identity, #account, #sync), requestCrawl and schedules follow-ups
    const m1 = await h.request("/api/v1/admin/migrate", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(m1.status).toBe(200);
    expect(crawlCalls).toBe(1);

    const events = await h.queryDb<{ seq: number }>("SELECT seq FROM pds_firehose_events ORDER BY seq ASC");
    expect(events.length).toBeGreaterThanOrEqual(3);

    const followUps = await h.queryDb<{ type: string }>(
      "SELECT type FROM jobs WHERE type = 'pds:announce_account' AND status = 'pending'"
    );
    expect(followUps.length).toBe(2);

    // Second /api/v1/admin/migrate is a no-op because pds:announced_v2 is already recorded
    const m2 = await h.request("/api/v1/admin/migrate", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(m2.status).toBe(200);
    expect(crawlCalls).toBe(1);
  });
});
