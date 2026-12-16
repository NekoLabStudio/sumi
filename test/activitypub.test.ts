import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signRequest } from "@fedify/fedify";
import { createTestHarness, type TestHarness } from "./setup.js";

async function generateRsaActorKey(): Promise<{ privateKey: CryptoKey; publicKeyPem: string }> {
  const kp = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", kp.publicKey)) as ArrayBuffer);
  let bin = "";
  for (let i = 0; i < spki.length; i++) bin += String.fromCharCode(spki[i]!);
  const b64 = btoa(bin).replace(/(.{64})/g, "$1\n").trim();
  return {
    privateKey: kp.privateKey,
    publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----`,
  };
}

async function signInboxPost(
  path: string,
  keyId: string,
  privateKey: CryptoKey,
  activity: Record<string, unknown>
): Promise<RequestInit> {
  const body = JSON.stringify(activity);
  const unsigned = new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/activity+json" },
    body,
  });
  const signed = await signRequest(unsigned, privateKey, new URL(keyId));
  const headers: Record<string, string> = {};
  signed.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return {
    method: "POST",
    headers,
    body,
  };
}

describe("ActivityPub federation via Fedify (SQLite KV + Alarms)", () => {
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

  it("serves WebFinger, NodeInfo, Actor profile with persisted RSA/Ed25519 keys and Note objects", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { activitypub: true },
        activitypubConfig: { handle: "writer", summary: "Indie writer." },
      }),
    });

    const wfRes = await h.request(
      "/.well-known/webfinger?resource=acct:writer@example.test"
    );
    expect(wfRes.status).toBe(200);
    const wf = (await wfRes.json()) as {
      subject: string;
      links: { rel: string; type?: string; href?: string }[];
    };
    expect(wf.subject).toBe("acct:writer@example.test");
    const selfLink = wf.links.find((l) => l.rel === "self");
    expect(selfLink?.href).toBe("https://example.test/users/writer");

    const nodeInfoRes = await h.request("/.well-known/nodeinfo");
    expect(nodeInfoRes.status).toBe(200);
    const ni21Res = await h.request("/nodeinfo/2.1");
    expect(ni21Res.status).toBe(200);
    const ni21 = (await ni21Res.json()) as { software: { name: string } };
    expect(ni21.software.name).toBe("sumi");

    const actorRes = await h.request("/users/writer", {
      headers: { accept: "application/activity+json" },
    });
    expect(actorRes.status).toBe(200);
    const actor = (await actorRes.json()) as {
      id: string;
      type: string;
      preferredUsername: string;
      inbox: string;
      outbox: string;
      followers: string;
      publicKey?: { publicKeyPem?: string };
      attachment?:
        | { type?: string; name?: string; value?: string }
        | Array<{ type?: string; name?: string; value?: string }>;
    };
    expect(actor.id).toBe("https://example.test/users/writer");
    expect(actor.type).toBe("Person");
    expect(actor.preferredUsername).toBe("writer");
    expect(actor.inbox).toBe("https://example.test/users/writer/inbox");
    expect(actor.publicKey?.publicKeyPem).toContain("BEGIN PUBLIC KEY");

    const attachments = Array.isArray(actor.attachment)
      ? actor.attachment
      : actor.attachment
        ? [actor.attachment]
        : [];
    const websiteField = attachments.find((a) => a.type === "PropertyValue" && a.name === "Website");
    expect(websiteField?.value).toContain('href="https://example.test/"');
    expect(websiteField?.value).toContain("example.test");
    expect(websiteField?.value).toContain("me");

    // Homepage emits matching rel="me" back to the Actor URI for Mastodon verification.
    const homeHtml = await (await h.request("/", { headers: { accept: "text/html" } })).text();
    expect(homeHtml).toContain('<link rel="me" href="https://example.test/users/writer">');

    // Verify keys were persisted in SQLite activitypub_keys (RSA + Ed25519)
    const keys = await h.queryDb<{ key_type: string }>("SELECT key_type FROM activitypub_keys");
    expect(keys.map((k) => k.key_type).sort()).toEqual(["Ed25519", "RSASSA-PKCS1-v1_5"]);
  });

  it("supports split-domain handles via both dual-domain hosting and WebFinger redirect", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://writer.example.org",
        features: { activitypub: true },
        activitypubConfig: { handle: "writer", domain: "identity.example.org" },
      }),
    });

    // Mode A: Dual-domain hosting (identity.example.org served directly by the same Sumi worker/server)
    const dualWf = await h.request(
      "https://identity.example.org/.well-known/webfinger?resource=acct:writer@identity.example.org"
    );
    expect(dualWf.status).toBe(200);
    const dualWfJson = (await dualWf.json()) as { subject: string; links: { rel: string; href?: string }[] };
    expect(dualWfJson.subject).toBe("acct:writer@identity.example.org");
    expect(dualWfJson.links.find((l) => l.rel === "self")?.href).toBe("https://writer.example.org/users/writer");

    // Normal browser visit to identity.example.org redirects to writer.example.org
    const visitSecondary = await h.request("https://identity.example.org/about?ref=fediverse");
    expect(visitSecondary.status).toBe(302);
    expect(visitSecondary.headers.get("location")).toBe("https://writer.example.org/about?ref=fediverse");

    // Mode B: WebFinger redirect from identity.example.org to writer.example.org
    const redirectWf = await h.request(
      "https://writer.example.org/.well-known/webfinger?resource=acct:writer@identity.example.org"
    );
    expect(redirectWf.status).toBe(200);
    const redirectWfJson = (await redirectWf.json()) as { subject: string; links: { rel: string; href?: string }[] };
    expect(redirectWfJson.subject).toBe("acct:writer@identity.example.org");
    expect(redirectWfJson.links.find((l) => l.rel === "self")?.href).toBe("https://writer.example.org/users/writer");
  });

  it("federates titled articles as title + canonical link and untitled notes with full content and media", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { activitypub: true },
        activitypubConfig: { handle: "writer" },
      }),
    });

    // Seed a follower so publishing enqueues an outbound ActivityPub delivery task
    await h.executeDb(
      `INSERT INTO activitypub_followers (actor_uri, inbox_uri, shared_inbox_uri, handle, name, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        "https://remote.example/users/alice",
        "https://remote.example/users/alice/inbox",
        "https://remote.example/inbox",
        "alice",
        "Alice",
        new Date().toISOString(),
      ]
    );

    const articleRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Deep Architecture",
        markdown: "Paragraph one.\n\nParagraph two that should stay on the website.",
        publishedAt: "2026-11-27T10:00:00.000Z",
      }),
    });
    const article = (await articleRes.json()) as { id: string; urlPath: string };

    const articleNoteRes = await h.request(`/users/writer/notes/${article.id}`, {
      headers: { accept: "application/activity+json" },
    });
    expect(articleNoteRes.status).toBe(200);
    const articleNote = (await articleNoteRes.json()) as { content: string; url: string };
    expect(articleNote.content).toContain("Deep Architecture");
    expect(articleNote.content).toContain(`https://example.test${article.urlPath}`);
    expect(articleNote.content).not.toContain("Paragraph two");

    // Verify outbound delivery job was enqueued in SQLite
    const queuedJobs = await h.queryDb<{ type: string }>(
      "SELECT type FROM jobs WHERE type = 'activitypub:task'"
    );
    expect(queuedJobs.length).toBeGreaterThanOrEqual(1);

    // Untitled note with photo federates full content and image attachment
    const noteRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Golden hour over the harbour.\n📷 Film camera",
        photos: [{ url: "/media/2026/11/harbour.jpg", alt: "Harbour at sunset" }],
      }),
    });
    const notePost = (await noteRes.json()) as { id: string };

    const noteObjRes = await h.request(`/users/writer/notes/${notePost.id}`, {
      headers: { accept: "application/activity+json" },
    });
    expect(noteObjRes.status).toBe(200);
    const noteObj = (await noteObjRes.json()) as {
      content: string;
      attachment?: { type: string; url: string; name?: string } | Array<{ type: string; url: string; name?: string }>;
    };
    expect(noteObj.content).toContain("Golden hour over the harbour.<br>📷 Film camera");

    // Links and images inside the text point at the site, not at the reader's own server
    const inlineRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ markdown: "My [CV](/cv/) and ![map](/media/2026/11/map.png)" }),
    });
    const inlinePost = (await inlineRes.json()) as { id: string };
    const inlineObj = (await (
      await h.request(`/users/writer/notes/${inlinePost.id}`, { headers: { accept: "application/activity+json" } })
    ).json()) as { content: string };
    expect(inlineObj.content).toContain('href="https://example.test/cv/"');
    expect(inlineObj.content).toContain('src="https://example.test/media/2026/11/map.png"');
    const att = Array.isArray(noteObj.attachment) ? noteObj.attachment[0] : noteObj.attachment;
    expect(att?.type).toBe("Image");
    expect(att?.url).toBe("https://example.test/media/2026/11/harbour.jpg");

    // Absolute photo, video and avatar URLs must never be double-prefixed with siteUrl
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        avatar: "https://example.test/media/2026/12/avatar.jpg",
      }),
    });
    const absNoteRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Absolute media URLs.",
        photos: [{ url: "https://example.test/media/2026/12/abs-photo.jpg", alt: "Curtain shadow" }],
        videos: [{ url: "https://example.test/media/2026/12/abs-clip.mp4", alt: "Clip" }],
      }),
    });
    const absNotePost = (await absNoteRes.json()) as { id: string };
    const absNoteObj = (await (
      await h.request(`/users/writer/notes/${absNotePost.id}`, {
        headers: { accept: "application/activity+json" },
      })
    ).json()) as {
      attachment?: Array<{ type: string; url: string }>;
    };
    const absAttachments = Array.isArray(absNoteObj.attachment)
      ? absNoteObj.attachment
      : absNoteObj.attachment
        ? [absNoteObj.attachment]
        : [];
    expect(absAttachments.map((a) => a.url)).toEqual([
      "https://example.test/media/2026/12/abs-photo.jpg",
      "https://example.test/media/2026/12/abs-clip.mp4",
    ]);

    const actorWithAbsAvatar = (await (
      await h.request("/users/writer", {
        headers: { accept: "application/activity+json" },
      })
    ).json()) as { icon?: { url?: string } };
    expect(actorWithAbsAvatar.icon?.url).toBe("https://example.test/media/2026/12/avatar.jpg");

    // Followers admin API
    const followersRes = await h.request("/api/v1/activitypub/followers", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(followersRes.status).toBe(200);
    const followersJson = (await followersRes.json()) as { total: number; items: { handle: string }[] };
    expect(followersJson.total).toBe(1);
    expect(followersJson.items[0]?.handle).toBe("alice");
  });

  it("federates edits to published posts as Update rather than a repeated Create", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { activitypub: true }, activitypubConfig: { handle: "writer" } }),
    });
    await h.executeDb(
      `INSERT INTO activitypub_followers (actor_uri, inbox_uri, shared_inbox_uri, handle, name, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        "https://remote.example/users/alice",
        "https://remote.example/users/alice/inbox",
        "https://remote.example/inbox",
        "alice",
        "Alice",
        new Date().toISOString(),
      ]
    );

    const created = (await (
      await h.request("/api/v1/posts", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ markdown: "First thought." }),
      })
    ).json()) as { id: string };

    const deliveries = async () => {
      const rows = await h.queryDb<{ payload_json: string }>(
        "SELECT payload_json FROM jobs WHERE type = 'activitypub:task'"
      );
      const types = rows.map((r) => r.payload_json);
      return {
        creates: types.filter((p) => p.includes('\\"type\\":\\"Create\\"') || p.includes('"type":"Create"')).length,
        updates: types.filter((p) => p.includes('\\"type\\":\\"Update\\"') || p.includes('"type":"Update"')).length,
      };
    };
    const afterCreate = await deliveries();
    expect(afterCreate.creates).toBeGreaterThanOrEqual(1);
    expect(afterCreate.updates).toBe(0);

    const editRes = await h.request(`/api/v1/posts/${created.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ markdown: "First thought, revised." }),
    });
    expect(editRes.status).toBe(200);

    const afterEdit = await deliveries();
    expect(afterEdit.creates).toBe(afterCreate.creates);
    expect(afterEdit.updates).toBeGreaterThanOrEqual(1);
  });

  it("moves the account to another server, hands Mastodon back to cross-posting and can undo the move", async () => {
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ features: { activitypub: true, syndication: true }, activitypubConfig: { handle: "writer" } }),
    });
    await h.executeDb(
      `INSERT INTO activitypub_followers (actor_uri, inbox_uri, shared_inbox_uri, handle, name, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ["https://remote.example/users/alice", "https://remote.example/users/alice/inbox", "https://remote.example/inbox", "alice", "Alice", new Date().toISOString()]
    );
    await h.executeDb(
      `INSERT INTO following (id, kind, role, target_id, handle, status, source, created_at, updated_at)
       VALUES ('f1', 'activitypub', 'standalone', 'https://friends.example/users/bob', 'bob@friends.example', 'accepted', 'api', ?, ?)`,
      [new Date().toISOString(), new Date().toISOString()]
    );

    let aliases: string[] = [];
    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://new.social.test/.well-known/webfinger")) {
        return Response.json({ links: [{ rel: "self", type: "application/activity+json", href: "https://new.social.test/users/writer" }] });
      }
      if (url === "https://new.social.test/users/writer") {
        return new Response(
          JSON.stringify({
            "@context": "https://www.w3.org/ns/activitystreams",
            id: "https://new.social.test/users/writer",
            type: "Person",
            preferredUsername: "writer",
            inbox: "https://new.social.test/users/writer/inbox",
            alsoKnownAs: aliases,
          }),
          { headers: { "content-type": "application/activity+json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });
    const move = (target: string) =>
      h.request("/api/v1/activitypub/move", { method: "POST", headers: auth, body: JSON.stringify({ target }) });
    const actor = async () =>
      (await (await h.request("/users/writer", { headers: { accept: "application/activity+json" } })).json()) as { movedTo?: string };
    const queued = async (type: string) =>
      (await h.queryDb<{ payload_json: string }>("SELECT payload_json FROM jobs WHERE type = 'activitypub:task'"))
        .filter((r) => r.payload_json.includes(`\\"type\\":\\"${type}\\"`) || r.payload_json.includes(`"type":"${type}"`)).length;

    // The new account has to list this one as an alias first
    const refused = await move("@writer@new.social.test");
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { message: string }).message).toContain("@writer@example.test");
    expect((await actor()).movedTo).toBeUndefined();

    aliases = ["https://example.test/users/writer"];
    const moved = await move("@writer@new.social.test");
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as { movedTo: { handle: string } }).movedTo.handle).toBe("writer@new.social.test");
    expect((await actor()).movedTo).toBe("https://new.social.test/users/writer");
    expect(await queued("Move")).toBe(1);

    // Mastodon cross-posting is no longer redundant, and link previews credit the new account
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ syndicationConfig: { targets: ["mastodon"] } }),
    });
    const site = (await (await h.request("/api/v1/site", { headers: auth })).json()) as { syndicationConfig: { targets: string[] } };
    expect(site.syndicationConfig.targets).toEqual(["mastodon"]);
    const post = (await (await h.request("/api/v1/posts", { method: "POST", headers: auth, body: JSON.stringify({ markdown: "Hello from here." }) })).json()) as { urlPath: string };
    expect(await (await h.request(post.urlPath)).text()).toContain('<meta name="fediverse:creator" content="@writer@new.social.test">');

    // The following list in Mastodon's import format
    const csv = await h.request("/api/v1/activitypub/following.csv", { headers: auth });
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(await csv.text()).toBe("Account address,Show boosts,Notify on new posts,Languages\nbob@friends.example,true,false,\n");

    const undone = await h.request("/api/v1/activitypub/move", { method: "DELETE", headers: auth });
    expect(undone.status).toBe(200);
    expect((await actor()).movedTo).toBeUndefined();
    expect(await queued("Update")).toBeGreaterThanOrEqual(1);
  });

  it("handles signed hosted responses only for the exact actor, inbox and pending request", async () => {
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    await h.request("/api/v1/site", {
      method: "PATCH", headers,
      body: JSON.stringify({ url: "https://example.test", features: { activitypub: true }, activitypubConfig: { handle: "owner" } })
    });
    const actor = "https://author.test/users/alice";
    const host = "https://hosting.test";
    const owner = "https://example.test/users/owner";
    const id = owner + "#follow-current";
    const inbox = host + "/alice/inbox";
    const key = await generateRsaActorKey();
    const keyId = actor + "#key";
    const context = "https://www.w3.org/ns/activitystreams";
    const post = await (await h.request("/api/v1/posts", {
      method: "POST", headers, body: JSON.stringify({ markdown: "An article" })
    })).json() as { id: string };
    const note = { "@context": context, id: host + "/notes/1", type: "Note", attributedTo: actor,
      content: "A verified reply", inReplyTo: owner + "/notes/" + post.id };
    const destination = { "@context": context, id: "https://new.test/users/alice", type: "Person",
      preferredUsername: "alice", inbox: "https://new.test/inbox", alsoKnownAs: [] as string[] };
    const profile = { "@context": [context, "https://w3id.org/security/v1"],
      id: actor, type: "Person", preferredUsername: "alice", inbox,
      publicKey: { id: keyId, owner: actor, publicKeyPem: key.publicKeyPem } };
    await h.setMockFetch(async input => {
      const url = input instanceof Request ? input.url : String(input);
      return Response.json(url === note.id ? note : url === destination.id ? destination : profile, { headers: { "content-type": "application/activity+json" } });
    });
    await h.executeDb(
      "INSERT INTO following (id, kind, role, target_id, activity_id, inbox_uri, status, source, created_at, updated_at) " +
      "VALUES ('f1', 'activitypub', 'standalone', ?, ?, ?, 'pending', 'api', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
      [actor, id, inbox]
    );
    const send = async (data: Record<string, unknown>) => {
      const payload = { "@context": context, id: host + "/activities/" + crypto.randomUUID(), actor, ...data };
      const res = await h.request("/inbox", await signInboxPost("/inbox", keyId, key.privateKey, payload));
      return res.status;
    };
    const state = () => h.firstDb("SELECT status FROM following WHERE id = 'f1'");
    expect(await send({ type: "Accept", object: id + "-stale" })).toBe(401);
    expect(await send({ type: "Accept", object: id, id: "https://other.test/accept" })).toBe(401);
    expect(await send({ type: "Accept", object: id, actor: actor + "-other" })).toBe(401);
    expect(await state()).toEqual({ status: "pending" });
    const accept = { type: "Accept", object: { type: "Follow", actor: owner, object: actor, id } };
    expect(await send(accept)).toBe(202);
    expect(await send(accept)).toBe(202);
    expect(await send({ type: "Reject", object: id })).toBe(401);
    expect(await state()).toEqual({ status: "accepted" });
    await h.executeDb("UPDATE following SET status = 'pending', activity_id = ?", [id + "-new"]);
    expect(await send({ type: "Reject", object: id + "-new" })).toBe(202);
    expect(await state()).toEqual({ status: "rejected" });

    const follow = { type: "Follow", id: host + "/activities/follow", actor, object: owner };
    expect(await send({ ...follow, id: "https://other.test/follow" })).toBe(401);
    expect(await h.queryDb("SELECT * FROM activitypub_followers")).toEqual([]);
    expect(await send(follow)).toBe(202);
    expect(await h.firstDb("SELECT actor_uri FROM activitypub_followers")).toEqual({ actor_uri: actor });
    expect(await send({ type: "Undo", object: follow })).toBe(202);
    expect(await send(follow)).toBe(202);
    expect(await h.queryDb("SELECT * FROM activitypub_followers")).toEqual([]);
    const replies = () => h.queryDb("SELECT content_text FROM webmentions");
    // The activity belongs to the hosting service, but the embedded note and
    // the actor both belong to the author's custom domain.
    const localNote = { ...note, id: "https://author.test/notes/2", content: "Custom domain reply" };
    expect(await send({ type: "Create", object: { ...localNote, attributedTo: actor + "-other" } })).toBe(202);
    expect(await replies()).toEqual([]);
    expect(await send({ type: "Create", object: localNote })).toBe(202);
    expect(await replies()).toEqual([{ content_text: "Custom domain reply" }]);
    expect(await send({ type: "Delete", object: localNote.id })).toBe(202);
    expect(await replies()).toEqual([]);

    const create = { type: "Create", object: { ...note, content: "Untrusted text" } };
    note.attributedTo = actor + "-other";
    expect(await send(create)).toBe(202);
    expect(await replies()).toEqual([]);
    note.attributedTo = actor;
    expect(await send(create)).toBe(202);
    expect(await replies()).toEqual([{ content_text: "A verified reply" }]);
    await h.executeDb("UPDATE webmentions SET author_url = ?", [actor + "-other"]);
    expect(await send({ type: "Delete", object: note.id })).toBe(202);
    expect(await replies()).toHaveLength(1);
    await h.executeDb("UPDATE webmentions SET author_url = ?", [actor]);
    expect(await send({ type: "Delete", object: note.id })).toBe(202);
    expect(await replies()).toEqual([]);

    await h.executeDb("UPDATE following SET status = 'accepted'");
    const move = { type: "Move", object: actor, target: destination.id };
    const target = () => h.firstDb("SELECT target_id FROM following WHERE id = 'f1'");
    expect(await send(move)).toBe(202);
    expect(await target()).toEqual({ target_id: actor });
    destination.alsoKnownAs.push(actor);
    expect(await send(move)).toBe(202);
    expect(await target()).toEqual({ target_id: destination.id });
  });

  it("distinguishes a signed cross-origin follow response from an invalid signature without accepting either", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.test", features: { activitypub: true, feedSync: true }, activitypubConfig: { handle: "owner" } })
    });
    const actor = "https://social.test/users/alice";
    const id = "https://example.test/users/owner#follow-current";
    await h.executeDb(
      `INSERT INTO following (id, kind, role, target_id, activity_id, status, source, created_at, updated_at)
       VALUES ('f1', 'activitypub', 'standalone', ?, ?, 'pending', 'api', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [actor, id]
    );
    const key = await generateRsaActorKey();
    const keyId = actor + "#key";
    await h.setMockFetch(async () => Response.json({
      "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
      id: actor, type: "Person", preferredUsername: "alice", inbox: actor + "/inbox",
      publicKey: { id: keyId, owner: actor, publicKeyPem: key.publicKeyPem }
    }, { headers: { "content-type": "application/activity+json" } }));
    const accept = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://host.test/activities/private-marker", type: "Accept", actor, object: { type: "Follow", id }
    };
    const unsigned = (object: string) => h.request("/inbox", {
      method: "POST", headers: { "content-type": "application/activity+json" },
      body: JSON.stringify({ ...accept, object })
    });
    await unsigned(id + "-old");
    expect(await h.queryDb("SELECT * FROM follow_delivery")).toEqual([]);
    expect((await unsigned(id)).status).toBe(401);
    const path = "/users/owner/inbox";
    const response = await h.request(path, await signInboxPost(path, keyId, key.privateKey, accept));
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("same origin");
    expect(await h.queryDb("SELECT stage, http_status FROM follow_delivery ORDER BY rowid")).toEqual([
      { stage: "signature", http_status: 401 }, { stage: "origin", http_status: 401 }
    ]);
    expect(await h.firstDb("SELECT status FROM following")).toEqual({ status: "pending" });
    const cookie = await h.createSessionCookie();
    const page = await (await h.request("/admin/following", { headers: { cookie } })).text();
    expect(page).toContain(">Pending</span>");
    expect(page).not.toContain("HTTP 401");
    expect(page).not.toContain("Delivery details");
    expect(page).not.toContain(id);
    expect(page).not.toContain("private-marker");

    const valid = { ...accept, id: "https://social.test/activities/accept" };
    const accepted = await h.request(path, await signInboxPost(path, keyId, key.privateKey, valid));
    expect(accepted.ok).toBe(true);
    expect(await h.firstDb("SELECT stage FROM follow_delivery WHERE stage = 'inboundQueued'")).toEqual({ stage: "inboundQueued" });
    await h.runScheduled();
    expect(await h.firstDb("SELECT status FROM following")).toEqual({ status: "accepted" });
  });

  it("handles incoming ActivityPub Move activities on /inbox for followed accounts and rejects spoofed moves without alsoKnownAs", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { activitypub: true },
        activitypubConfig: { handle: "owner" },
      }),
    });

    const aliceKey = await generateRsaActorKey();

    // Seed an existing followed account on old.social.test
    const now = "2026-11-01T10:00:00.000Z";
    await h.executeDb(
      `INSERT INTO following (
        id, kind, role, target_id, handle, display_name, profile_url, feed_url, inbox_uri, activity_id, status, source, created_at, updated_at
      ) VALUES (?, 'activitypub', 'standalone', ?, ?, ?, ?, ?, ?, ?, 'accepted', 'api', ?, ?)`,
      [
        "fol-move-1",
        "https://old.social.test/users/alice",
        "alice@old.social.test",
        "Alice",
        "https://old.social.test/@alice",
        "https://old.social.test/@alice.rss",
        "https://old.social.test/users/alice/inbox",
        "https://example.test/users/owner#follow-orig",
        now,
        now,
      ]
    );

    await h.setMockFetch(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://old.social.test/users/alice") {
        return new Response(
          JSON.stringify({
            "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
            id: "https://old.social.test/users/alice",
            type: "Person",
            preferredUsername: "alice",
            inbox: "https://old.social.test/users/alice/inbox",
            publicKey: {
              id: "https://old.social.test/users/alice#main-key",
              owner: "https://old.social.test/users/alice",
              publicKeyPem: aliceKey.publicKeyPem,
            },
          }),
          { headers: { "content-type": "application/activity+json" } }
        );
      }
      if (url === "https://spoof.social.test/users/evil") {
        // Missing alsoKnownAs pointing back to old.social.test/users/alice!
        return new Response(
          JSON.stringify({
            "@context": "https://www.w3.org/ns/activitystreams",
            id: "https://spoof.social.test/users/evil",
            type: "Person",
            preferredUsername: "evil",
            inbox: "https://spoof.social.test/users/evil/inbox",
            alsoKnownAs: [],
          }),
          { headers: { "content-type": "application/activity+json" } }
        );
      }
      if (url === "https://new.social.test/users/alice") {
        return new Response(
          JSON.stringify({
            "@context": "https://www.w3.org/ns/activitystreams",
            id: "https://new.social.test/users/alice",
            type: "Person",
            preferredUsername: "alice",
            name: "Alice New",
            url: "https://new.social.test/@alice",
            inbox: "https://new.social.test/users/alice/inbox",
            alsoKnownAs: ["https://old.social.test/users/alice"],
          }),
          { headers: { "content-type": "application/activity+json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    // 1. Spoofed move (target lacks alsoKnownAs) delivered to real /users/owner/inbox MUST be ignored
    const spoofReq = await signInboxPost(
      "/users/owner/inbox",
      "https://old.social.test/users/alice#main-key",
      aliceKey.privateKey,
      {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: "https://old.social.test/activities/move-spoof",
        type: "Move",
        actor: "https://old.social.test/users/alice",
        object: "https://old.social.test/users/alice",
        target: "https://spoof.social.test/users/evil",
      }
    );
    const spoofRes = await h.request("/users/owner/inbox", spoofReq);
    expect(spoofRes.status, await spoofRes.text()).toBe(202);
    await h.runScheduled();

    const afterSpoof = (await (await h.request("/api/v1/following", {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as { items: Array<{ targetId: string; handle: string }> };
    expect(afterSpoof.items[0]?.targetId).toBe("https://old.social.test/users/alice");

    // 2. Verified move delivered to real /users/owner/inbox updates the following row in-place
    const moveReq = await signInboxPost(
      "/users/owner/inbox",
      "https://old.social.test/users/alice#main-key",
      aliceKey.privateKey,
      {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: "https://old.social.test/activities/move-valid",
        type: "Move",
        actor: "https://old.social.test/users/alice",
        object: "https://old.social.test/users/alice",
        target: "https://new.social.test/users/alice",
      }
    );
    const moveRes = await h.request("/users/owner/inbox", moveReq);
    expect(moveRes.status).toBe(202);
    await h.runScheduled();

    // Verify GET /api/v1/following?since=... returns the moved follow with updated handle, profile and feed URL
    const listRes = await h.request(`/api/v1/following?since=${encodeURIComponent(now)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      items: Array<{
        id: string;
        targetId: string;
        handle: string;
        displayName: string;
        profileUrl: string;
        feedUrl: string;
        inboxUri: string;
        status: string;
      }>;
    };
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0]?.id).toBe("fol-move-1");
    expect(listJson.items[0]?.targetId).toBe("https://new.social.test/users/alice");
    expect(listJson.items[0]?.handle).toBe("alice@new.social.test");
    expect(listJson.items[0]?.displayName).toBe("Alice New");
    expect(listJson.items[0]?.profileUrl).toBe("https://new.social.test/@alice");
    expect(listJson.items[0]?.feedUrl).toBe("https://new.social.test/@alice.rss");
    expect(listJson.items[0]?.inboxUri).toBe("https://new.social.test/users/alice/inbox");
    expect(listJson.items[0]?.status).toBe("pending");

    // Verify outbound ActivityPub delivery jobs were queued (Follow to new.social.test + Undo to old.social.test)
    const jobs = await h.queryDb<{ type: string }>("SELECT type FROM jobs WHERE type = 'activitypub:task'");
    expect(jobs.length).toBeGreaterThanOrEqual(2);
  });

  it("signs actor fetches on shared /inbox so replies from Authorized Fetch instances (like social.example.org) are accepted", async () => {
    await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { activitypub: true },
        activitypubConfig: { handle: "examplegroup" },
      }),
    });

    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        markdown: "Test1\n\nTest 2\n\nTest3",
        publishedAt: "2026-12-07T20:30:00.000Z",
      }),
    });
    expect(postRes.status).toBe(201);
    const post = (await postRes.json()) as { id: string; urlPath: string };

    const mastodonKey = await generateRsaActorKey();
    const actorUri = "https://social.example.org/ap/users/100000000000000001";
    const statusUri = `${actorUri}/statuses/200000000000000001`;
    const statusHtmlUrl = "https://social.example.org/@sample_writer/200000000000000001";
    const fetchedSignatures: Array<{ url: string; signature: string | null }> = [];

    await h.setMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const signature = headers.get("signature");
      fetchedSignatures.push({ url, signature });

      // Simulate Mastodon Authorized Fetch: reject unsigned GETs with 401
      if (url === actorUri || url === statusUri) {
        if (!signature || !signature.includes('keyId="https://example.test/users/examplegroup#main-key"')) {
          return new Response(JSON.stringify({ error: "Request not signed" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
      }

      if (url === actorUri) {
        return new Response(
          JSON.stringify({
            "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
            id: actorUri,
            type: "Person",
            preferredUsername: "sample_writer",
            name: "Sample Writer",
            url: "https://social.example.org/@sample_writer",
            inbox: `${actorUri}/inbox`,
            icon: {
              type: "Image",
              mediaType: "image/jpeg",
              url: "https://files.social.example.org/accounts/avatars/writer.jpg",
            },
            publicKey: {
              id: `${actorUri}#main-key`,
              owner: actorUri,
              publicKeyPem: mastodonKey.publicKeyPem,
            },
          }),
          { headers: { "content-type": "application/activity+json" } }
        );
      }

      if (url === statusUri) {
        return new Response(
          JSON.stringify({
            "@context": "https://www.w3.org/ns/activitystreams",
            id: statusUri,
            type: "Note",
            attributedTo: actorUri,
            inReplyTo: `https://example.test/users/examplegroup/notes/${post.id}`,
            url: statusHtmlUrl,
            published: "2026-12-07T21:45:00Z",
            content: "<p>@examplegroup test</p>",
          }),
          { headers: { "content-type": "application/activity+json" } }
        );
      }

      return new Response("Not Found", { status: 404 });
    });

    // Deliver the Create(Note) reply to the SHARED inbox (/inbox), just like Mastodon does
    const replyReq = await signInboxPost("/inbox", `${actorUri}#main-key`, mastodonKey.privateKey, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${statusUri}/activity`,
      type: "Create",
      actor: actorUri,
      published: "2026-12-07T21:45:00Z",
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      cc: ["https://example.test/users/examplegroup"],
      object: {
        id: statusUri,
        type: "Note",
        attributedTo: actorUri,
        inReplyTo: `https://example.test/users/examplegroup/notes/${post.id}`,
        url: statusHtmlUrl,
        published: "2026-12-07T21:45:00Z",
        content: "<p>@examplegroup test</p>",
      },
    });

    const inboxRes = await h.request("/inbox", replyReq);
    expect(inboxRes.status, await inboxRes.text()).toBe(202);
    await h.runScheduled();

    // Verify Sumi signed its GET request to social.example.org with its actor key
    expect(
      fetchedSignatures.some(
        (entry) =>
          entry.url === actorUri &&
          entry.signature !== null &&
          entry.signature.includes('keyId="https://example.test/users/examplegroup#main-key"')
      )
    ).toBe(true);

    // Verify the reply was stored in webmentions with sourceProvider = "activitypub"
    const wmRes = await h.request("/api/v1/webmentions", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(wmRes.status).toBe(200);
    const wmJson = (await wmRes.json()) as {
      items: Array<{
        postId: string | null;
        sourceUrl: string;
        sourceProvider: string | null;
        authorName: string | null;
        authorUrl: string | null;
        contentText: string | null;
      }>;
    };
    expect(wmJson.items).toHaveLength(1);
    expect(wmJson.items[0]?.postId).toBe(post.id);
    expect(wmJson.items[0]?.sourceUrl).toBe(statusHtmlUrl);
    expect(wmJson.items[0]?.sourceProvider).toBe("activitypub");
    expect(wmJson.items[0]?.authorName).toBe("Sample Writer");
    expect(wmJson.items[0]?.authorUrl).toBe("https://social.example.org/@sample_writer");
    expect(wmJson.items[0]?.contentText).toContain("@examplegroup test");

    // Verify replying back to an Authorized Fetch Mastodon status also signs the remote object lookup
    const outReplyRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "reply",
        inReplyTo: statusUri,
        markdown: "Got your reply!",
      }),
    });
    expect(outReplyRes.status).toBe(201);
    expect(
      fetchedSignatures.some(
        (entry) =>
          entry.url === statusUri &&
          entry.signature !== null &&
          entry.signature.includes('keyId="https://example.test/users/examplegroup#main-key"')
      )
    ).toBe(true);

    // Verify a nested reply targeting Mastodon's `/ap/users/.../statuses/...` URI threads via remote_object_uri
    const nestedStatusUri = `${actorUri}/statuses/200000000000000002`;
    const nestedHtmlUrl = "https://social.example.org/@sample_writer/200000000000000002";
    const nestedReq = await signInboxPost("/inbox", `${actorUri}#main-key`, mastodonKey.privateKey, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${nestedStatusUri}/activity`,
      type: "Create",
      actor: actorUri,
      published: "2026-12-07T21:46:00Z",
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      object: {
        id: nestedStatusUri,
        type: "Note",
        attributedTo: actorUri,
        inReplyTo: statusUri,
        url: nestedHtmlUrl,
        published: "2026-12-07T21:46:00Z",
        content: "<p>Nested follow-up</p>",
      },
    });
    const nestedRes = await h.request("/inbox", nestedReq);
    expect(nestedRes.status, await nestedRes.text()).toBe(202);
    await h.runScheduled();

    const afterNested = (await (
      await h.request("/api/v1/webmentions", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as {
      items: Array<{ sourceUrl: string; parentSourceUrl: string | null }>;
    };
    const nestedRow = afterNested.items.find((i) => i.sourceUrl === nestedHtmlUrl);
    expect(nestedRow?.parentSourceUrl).toBe(statusHtmlUrl);

    // Verify Mastodon 4.4+ Delete(Tombstone) on shared /inbox removes the reply (via remote_object_uri)
    const deleteReq = await signInboxPost("/inbox", `${actorUri}#main-key`, mastodonKey.privateKey, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${statusUri}#delete`,
      type: "Delete",
      actor: actorUri,
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      object: {
        id: statusUri,
        type: "Tombstone",
        atomUri: statusUri,
      },
    });
    const deleteRes = await h.request("/inbox", deleteReq);
    expect(deleteRes.status, await deleteRes.text()).toBe(202);
    await h.runScheduled();

    // Also verify a pre-migration row (remote_object_uri IS NULL) is deleted via `/ap/users/.../statuses/<id>` + preferredUsername
    await h.executeDb("UPDATE webmentions SET remote_object_uri = NULL WHERE source_url = ?", [nestedHtmlUrl]);
    const deleteNestedReq = await signInboxPost("/inbox", `${actorUri}#main-key`, mastodonKey.privateKey, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${nestedStatusUri}#delete`,
      type: "Delete",
      actor: actorUri,
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      object: {
        id: nestedStatusUri,
        type: "Tombstone",
        atomUri: nestedStatusUri,
      },
    });
    const deleteNestedRes = await h.request("/inbox", deleteNestedReq);
    expect(deleteNestedRes.status, await deleteNestedRes.text()).toBe(202);
    await h.runScheduled();

    const afterDeletes = (await (
      await h.request("/api/v1/webmentions", { headers: { authorization: `Bearer ${token}` } })
    ).json()) as { items: Array<{ sourceUrl: string }> };
    expect(afterDeletes.items).toHaveLength(0);
  });

  it("allows renaming the ActivityPub handle before federation and locks it once posts or followers exist", async () => {
    // Enable AP with initial handle — unlocked while 0 followers, 0 federated posts, 0 AP follows
    const initRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        features: { activitypub: true },
        activitypubConfig: { handle: "initial" },
      }),
    });
    expect(initRes.status).toBe(200);
    const initSite = (await initRes.json()) as {
      activitypubConfig: { handle: string };
      activitypubHandleLocked: boolean;
    };
    expect(initSite.activitypubConfig.handle).toBe("initial");
    expect(initSite.activitypubHandleLocked).toBe(false);

    // Invalid handle rejected with 400
    const badHandleRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        activitypubConfig: { handle: "bad handle!" },
      }),
    });
    expect(badHandleRes.status).toBe(400);

    // Valid rename while unlocked succeeds
    const renameRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        activitypubConfig: { handle: "writer" },
      }),
    });
    expect(renameRes.status).toBe(200);
    const renamedSite = (await renameRes.json()) as {
      activitypubConfig: { handle: string };
      activitypubHandleLocked: boolean;
    };
    expect(renamedSite.activitypubConfig.handle).toBe("writer");
    expect(renamedSite.activitypubHandleLocked).toBe(false);

    // Publish a post so it federates -> handle is now locked
    const postRes = await h.request("/api/v1/posts", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Hello Fediverse", markdown: "First federated post." }),
    });
    expect(postRes.status).toBe(201);

    const statusRes = await h.request("/api/v1/status", {
      headers: { authorization: `Bearer ${token}` },
    });
    const statusJson = (await statusRes.json()) as { site: { activitypubHandleLocked: boolean } };
    expect(statusJson.site.activitypubHandleLocked).toBe(true);

    // Attempting to change the handle now fails with 409 handle_locked
    const lockedRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        activitypubConfig: { handle: "different" },
      }),
    });
    expect(lockedRes.status).toBe(409);
    const lockedBody = (await lockedRes.json()) as { error: string };
    expect(lockedBody.error).toBe("handle_locked");

    // Attempting to change the custom handle domain now also fails with 409 handle_locked
    const lockedDomainRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        activitypubConfig: { domain: "identity.example.org" },
      }),
    });
    expect(lockedDomainRes.status).toBe(409);
    const lockedDomainBody = (await lockedDomainRes.json()) as { error: string };
    expect(lockedDomainBody.error).toBe("handle_locked");

    // Updating unrelated settings (or re-sending the unchanged handle) still succeeds
    const otherRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        activitypubConfig: { handle: "writer" },
      }),
    });
    expect(otherRes.status).toBe(200);
  });

  it("blocks enabling Fediverse and Atmosphere hosting on free Cloudflare workers.dev subdomains until a custom domain is connected", async () => {
    // Move site URL onto a free workers.dev subdomain
    const setWorkersRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://my-blog.acct.workers.dev" }),
    });
    expect(setWorkersRes.status).toBe(200);

    // Enabling Fediverse on workers.dev is rejected
    const apBlocked = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { activitypub: true } }),
    });
    expect(apBlocked.status).toBe(400);
    expect(((await apBlocked.json()) as { error: string }).error).toBe("custom_domain_required");

    // Enabling Atmosphere on workers.dev is rejected
    const pdsBlocked = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { atprotoPds: true } }),
    });
    expect(pdsBlocked.status).toBe(400);
    expect(((await pdsBlocked.json()) as { error: string }).error).toBe("custom_domain_required");

    // Onboarding completion also keeps both disabled on workers.dev
    const onbRes = await h.request("/api/v1/onboarding/complete", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ features: { activitypub: true, atprotoPds: true } }),
    });
    expect(onbRes.status).toBe(200);
    const onbJson = (await onbRes.json()) as { site: { features: { activitypub: boolean; atprotoPds: boolean } } };
    expect(onbJson.site.features.activitypub).toBe(false);
    expect(onbJson.site.features.atprotoPds).toBe(false);

    // Once a custom domain is attached, enabling both succeeds
    const customDomainRes = await h.request("/api/v1/site", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://writer.example.org",
        features: { activitypub: true, atprotoPds: true },
      }),
    });
    expect(customDomainRes.status).toBe(200);
    const enabledSite = (await customDomainRes.json()) as {
      features: { activitypub: boolean; atprotoPds: boolean };
    };
    expect(enabledSite.features.activitypub).toBe(true);
    expect(enabledSite.features.atprotoPds).toBe(true);
  });
});
