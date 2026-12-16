import { importP256SigningKey } from "../src/pds/keys.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeFirst } from "@atcute/cbor";
import { fromUint8Array as readCar } from "@atcute/car";
import { bytesToBase64Url, sha256Base64Url } from "../src/auth/crypto.js";
import { createTestHarness, type TestHarness } from "./setup.js";

it("preserves a stored P-256 signing identity and rejects mismatched coordinates", async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey) as JsonWebKey;
  const imported = await importP256SigningKey(jwk);
  const message = new TextEncoder().encode("stored key");
  expect(await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, pair.publicKey, await imported.sign(message), message
  )).toBe(true);
  const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const { x, y } = await crypto.subtle.exportKey("jwk", other.publicKey) as JsonWebKey;
  await expect(importP256SigningKey({ ...jwk, x, y })).rejects.toThrow();
});

async function makeDpopKeyAndSigner() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const signProof = async (htm: string, htu: string, accessToken?: string): Promise<string> => {
    const enc = new TextEncoder();
    const header = { typ: "dpop+jwt", alg: "ES256", jwk: pubJwk };
    const payload: Record<string, unknown> = {
      jti: crypto.randomUUID(),
      htm: htm.toUpperCase(),
      htu,
      iat: Math.floor(Date.now() / 1000),
    };
    if (accessToken) {
      payload.ath = await sha256Base64Url(accessToken);
    }
    const h = bytesToBase64Url(enc.encode(JSON.stringify(header)));
    const p = bytesToBase64Url(enc.encode(JSON.stringify(payload)));
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, enc.encode(`${h}.${p}`))
    );
    return `${h}.${p}.${bytesToBase64Url(sig)}`;
  };
  return { signProof };
}

describe("Embedded ATProto PDS (MST/CAR, firehose, OAuth 2.1 DPoP and Sumi publishing bridge)", () => {
  let h!: TestHarness;
  let token = "";

  beforeEach(async () => {
    h = await createTestHarness();
    token = await h.createAdminToken();
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { atprotoPds: true },
        pdsConfig: {
          handle: "example.test",
          relayUrl: "",
          publishBskyPost: true,
          publishStandardDocument: true,
        },
      }),
    });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("exposes DID document, atproto-did, handle resolution, XRPC repo CRUD and verified CAR export/import", async () => {
    const didTxt = await (await h.request("/.well-known/atproto-did")).text();
    expect(didTxt).toBe("did:web:example.test");

    const didDocRes = await h.request("/.well-known/did.json");
    expect(didDocRes.status).toBe(200);
    const didDoc = (await didDocRes.json()) as {
      id: string;
      alsoKnownAs: string[];
      service: { id: string; serviceEndpoint: string }[];
    };
    expect(didDoc.id).toBe("did:web:example.test");
    expect(didDoc.alsoKnownAs).toContain("at://example.test");
    expect(didDoc.service[0]?.serviceEndpoint).toBe("https://example.test");

    const resolveRes = await h.request("/xrpc/com.atproto.identity.resolveHandle?handle=example.test");
    expect(((await resolveRes.json()) as { did: string }).did).toBe("did:web:example.test");

    // Login via createSession using Sumi admin token
    const sessRes = await h.request("/xrpc/com.atproto.server.createSession", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: "example.test", password: token }),
    });
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as { did: string; accessJwt: string; refreshJwt: string };
    expect(sess.did).toBe("did:web:example.test");

    // Upload a blob
    const blobRes = await h.request("/xrpc/com.atproto.repo.uploadBlob", {
      method: "POST",
      headers: {
        authorization: `Bearer ${sess.accessJwt}`,
        "content-type": "text/plain",
      },
      body: "atproto-blob-bytes",
    });
    expect(blobRes.status).toBe(200);
    const { blob } = (await blobRes.json()) as { blob: { ref: { $link: string }; size: number } };
    expect(blob.size).toBe(18);

    const fetchBlob = await h.request(
      `/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(sess.did)}&cid=${encodeURIComponent(blob.ref.$link)}`
    );
    expect(fetchBlob.status).toBe(200);
    expect(await fetchBlob.text()).toBe("atproto-blob-bytes");

    // Create a record via XRPC
    const createRes = await h.request("/xrpc/com.atproto.repo.createRecord", {
      method: "POST",
      headers: {
        authorization: `Bearer ${sess.accessJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repo: sess.did,
        collection: "app.bsky.feed.post",
        record: {
          text: "Hello from Sumi embedded PDS!",
          createdAt: "2026-11-28T10:00:00.000Z",
        },
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { uri: string; cid: string; commit: { cid: string; rev: string } };
    expect(created.uri).toMatch(/^at:\/\/did:web:example\.test\/app\.bsky\.feed\.post\//);

    // Export CAR v1 and verify every block hash with @atcute/car
    const carRes = await h.request(`/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(sess.did)}`);
    expect(carRes.status).toBe(200);
    expect(carRes.headers.get("content-type")).toBe("application/vnd.ipld.car");
    const carBytes = new Uint8Array(await carRes.arrayBuffer());
    const reader = readCar(carBytes);
    expect(reader.roots[0]?.$link).toBe(created.commit.cid);
    const blocks = Array.from(reader);
    expect(blocks.length).toBeGreaterThanOrEqual(3); // commit + MST root + record

    // Verify firehose commit frames were recorded as valid DAG-CBOR header + body
    // (seq 1: initial profile/publication sync on PDS enable; seq 2: the created post)
    const events = await h.queryDb<{ seq: number; frame: Uint8Array }>(
      "SELECT seq, frame FROM pds_firehose_events ORDER BY seq ASC"
    );
    expect(events.length).toBe(2);
    const latestEvent = events[events.length - 1]!;
    const [header, rest] = decodeFirst(latestEvent.frame);
    const [body] = decodeFirst(rest);
    expect(header).toEqual({ op: 1, t: "#commit" });
    expect((body as { repo: string; seq: number }).repo).toBe("did:web:example.test");
    expect((body as { seq: number }).seq).toBe(2);

    // Clear records and re-import CAR archive via com.atproto.repo.importRepo
    await h.executeDb("DELETE FROM pds_records");
    const importRes = await h.request("/xrpc/com.atproto.repo.importRepo", {
      method: "POST",
      headers: {
        authorization: `Bearer ${sess.accessJwt}`,
        "content-type": "application/vnd.ipld.car",
      },
      body: carBytes.slice().buffer,
    });
    expect(importRes.status).toBe(200);
    const imported = (await importRes.json()) as { importedRecords: number };
    // CAR includes profile/self, site.standard.publication/self and the created feed post
    expect(imported.importedRecords).toBe(3);

    const listAfterImport = await h.request(
      `/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(sess.did)}&collection=app.bsky.feed.post`
    );
    const listed = (await listAfterImport.json()) as { records: { value: { text: string } }[] };
    expect(listed.records[0]?.value.text).toBe("Hello from Sumi embedded PDS!");
  });

  it("keeps every record when several writes arrive at once", async () => {
    const sessRes = await h.request("/xrpc/com.atproto.server.createSession", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: "example.test", password: token }),
    });
    const sess = (await sessRes.json()) as { did: string; accessJwt: string };
    const auth = { authorization: `Bearer ${sess.accessJwt}`, "content-type": "application/json" };

    const writes = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        h.request("/xrpc/com.atproto.repo.createRecord", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            repo: sess.did,
            collection: "app.bsky.feed.like",
            record: {
              subject: { uri: `at://did:plc:other/app.bsky.feed.post/${i}`, cid: "bafyreigh2akiscaildc" },
              createdAt: "2026-12-01T10:00:00.000Z",
            },
          }),
        })
      )
    );
    expect(writes.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);

    // The signed repository itself (not just the records table) must hold all six likes
    const car = new Uint8Array(await (await h.request(`/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(sess.did)}`)).arrayBuffer());
    await h.executeDb("DELETE FROM pds_records");
    const importRes = await h.request("/xrpc/com.atproto.repo.importRepo", {
      method: "POST",
      headers: { authorization: `Bearer ${sess.accessJwt}`, "content-type": "application/vnd.ipld.car" },
      body: car.slice().buffer,
    });
    const imported = (await importRes.json()) as { importedRecords: number };
    expect(imported.importedRecords).toBe(8); // profile + publication + six likes
  });

  it("publishes both app.bsky.feed.post (title + link) and site.standard.document for titled articles, and full note + blob for untitled photo notes", async () => {
    // 1. Titled long-form article
    const articleRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "An Example Long Post",
        markdown: "First paragraph of the essay.\nAnother line.\n\nSecond paragraph with deeper detail.",
        categories: ["ATProto", "IndieWeb"],
        publishedAt: "2026-11-29T09:00:00.000Z",
      }),
    });
    expect(articleRes.status).toBe(201);
    const article = (await articleRes.json()) as { urlPath: string };
    const canonical = `https://example.test${article.urlPath}`;

    const bskyRes = await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=app.bsky.feed.post"
    );
    const bskyList = (await bskyRes.json()) as {
      records: { value: { text: string; facets?: { features: { uri?: string }[] }[] } }[];
    };
    expect(bskyList.records.length).toBe(1);
    expect(bskyList.records[0]?.value.text).toBe(`An Example Long Post\n\n${canonical}`);
    expect(bskyList.records[0]?.value.facets?.[0]?.features[0]?.uri).toBe(canonical);

    const docRes = await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=site.standard.document"
    );
    const docList = (await docRes.json()) as {
      records: { value: { title: string; path: string; textContent: string; tags: string[] } }[];
    };
    expect(docList.records.length).toBe(1);
    expect(docList.records[0]?.value.title).toBe("An Example Long Post");
    expect(docList.records[0]?.value.path).toBe(article.urlPath);
    expect(docList.records[0]?.value.textContent).toBe(
      "First paragraph of the essay.\nAnother line.\n\nSecond paragraph with deeper detail."
    );
    expect(docList.records[0]?.value.tags).toEqual(["ATProto", "IndieWeb"]);

    // 2. Untitled photo note -> full text + blob embed in app.bsky.feed.post, no site.standard.document
    const form = new FormData();
    form.append("file", new File(["tiny-photo-bytes"], "sky.jpg", { type: "image/jpeg" }));
    const up = (await (await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    })).json()) as { path: string };

    await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Evening light.\n📷 Film camera",
        photos: [{ url: up.path, alt: "Warm sky" }],
      }),
    });

    const bskyList2 = (await (await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=app.bsky.feed.post"
    )).json()) as {
      records: { value: { text: string; embed?: { $type: string; images?: { alt: string }[] } } }[];
    };
    expect(bskyList2.records.length).toBe(2);
    const noteRec = bskyList2.records.find((r) => r.value.text === "Evening light.\n📷 Film camera");
    expect(noteRec?.value.embed?.$type).toBe("app.bsky.embed.images");
    expect(noteRec?.value.embed?.images?.[0]?.alt).toBe("Warm sky");

    const docList2 = (await (await h.request(
      "/xrpc/com.atproto.repo.listRecords?repo=did:web:example.test&collection=site.standard.document"
    )).json()) as { records: unknown[] };
    expect(docList2.records.length).toBe(1);
  });

  it("completes ATProto OAuth 2.1 PAR + PKCE + DPoP token issuance and authenticated XRPC write", async () => {
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://bsky.app/client-metadata.json") {
        return Response.json({
          client_id: "https://bsky.app/client-metadata.json",
          client_name: "Bluesky",
          redirect_uris: ["https://bsky.app/oauth/callback"],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const { signProof } = await makeDpopKeyAndSigner();
    const verifier = "atproto-pkce-verifier-with-sufficient-entropy-987654321";
    const challenge = await sha256Base64Url(verifier);
    const cookie = await h.createSessionCookie();

    // 1. Metadata discovery
    const prRes = await h.request("/.well-known/oauth-protected-resource");
    expect(prRes.status).toBe(200);
    const pr = (await prRes.json()) as { authorization_servers: string[] };
    expect(pr.authorization_servers[0]).toBe("https://example.test/pds");

    // 2. Pushed Authorization Request (PAR) with DPoP
    const parDpop = await signProof("POST", "https://example.test/pds/oauth/par");
    const parRes = await h.request("/pds/oauth/par", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: parDpop,
      },
      body: JSON.stringify({
        client_id: "https://bsky.app/client-metadata.json",
        redirect_uri: "https://bsky.app/oauth/callback",
        code_challenge: challenge,
        scope: "atproto transition:generic",
        state: "st42",
      }),
    });
    expect(parRes.status).toBe(201);
    const { request_uri } = (await parRes.json()) as { request_uri: string };

    // 3. Owner approves via interactive browser session + CSRF token
    const getAuthRes = await h.request(
      `/pds/oauth/authorize?request_uri=${encodeURIComponent(request_uri)}`,
      { headers: { cookie } }
    );
    expect(getAuthRes.status).toBe(200);
    expect(getAuthRes.headers.get("referrer-policy")).toBe("same-origin");
    const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(await getAuthRes.text());
    expect(csrfMatch?.[1]).toBeTruthy();

    const authRes = await h.request("/pds/oauth/authorize", {
      method: "POST",
      headers: {
        cookie,
        origin: "https://example.test",
        "content-type": "application/json",
      },
      body: JSON.stringify({ csrf_token: csrfMatch![1], decision: "approve" }),
    });
    expect(authRes.status).toBe(302);
    const redirect = new URL(authRes.headers.get("location")!);
    expect(redirect.searchParams.get("state")).toBe("st42");
    const code = redirect.searchParams.get("code")!;

    // 4. Exchange code + PKCE verifier + DPoP proof for DPoP-bound token
    const tokenDpop = await signProof("POST", "https://example.test/pds/oauth/token");
    const tokRes = await h.request("/pds/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: tokenDpop,
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://bsky.app/oauth/callback",
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as { access_token: string; token_type: string; sub: string };
    expect(tok.token_type).toBe("DPoP");
    expect(tok.sub).toBe("did:web:example.test");

    // 5. Call XRPC createRecord using DPoP-bound access token (with ath binding)
    const xrpcUrl = "https://example.test/xrpc/com.atproto.repo.createRecord";
    const xrpcDpop = await signProof("POST", xrpcUrl, tok.access_token);
    const writeRes = await h.request("/xrpc/com.atproto.repo.createRecord", {
      method: "POST",
      headers: {
        authorization: `DPoP ${tok.access_token}`,
        dpop: xrpcDpop,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repo: tok.sub,
        collection: "app.bsky.feed.post",
        record: { text: "Posted via ATProto OAuth 2.1 + DPoP!", createdAt: "2026-11-30T10:00:00.000Z" },
      }),
    });
    expect(writeRes.status).toBe(200);
  });

  it("syncs displayName, description, avatar and standard.publication from site settings while preserving Bluesky-only profile fields", async () => {
    const did = "did:web:example.test";

    // Seed an existing migrated profile with Bluesky-only fields (banner + pinnedPost) and blank displayName
    await h.executeDb(
      `UPDATE pds_records SET value_json = ? WHERE collection = 'app.bsky.actor.profile' AND rkey = 'self'`,
      [
        JSON.stringify({
          $type: "app.bsky.actor.profile",
          displayName: "",
          createdAt: "2026-01-01T00:00:00.000Z",
          pinnedPost: { uri: `at://${did}/app.bsky.feed.post/abc`, cid: "bafyreiaaa" },
        }),
      ]
    );

    // Upload a tiny PNG avatar into MediaStore
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
      0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
      0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
      0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const form = new FormData();
    form.append("file", new Blob([pngBytes], { type: "image/png" }), "avatar.png");
    const upRes = await h.request("/media", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    expect(upRes.status).toBe(201);
    const { url: avatarUrl } = (await upRes.json()) as { url: string };

    // Update site title, description and avatar -> triggers PDS profile + publication sync
    const patchRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Example Group",
        author: "",
        description: "A sample music project.",
        avatar: avatarUrl,
      }),
    });
    expect(patchRes.status).toBe(200);

    const profileRes = await h.request(
      `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(did)}&collection=app.bsky.actor.profile&rkey=self`
    );
    expect(profileRes.status).toBe(200);
    const profileBody = (await profileRes.json()) as {
      value: {
        displayName?: string;
        description?: string;
        createdAt?: string;
        pinnedPost?: { uri: string };
        avatar?: { $type: string; ref: { $link: string }; mimeType: string; size: number };
      };
    };
    expect(profileBody.value.displayName).toBe("Example Group");
    expect(profileBody.value.description).toBe("A sample music project.");
    expect(profileBody.value.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(profileBody.value.pinnedPost?.uri).toBe(`at://${did}/app.bsky.feed.post/abc`);
    expect(profileBody.value.avatar?.$type).toBe("blob");
    expect(profileBody.value.avatar?.ref?.$link).toBeTruthy();

    const pubRes = await h.request(
      `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(did)}&collection=site.standard.publication&rkey=self`
    );
    expect(pubRes.status).toBe(200);
    const pubBody = (await pubRes.json()) as { value: { name: string; description: string; url: string } };
    expect(pubBody.value.name).toBe("Example Group");
    expect(pubBody.value.description).toBe("A sample music project.");
    expect(pubBody.value.url).toBe("https://example.test");

    // Calling /api/v1/admin/migrate when already in sync is idempotent (no extra firehose event)
    const beforeEvents = await h.queryDb<{ seq: number }>("SELECT seq FROM pds_firehose_events");
    const migRes = await h.request("/api/v1/admin/migrate", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(migRes.status).toBe(200);
    const afterEvents = await h.queryDb<{ seq: number }>("SELECT seq FROM pds_firehose_events");
    expect(afterEvents.length).toBe(beforeEvents.length);

    // If an older migrated profile is missing displayName/description, /api/v1/admin/migrate backfills it
    await h.executeDb(
      `UPDATE pds_records SET value_json = ? WHERE collection = 'app.bsky.actor.profile' AND rkey = 'self'`,
      [JSON.stringify({ $type: "app.bsky.actor.profile", displayName: "", createdAt: "2026-01-01T00:00:00.000Z" })]
    );
    const migRes2 = await h.request("/api/v1/admin/migrate", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(migRes2.status).toBe(200);
    const backfilled = (await (
      await h.request(
        `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(did)}&collection=app.bsky.actor.profile&rkey=self`
      )
    ).json()) as { value: { displayName: string; description: string } };
    expect(backfilled.value.displayName).toBe("Example Group");
    expect(backfilled.value.description).toBe("A sample music project.");
  });

  async function issueOAuthToken(scope: string) {
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://bsky.app/client-metadata.json") {
        return Response.json({
          client_id: "https://bsky.app/client-metadata.json",
          client_name: "Bluesky",
          redirect_uris: ["https://bsky.app/oauth/callback"],
        });
      }
      return new Response("Not Found", { status: 404 });
    });
    const { signProof } = await makeDpopKeyAndSigner();
    const verifier = "atproto-pkce-verifier-with-sufficient-entropy-123456789";
    const cookie = await h.createSessionCookie();
    const par = await h.request("/pds/oauth/par", {
      method: "POST",
      headers: { "content-type": "application/json", dpop: await signProof("POST", "https://example.test/pds/oauth/par") },
      body: JSON.stringify({
        client_id: "https://bsky.app/client-metadata.json",
        redirect_uri: "https://bsky.app/oauth/callback",
        code_challenge: await sha256Base64Url(verifier),
        scope,
      }),
    });
    const { request_uri } = (await par.json()) as { request_uri: string };
    const consent = await h.request(`/pds/oauth/authorize?request_uri=${encodeURIComponent(request_uri)}`, {
      headers: { cookie },
    });
    const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(await consent.text())![1];
    const approve = await h.request("/pds/oauth/authorize", {
      method: "POST",
      headers: { cookie, origin: "https://example.test", "content-type": "application/json" },
      body: JSON.stringify({ csrf_token: csrf, decision: "approve" }),
    });
    const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
    const tok = await h.request("/pds/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json", dpop: await signProof("POST", "https://example.test/pds/oauth/token") },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://bsky.app/oauth/callback",
        code_verifier: verifier,
      }),
    });
    const { access_token } = (await tok.json()) as { access_token: string };
    const call = async (method: string, path: string, init: RequestInit = {}) =>
      h.request(path, {
        ...init,
        method,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          authorization: `DPoP ${access_token}`,
          dpop: await signProof(method, `https://example.test${path.split("?")[0]}`, access_token),
        },
      });
    return { call };
  }

  it("requires DPoP and pushed authorization requests for ATProto OAuth", async () => {
    const parNoDpop = await h.request("/pds/oauth/par", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: "https://bsky.app/client-metadata.json",
        redirect_uri: "https://bsky.app/oauth/callback",
        code_challenge: "x".repeat(43),
      }),
    });
    expect(parNoDpop.status).toBe(400);

    const cookie = await h.createSessionCookie();
    const direct = await h.request(
      "/pds/oauth/authorize?client_id=https%3A%2F%2Fbsky.app%2Fclient-metadata.json&redirect_uri=https%3A%2F%2Fbsky.app%2Foauth%2Fcallback&code_challenge=abc",
      { headers: { cookie } }
    );
    expect(direct.status).toBe(400);

    const tokenNoDpop = await h.request("/pds/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: "anything" }),
    });
    expect(tokenNoDpop.status).toBe(400);
  });

  it("limits ATProto OAuth apps to what their scope grants", async () => {
    const record = JSON.stringify({
      repo: "did:web:example.test",
      collection: "app.bsky.feed.post",
      record: { text: "scoped", createdAt: "2026-12-01T00:00:00.000Z" },
    });

    const identityOnly = await issueOAuthToken("atproto");
    expect((await identityOnly.call("GET", "/xrpc/com.atproto.server.getSession")).status).toBe(200);
    const denied = await identityOnly.call("POST", "/xrpc/com.atproto.repo.createRecord", {
      headers: { "content-type": "application/json" },
      body: record,
    });
    expect(denied.status).toBe(403);

    const generic = await issueOAuthToken("atproto transition:generic");
    const allowed = await generic.call("POST", "/xrpc/com.atproto.repo.createRecord", {
      headers: { "content-type": "application/json" },
      body: record,
    });
    expect(allowed.status).toBe(200);
    const chat = await generic.call("GET", "/xrpc/chat.bsky.convo.listConvos", {
      headers: { "atproto-proxy": "did:web:api.bsky.chat#bsky_chat" },
    });
    expect(chat.status).toBe(403);
    const identityAuth = await generic.call(
      "GET",
      "/xrpc/com.atproto.server.getServiceAuth?aud=did:web:evil.example&lxm=com.atproto.identity.submitPlcOperation"
    );
    expect(identityAuth.status).toBe(403);
    const unbound = await generic.call("GET", "/xrpc/com.atproto.server.getServiceAuth?aud=did:web:evil.example");
    expect(unbound.status).toBe(403);
    const upload = await generic.call(
      "GET",
      "/xrpc/com.atproto.server.getServiceAuth?aud=did:web:video.bsky.app&lxm=com.atproto.repo.uploadBlob"
    );
    expect(upload.status).toBe(200);
  });

  it("refuses identity (PLC) operations from ATProto OAuth apps and narrow Sumi tokens", async () => {
    const generic = await issueOAuthToken("atproto transition:generic");
    const oauth = await generic.call("POST", "/xrpc/com.atproto.identity.signPlcOperation", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rotationKeys: ["did:key:zAttacker"] }),
    });
    expect(oauth.status).toBe(403);

    const narrow = await h.request("/api/v1/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Writer", scopes: ["create", "update", "delete", "media"] }),
    });
    const { token: narrowToken } = (await narrow.json()) as { token: string };
    const narrowRes = await h.request("/xrpc/com.atproto.identity.signPlcOperation", {
      method: "POST",
      headers: { authorization: `Bearer ${narrowToken}`, "content-type": "application/json" },
      body: JSON.stringify({ rotationKeys: ["did:key:zAttacker"] }),
    });
    expect(narrowRes.status).toBe(401);
  });

  it("refuses to import a repository that belongs to another account", async () => {
    const car = new Uint8Array(await (await h.request("/xrpc/com.atproto.sync.getRepo?did=did:web:example.test")).arrayBuffer());
    await h.executeDb("UPDATE pds_account SET did = 'did:web:someone-else.test' WHERE id = 1");
    const res = await h.request("/xrpc/com.atproto.repo.importRepo", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/vnd.ipld.car" },
      body: car.slice().buffer,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("different account");
  });

  it("delivers transfer codes only to the owner and signs once for an external PDS session", async () => {
    const admin = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const path = "/api/v1/migrate/bluesky/plc/code";
    const request = "/xrpc/com.atproto.identity.requestPlcOperationSignature";
    const sign = "/xrpc/com.atproto.identity.signPlcOperation";
    expect((await h.request(request, { method: "POST", headers: admin })).status).toBe(400);
    await h.request("/api/v1/site", {
      method: "PATCH", headers: admin, body: JSON.stringify({ pdsConfig: { did: "did:plc:movingout" } }),
    });
    await h.setSecret("PDS_PASSWORD", "fixture-password");
    const login = await h.request("/xrpc/com.atproto.server.createSession", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: "example.test", password: "fixture-password" }),
    });
    const { accessJwt } = await login.json() as { accessJwt: string };
    const headers = { ...admin, authorization: `Bearer ${accessJwt}` };
    const issue = async () => {
      const res = await h.request(request, { method: "POST", headers });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("");
    };
    const read = async () => {
      const res = await h.request(path, { headers: admin });
      expect(res.headers.get("cache-control")).toContain("no-store");
      return (await res.json() as { code: string | null }).code;
    };
    const submit = (code: string | null) => h.request(sign, {
      method: "POST", headers, body: JSON.stringify({
        token: code, services: { atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: "https://new.test" } },
      }),
    });
    await issue();
    expect((await h.request(path, { headers })).status).toBe(401);
    expect((await h.request(path)).status).toBe(401);
    const old = await read();
    expect(old).toMatch(/^[A-Z2-9]{10}$/);
    await issue();
    const current = await read();
    expect(current).not.toBe(old);
    expect((await submit(old)).status).toBe(400);
    expect((await submit(null)).status).toBe(400);
    const cookie = await h.createSessionCookie();
    expect(await (await h.request(path, { headers: { cookie } })).json()).toMatchObject({ code: current });
    await h.setMockFetch(async input => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/data")) return Response.json({ rotationKeys: [], alsoKnownAs: [], verificationMethods: {} });
      return Response.json([{ cid: "previous" }]);
    });
    const page = await (await h.request("/admin/social", { headers: { cookie } })).text();
    expect(page).toContain('id="soc-transfer" hidden');
    expect(page).not.toContain(current!);
    const attempts = await Promise.all([submit(current), submit(current)]);
    expect(attempts.map(r => r.status).sort()).toEqual([200, 400]);
    const signed = attempts.find(r => r.ok)!;
    expect(await signed.json()).toMatchObject({ operation: {
      prev: "previous", sig: expect.any(String), services: { atproto_pds: { endpoint: "https://new.test" } },
    } });
    expect(await read()).toBeNull();
    expect((await submit(current)).status).toBe(400);
    await issue();
    const expired = await read();
    await h.executeDb("UPDATE kv_store SET expires_at = 1 WHERE key LIKE 'pds:plc-code:%'");
    expect(await read()).toBeNull();
    expect((await submit(expired)).status).toBe(400);
  });

  it("tells a move to another PDS apart from a plain deactivation", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ pdsConfig: { did: "did:plc:movingout" } }),
    });
    let pdsEndpoint = "https://example.test";
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://plc.directory/did%3Aplc%3Amovingout") {
        return Response.json({
          id: "did:plc:movingout",
          service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: pdsEndpoint }],
        });
      }
      return new Response("Not Found", { status: 404 });
    });
    const sess = await h.request("/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = sess.headers.get("set-cookie")!.split(";")[0]!;
    const badge = async () => {
      const html = await (await h.request("/admin/social", { headers: { cookie } })).text();
      return /<span class="badge badge-warn" style="margin-left:8px">([^<]+)<\/span>/.exec(html)?.[1] ?? null;
    };
    const call = (method: string) =>
      h.request(`/xrpc/com.atproto.server.${method}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });

    // Deactivated from an app while the DID still points here
    expect((await call("deactivateAccount")).status).toBe(200);
    expect(await badge()).toBe("Deactivated");

    expect((await call("activateAccount")).status).toBe(200);
    expect(await badge()).toBeNull();

    // The new PDS deactivates this one once the DID points to it
    pdsEndpoint = "https://pds.elsewhere.example";
    expect((await call("deactivateAccount")).status).toBe(200);
    expect(await badge()).toBe("Moved");
    await h.setMockFetch(null);
  });
});
