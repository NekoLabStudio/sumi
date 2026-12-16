import { writePendingAtprotoFollows } from "../following/service.js";
import type { Hono } from "hono";
import { encode as cborEncode } from "@atcute/cbor";
import type { AppContext, AppEnv } from "../core/context.js";
import type { FirehoseSocket } from "../ports/index.js";
import { getSiteSettings, stripWwwPrefix } from "../db/site.js";
import {
  claimAuthAttempt,
  clearAuthRateLimit,
  verifyBearerToken,
} from "../db/auth.js";
import { bytesToBase64Url, randomId, sha256Hex, timingSafeEqualHash } from "../auth/crypto.js";
import { clientIp, requireAuth } from "../auth/middleware.js";
import { isSafePublicUrl, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import {
  buildDidDocument,
  embeddedPdsActivityStatements,
  ensurePdsAccount,
  importP256SigningKey,
  signEs256Jwt,
  verifyEs256Jwt,
} from "./keys.js";
import { getPdsBlob, listPdsBlobs, uploadPdsBlob } from "./blobs.js";
import {
  announcePdsAccountToRelay,
  applyRepoWrites,
  emitPdsAccountEvent,
  exportRepoCar,
  importRepoCar,
  listFirehoseEventsSince,
  SqliteBlockStore,
  type RepoWriteOp,
} from "./repo.js";
import {
  handlePdsOAuthAuthorize,
  handlePdsOAuthMetadata,
  handlePdsOAuthPar,
  handlePdsOAuthToken,
  handlePdsProtectedResourceMetadata,
  verifyPdsAuth,
} from "./oauth.js";
import { registerPdsHooks } from "./bridge.js";
import { didPointsToAnotherPds } from "./migrate.js";

async function loadEnabledPds(c: AppContext) {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.atprotoPds) return null;
  const account = await ensurePdsAccount(runtime.db, site, origin);
  return { runtime, site, account, origin };
}

export async function replayFirehoseToSocket(
  runtime: AppContext["var"]["runtime"],
  requestUrl: string,
  socket: FirehoseSocket
): Promise<void> {
  const url = new URL(requestUrl);
  const cursorRaw = url.searchParams.get("cursor");
  if (cursorRaw === null) return;
  const cursor = Number(cursorRaw);
  if (!Number.isInteger(cursor) || cursor < 0) return;

  const events = await listFirehoseEventsSince(runtime.db, cursor, 500);
  for (const event of events) {
    socket.send(event.frame);
  }
}

export function registerPdsRoutes(app: Hono<AppEnv>): void {
  registerPdsHooks();

  // Well-known ATProto identity & OAuth 2.1 metadata
  app.get("/.well-known/atproto-did", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    return c.text(pds.account.did, 200, { "content-type": "text/plain; charset=utf-8" });
  });

  app.get("/.well-known/did.json", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const doc = await buildDidDocument(pds.account, pds.site.url || pds.origin);
    return c.json(doc);
  });

  app.get("/.well-known/oauth-protected-resource", handlePdsProtectedResourceMetadata);
  app.get("/pds/.well-known/oauth-authorization-server", handlePdsOAuthMetadata);
  app.post("/pds/oauth/par", handlePdsOAuthPar);
  app.get("/pds/oauth/authorize", handlePdsOAuthAuthorize);
  app.post("/pds/oauth/authorize", handlePdsOAuthAuthorize);
  app.post("/pds/oauth/token", handlePdsOAuthToken);

  // --- com.atproto.server.* ---

  app.get("/xrpc/com.atproto.server.describeServer", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const host = stripWwwPrefix(new URL(pds.site.url || pds.origin).hostname);
    return c.json({
      did: `did:web:${host}`,
      availableUserDomains: [`.${host}`],
      inviteCodeRequired: true,
      phoneVerificationRequired: false,
    });
  });

  app.post("/xrpc/com.atproto.server.createSession", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const ip = clientIp(c);
    const rateKey = `pds:login:ip:${ip}`;
    const rate = await claimAuthAttempt(pds.runtime.db, rateKey, 10);
    if (!rate.allowed) {
      return c.json({ error: "RateLimitExceeded", message: "Too many login attempts. Try again later." }, 429);
    }

    const body = (await c.req.json()) as { identifier?: string; password?: string };
    const identifier = (body.identifier ?? "").trim().toLowerCase();
    const password = (body.password ?? "").trim();

    if (
      identifier !== pds.account.handle.toLowerCase() &&
      identifier !== pds.account.did.toLowerCase()
    ) {
      return c.json({ error: "AuthenticationRequired", message: "Invalid identifier or password." }, 401);
    }

    // Accept either configured PDS_PASSWORD secret or any valid Sumi admin Bearer token
    const envPassword = pds.runtime.config.secrets.PDS_PASSWORD;
    let authorized = Boolean(envPassword && password && (await timingSafeEqualHash(password, envPassword)));
    if (!authorized && password) {
      const tokenRecord = await verifyBearerToken(pds.runtime.db, password);
      if (tokenRecord && tokenRecord.scopes.includes("admin")) {
        authorized = true;
      }
    }
    if (!authorized) {
      return c.json({ error: "AuthenticationRequired", message: "Invalid identifier or password." }, 401);
    }

    await clearAuthRateLimit(pds.runtime.db, rateKey);

    const nowSec = Math.floor(Date.now() / 1000);
    const refreshJwt = await signEs256Jwt(pds.account.signingKeyJwk, {
      sub: pds.account.did,
      typ: "refresh",
      jti: randomId(),
      iat: nowSec,
      exp: nowSec + 30 * 24 * 3600,
    });
    const refreshHash = await sha256Hex(refreshJwt);
    const accessJwt = await signEs256Jwt(pds.account.signingKeyJwk, {
      sub: pds.account.did,
      typ: "access",
      sid: refreshHash,
      jti: randomId(),
      iat: nowSec,
      exp: nowSec + 3600,
    });

    await pds.runtime.db.execute(
      `INSERT OR REPLACE INTO pds_sessions (token_hash, kind, did, expires_at, created_at)
       VALUES (?, 'refresh', ?, ?, ?)`,
      [
        refreshHash,
        pds.account.did,
        new Date((nowSec + 30 * 24 * 3600) * 1000).toISOString(),
        new Date().toISOString(),
      ]
    );

    return c.json(
      {
        did: pds.account.did,
        handle: pds.account.handle,
        accessJwt,
        refreshJwt,
        active: pds.account.active,
      },
      200,
      { "cache-control": "no-store" }
    );
  });

  app.post("/xrpc/com.atproto.server.refreshSession", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const authHeader = c.req.header("authorization") ?? "";
    const refreshToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const payload = await verifyEs256Jwt(pds.account.signingKeyJwk, refreshToken);
    if (!payload || payload.typ !== "refresh" || payload.sub !== pds.account.did) {
      return c.json({ error: "ExpiredToken", message: "Invalid refresh token." }, 401);
    }
    const refreshHash = await sha256Hex(refreshToken);
    const row = await pds.runtime.db.first<{ token_hash: string; expires_at: string }>(
      "SELECT token_hash, expires_at FROM pds_sessions WHERE token_hash = ? AND kind = 'refresh'",
      [refreshHash]
    );
    if (!row || new Date(row.expires_at).getTime() < Date.now()) {
      return c.json({ error: "ExpiredToken" }, 401);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const accessJwt = await signEs256Jwt(pds.account.signingKeyJwk, {
      sub: pds.account.did,
      typ: "access",
      sid: refreshHash,
      jti: randomId(),
      iat: nowSec,
      exp: nowSec + 3600,
    });
    return c.json(
      {
        did: pds.account.did,
        handle: pds.account.handle,
        accessJwt,
        refreshJwt: refreshToken,
        active: pds.account.active,
      },
      200,
      { "cache-control": "no-store" }
    );
  });

  app.get("/xrpc/com.atproto.server.getSession", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    return c.json({
      did: pds.account.did,
      handle: pds.account.handle,
      active: pds.account.active,
    });
  });

  app.post("/xrpc/com.atproto.server.deleteSession", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const authHeader = c.req.header("authorization") ?? "";
    if (authHeader.startsWith("Bearer ")) {
      const rawToken = authHeader.slice(7).trim();
      const payload = await verifyEs256Jwt(pds.account.signingKeyJwk, rawToken);
      if (payload && payload.sub === pds.account.did && typeof payload.sid === "string" && payload.sid) {
        await pds.runtime.db.execute("DELETE FROM pds_sessions WHERE token_hash = ?", [payload.sid]);
      } else {
        await pds.runtime.db.execute("DELETE FROM pds_sessions WHERE token_hash = ?", [
          await sha256Hex(rawToken),
        ]);
      }
    }
    return c.body(null, 200);
  });

  app.get("/xrpc/com.atproto.server.checkAccountStatus", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    const [recCount, blobCount, prefsRow] = await Promise.all([
      pds.runtime.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM pds_records"),
      pds.runtime.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM pds_blobs"),
      pds.runtime.db.first<{ value: string }>("SELECT value FROM kv_store WHERE key = 'pds:preferences'"),
    ]);
    let prefsCount = 0;
    if (prefsRow?.value) {
      try {
        const parsed = JSON.parse(prefsRow.value);
        if (Array.isArray(parsed)) prefsCount = parsed.length;
      } catch {
        // ignore invalid stored JSON
      }
    }
    return c.json({
      activated: pds.account.active,
      validDid: true,
      repoCommit: pds.account.commitCid ?? "",
      repoRev: pds.account.rev ?? "",
      repoBlocks: Number(recCount?.n ?? 0),
      indexedRecords: Number(recCount?.n ?? 0),
      privateStateValues: prefsCount,
      expectedBlobs: Number(blobCount?.n ?? 0),
      importedBlobs: Number(blobCount?.n ?? 0),
    });
  });

  app.get("/xrpc/com.atproto.server.getServiceAuth", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);

    const aud = (c.req.query("aud") ?? "").trim();
    if (!aud) return c.json({ error: "InvalidRequest", message: "aud is required." }, 400);
    const lxm = (c.req.query("lxm") ?? "").trim() || undefined;
    const nowSec = Math.floor(Date.now() / 1000);
    const requestedExp = Number(c.req.query("exp") ?? 0);
    const maxExp = nowSec + 300;
    const exp =
      Number.isFinite(requestedExp) && requestedExp > nowSec
        ? Math.min(Math.floor(requestedExp), maxExp)
        : nowSec + 60;

    const token = await signEs256Jwt(pds.account.signingKeyJwk, {
      iss: pds.account.did,
      aud,
      iat: nowSec,
      exp,
      jti: randomId(),
      ...(lxm ? { lxm } : {}),
    });
    return c.json({ token });
  });

  // --- app.bsky.actor.getPreferences / putPreferences (private PDS state) ---

  app.get("/xrpc/app.bsky.actor.getPreferences", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    const row = await pds.runtime.db.first<{ value: string }>(
      "SELECT value FROM kv_store WHERE key = 'pds:preferences'"
    );
    let preferences: unknown[] = [];
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) preferences = parsed;
      } catch {
        // ignore invalid stored JSON
      }
    }
    return c.json({ preferences });
  });

  app.post("/xrpc/app.bsky.actor.putPreferences", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    const body = (await c.req.json()) as { preferences?: unknown[] };
    if (!Array.isArray(body.preferences)) {
      return c.json({ error: "InvalidRequest", message: "preferences array is required." }, 400);
    }
    await pds.runtime.db.execute(
      "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:preferences', ?, NULL)",
      [JSON.stringify(body.preferences)]
    );
    return c.body(null, 200);
  });

  app.post("/xrpc/com.atproto.server.activateAccount", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    if (auth.authKind === "oauth") {
      return c.json({ error: "Forbidden", message: "OAuth apps cannot activate or deactivate this account." }, 403);
    }
    await pds.runtime.db.batch([
      ...embeddedPdsActivityStatements("active"),
      {
        sql: "INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES ('pds:announced_v2', 'true', NULL)",
        params: [],
      },
    ]);
    await writePendingAtprotoFollows(pds.runtime, pds.site, new URL(c.req.url).origin).catch(() => {});
    await announcePdsAccountToRelay(pds.runtime, pds.site, pds.account, { scheduleFollowUp: true }).catch(() => {});
    return c.body(null, 200);
  });

  app.post("/xrpc/com.atproto.server.deactivateAccount", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    if (auth.authKind === "oauth") {
      return c.json({ error: "Forbidden", message: "OAuth apps cannot activate or deactivate this account." }, 403);
    }
    // Moving to another PDS ends with it deactivating this account once the DID points there
    const moved = await didPointsToAnotherPds(pds.runtime, pds.account.did, new URL(c.req.url).origin);
    await pds.runtime.db.batch(embeddedPdsActivityStatements(moved ? "moved" : "deactivated"));
    await emitPdsAccountEvent(pds.runtime, pds.account, false, "deactivated").catch(() => {});
    return c.body(null, 200);
  });

  // --- com.atproto.identity.* ---

  app.get("/xrpc/com.atproto.identity.resolveHandle", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const handle = (c.req.query("handle") ?? "").trim().toLowerCase();
    if (handle !== pds.account.handle.toLowerCase()) {
      return c.json({ error: "InvalidRequest", message: "Unable to resolve handle." }, 400);
    }
    return c.json({ did: pds.account.did });
  });

  app.get("/xrpc/com.atproto.identity.getRecommendedDidCredentials", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    const signingKey = await importP256SigningKey(pds.account.signingKeyJwk);
    const didKey = await signingKey.exportPublicKey("did");
    const rotationDidKey = pds.account.rotationKeyJwk
      ? await (await importP256SigningKey(pds.account.rotationKeyJwk)).exportPublicKey("did")
      : didKey;

    return c.json({
      rotationKeys: [rotationDidKey],
      alsoKnownAs: [`at://${pds.account.handle}`],
      verificationMethods: { atproto: didKey },
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: (pds.site.url || pds.origin).replace(/\/+$/, ""),
        },
      },
    });
  });

  // A receiving PDS signs in with createSession. Only the site owner can
  // retrieve the second factor, independently of that AT Protocol session.
  const PLC_OWNER_REQUIRED_MESSAGE = "PLC identity operations require owner admin authentication.";
  const codeKey = (did: string) => "pds:plc-code:" + did;

  app.get("/api/v1/migrate/bluesky/plc/code", requireAuth("admin"), async (c) => {
    c.header("Cache-Control", "private, no-store");
    const pds = await loadEnabledPds(c);
    if (!pds?.account.active || !pds.account.did.startsWith("did:plc:")) return c.json({ code: null });
    const row = await pds.runtime.db.first<{ value: string; expires_at: number }>(
      "SELECT value, expires_at FROM kv_store WHERE key = ? AND expires_at > ?",
      [codeKey(pds.account.did), Date.now()]
    );
    return c.json(row ? { code: row.value, expiresAt: new Date(row.expires_at).toISOString() } : { code: null });
  });

  app.post("/xrpc/com.atproto.identity.requestPlcOperationSignature", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    if (auth.authKind === "oauth") return c.json({ error: "Forbidden", message: PLC_OWNER_REQUIRED_MESSAGE }, 403);
    const { did, active } = pds.account;
    if (!active || !did.startsWith("did:plc:")) {
      return c.json({ error: "InvalidRequest", message: "An active did:plc account is required." }, 400);
    }
    const db = pds.runtime.db;
    if (!(await claimAuthAttempt(db, "pds:plc-request:" + did, 5)).allowed) {
      return c.json({ error: "RateLimitExceeded" }, 429);
    }
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const code = Array.from(crypto.getRandomValues(new Uint8Array(10)), byte => alphabet[byte & 31]).join("");
    await db.execute("INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)",
      [codeKey(did), code, Date.now() + 10 * 60_000]);
    return c.body(null, 200);
  });

  app.post("/xrpc/com.atproto.identity.signPlcOperation", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    if (auth.authKind === "oauth") return c.json({ error: "Forbidden", message: PLC_OWNER_REQUIRED_MESSAGE }, 403);
    const { did, active } = pds.account;
    if (!active || !did.startsWith("did:plc:")) {
      return c.json({ error: "InvalidRequest", message: "An active did:plc account is required." }, 400);
    }
    const body = (await c.req.json()) as {
      token?: string;
      rotationKeys?: string[];
      alsoKnownAs?: string[];
      verificationMethods?: Record<string, string>;
      services?: Record<string, { type: string; endpoint: string }>;
    };
    const db = pds.runtime.db;
    const attempts = "pds:plc-sign:" + did;
    if (!(await claimAuthAttempt(db, attempts, 10)).allowed) return c.json({ error: "RateLimitExceeded" }, 429);
    const invalid = () => c.json({ error: "InvalidToken", message: "The transfer code is incorrect or has expired." }, 400);
    const pending = await db.first<{ value: string }>(
      "SELECT value FROM kv_store WHERE key = ? AND expires_at > ?", [codeKey(did), Date.now()]
    );
    if (!pending || typeof body?.token !== "string" ||
        !await timingSafeEqualHash(pending.value, body.token.trim().toUpperCase())) return invalid();

    const [dataRes, logRes] = await Promise.all([
      pds.runtime.fetch(`https://plc.directory/${encodeURIComponent(pds.account.did)}/data`, {
        headers: { accept: "application/json" },
      }),
      pds.runtime.fetch(`https://plc.directory/${encodeURIComponent(pds.account.did)}/log/audit`, {
        headers: { accept: "application/json" },
      }),
    ]);
    if (!dataRes.ok || !logRes.ok) {
      return c.json({ error: "UpstreamError", message: "Could not load current PLC state from plc.directory." }, 502);
    }
    const current = (await dataRes.json()) as {
      rotationKeys: string[];
      verificationMethods: Record<string, string>;
      alsoKnownAs: string[];
      services: Record<string, { type: string; endpoint: string }>;
    };
    const auditLog = (await logRes.json()) as Array<{ cid?: string; nullified?: boolean }>;
    const lastEntry = [...auditLog].reverse().find((e) => !e.nullified && e.cid);
    if (!lastEntry?.cid) {
      return c.json({ error: "UpstreamError", message: "Could not determine previous PLC operation CID." }, 502);
    }

    const unsignedOp = {
      type: "plc_operation",
      rotationKeys: body.rotationKeys ?? current.rotationKeys,
      verificationMethods: body.verificationMethods ?? current.verificationMethods,
      alsoKnownAs: body.alsoKnownAs ?? current.alsoKnownAs,
      services: body.services ?? current.services,
      prev: lastEntry.cid,
    };

    const rotKey = await importP256SigningKey(pds.account.rotationKeyJwk ?? pds.account.signingKeyJwk);
    const sigBytes = await rotKey.sign(cborEncode(unsignedOp));
    // Only one concurrent caller can receive the signature. A failed lookup
    // above leaves the code available for a retry.
    const consumed = await db.first<{ key: string }>(
      "DELETE FROM kv_store WHERE key = ? AND value = ? AND expires_at > ? RETURNING key",
      [codeKey(did), pending.value, Date.now()]
    );
    if (!consumed) return invalid();
    await clearAuthRateLimit(db, attempts);
    c.header("Cache-Control", "no-store");
    return c.json({
      operation: {
        ...unsignedOp,
        sig: bytesToBase64Url(sigBytes),
      },
    });
  });

  app.post("/xrpc/com.atproto.identity.submitPlcOperation", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    if (auth.authKind !== "sumi_session" && auth.authKind !== "sumi_admin") {
      return c.json({ error: "Forbidden", message: PLC_OWNER_REQUIRED_MESSAGE }, 403);
    }

    const body = (await c.req.json()) as { operation?: Record<string, unknown> };
    if (!body.operation) return c.json({ error: "InvalidRequest" }, 400);

    const res = await pds.runtime.fetch(
      `https://plc.directory/${encodeURIComponent(pds.account.did)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body.operation),
      }
    );
    if (!res.ok) {
      return c.json({ error: "UpstreamError", message: await res.text() }, 502);
    }
    return c.body(null, 200);
  });

  // --- com.atproto.repo.* ---

  app.get("/xrpc/com.atproto.repo.describeRepo", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const repo = (c.req.query("repo") ?? "").trim().toLowerCase();
    if (repo !== pds.account.did.toLowerCase() && repo !== pds.account.handle.toLowerCase()) {
      return c.json({ error: "InvalidRequest", message: "Repository not found." }, 400);
    }
    const cols = await pds.runtime.db.query<{ collection: string }>(
      "SELECT DISTINCT collection FROM pds_records ORDER BY collection ASC"
    );
    const didDoc = await buildDidDocument(pds.account, pds.site.url || pds.origin);
    return c.json({
      handle: pds.account.handle,
      did: pds.account.did,
      didDoc,
      collections: cols.map((r) => r.collection),
      handleIsCorrect: true,
    });
  });

  app.get("/xrpc/com.atproto.repo.getRecord", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const collection = c.req.query("collection") ?? "";
    const rkey = c.req.query("rkey") ?? "";
    const row = await pds.runtime.db.first<{ cid: string; value_json: string }>(
      "SELECT cid, value_json FROM pds_records WHERE collection = ? AND rkey = ?",
      [collection, rkey]
    );
    if (!row) return c.json({ error: "RecordNotFound" }, 400);
    return c.json({
      uri: `at://${pds.account.did}/${collection}/${rkey}`,
      cid: row.cid,
      value: JSON.parse(row.value_json),
    });
  });

  app.get("/xrpc/com.atproto.repo.listRecords", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const collection = c.req.query("collection") ?? "";
    const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 50)));
    const reverse = c.req.query("reverse") === "true";
    const rows = await pds.runtime.db.query<{ rkey: string; cid: string; value_json: string }>(
      `SELECT rkey, cid, value_json FROM pds_records WHERE collection = ? ORDER BY rkey ${reverse ? "ASC" : "DESC"} LIMIT ?`,
      [collection, limit]
    );
    return c.json({
      records: rows.map((row) => ({
        uri: `at://${pds.account.did}/${collection}/${row.rkey}`,
        cid: row.cid,
        value: JSON.parse(row.value_json),
      })),
    });
  });

  app.post("/xrpc/com.atproto.repo.createRecord", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);

    const body = (await c.req.json()) as {
      collection?: string;
      rkey?: string;
      record?: Record<string, unknown>;
    };
    if (!body.collection || !body.record) {
      return c.json({ error: "InvalidRequest" }, 400);
    }
    try {
      const commit = await applyRepoWrites(
        pds.runtime,
        pds.account,
        [{ action: "create", collection: body.collection, rkey: body.rkey, record: body.record }],
        pds.site
      );
      const res = commit.results[0]!;
      return c.json({
        uri: res.uri,
        cid: res.cid,
        commit: { cid: commit.commitCid, rev: commit.rev },
        validationStatus: "valid",
      });
    } catch (err) {
      return c.json({ error: "InvalidRequest", message: err instanceof Error ? err.message : "Invalid write." }, 400);
    }
  });

  app.post("/xrpc/com.atproto.repo.putRecord", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);

    const body = (await c.req.json()) as {
      collection?: string;
      rkey?: string;
      record?: Record<string, unknown>;
    };
    if (!body.collection || !body.rkey || !body.record) {
      return c.json({ error: "InvalidRequest" }, 400);
    }
    try {
      const commit = await applyRepoWrites(
        pds.runtime,
        pds.account,
        [{ action: "update", collection: body.collection, rkey: body.rkey, record: body.record }],
        pds.site
      );
      const res = commit.results[0]!;
      return c.json({
        uri: res.uri,
        cid: res.cid,
        commit: { cid: commit.commitCid, rev: commit.rev },
        validationStatus: "valid",
      });
    } catch (err) {
      return c.json({ error: "InvalidRequest", message: err instanceof Error ? err.message : "Invalid write." }, 400);
    }
  });

  app.post("/xrpc/com.atproto.repo.deleteRecord", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);

    const body = (await c.req.json()) as { collection?: string; rkey?: string };
    if (!body.collection || !body.rkey) {
      return c.json({ error: "InvalidRequest" }, 400);
    }
    try {
      const commit = await applyRepoWrites(
        pds.runtime,
        pds.account,
        [{ action: "delete", collection: body.collection, rkey: body.rkey }],
        pds.site
      );
      return c.json({ commit: { cid: commit.commitCid, rev: commit.rev } });
    } catch (err) {
      return c.json({ error: "InvalidRequest", message: err instanceof Error ? err.message : "Invalid delete." }, 400);
    }
  });

  app.post("/xrpc/com.atproto.repo.applyWrites", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);

    const body = (await c.req.json()) as {
      writes?: Array<{
        $type: string;
        collection: string;
        rkey?: string;
        value?: Record<string, unknown>;
      }>;
    };
    if (!Array.isArray(body.writes) || body.writes.length === 0) {
      return c.json({ error: "InvalidRequest" }, 400);
    }

    const ops: RepoWriteOp[] = body.writes.map((w) => {
      if (w.$type.endsWith("#delete")) {
        return { action: "delete", collection: w.collection, rkey: w.rkey ?? "" };
      }
      return {
        action: w.$type.endsWith("#update") ? "update" : "create",
        collection: w.collection,
        rkey: w.rkey,
        record: w.value ?? {},
      };
    });

    try {
      const commit = await applyRepoWrites(pds.runtime, pds.account, ops, pds.site);
      return c.json({
        commit: { cid: commit.commitCid, rev: commit.rev },
        results: commit.results,
      });
    } catch (err) {
      return c.json({ error: "InvalidRequest", message: err instanceof Error ? err.message : "Invalid writes." }, 400);
    }
  });

  app.post("/xrpc/com.atproto.repo.uploadBlob", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);

    const declaredLen = Number(c.req.header("content-length") ?? "");
    const maxBlobBytes = 10 * 1024 * 1024;
    if (Number.isFinite(declaredLen) && declaredLen > maxBlobBytes) {
      return c.json({ error: "BlobTooLarge", message: "Blob exceeds 10 MiB limit." }, 413);
    }
    const mimeType = c.req.header("content-type") || "application/octet-stream";
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength > maxBlobBytes) {
      return c.json({ error: "BlobTooLarge", message: "Blob exceeds 10 MiB limit." }, 413);
    }
    const blob = await uploadPdsBlob(pds.runtime, bytes, mimeType);
    return c.json({ blob });
  });

  app.post("/xrpc/com.atproto.repo.importRepo", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) return c.json({ error: "AuthenticationRequired" }, 401);
    if (auth.authKind === "oauth") {
      return c.json({ error: "Forbidden", message: "OAuth apps cannot import a repository." }, 403);
    }

    const declaredLen = Number(c.req.header("content-length") ?? "");
    const maxCarBytes = 50 * 1024 * 1024;
    if (Number.isFinite(declaredLen) && declaredLen > maxCarBytes) {
      return c.json({ error: "PayloadTooLarge", message: "Repository CAR exceeds 50 MiB limit." }, 413);
    }
    const carBytes = new Uint8Array(await c.req.arrayBuffer());
    if (carBytes.byteLength > maxCarBytes) {
      return c.json({ error: "PayloadTooLarge", message: "Repository CAR exceeds 50 MiB limit." }, 413);
    }
    try {
      const summary = await importRepoCar(pds.runtime, pds.account, carBytes);
      return c.json(summary);
    } catch (err) {
      return c.json(
        { error: "InvalidRequest", message: err instanceof Error ? err.message : "Invalid CAR archive." },
        400
      );
    }
  });

  // --- com.atproto.sync.* ---

  app.get("/xrpc/com.atproto.sync.getLatestCommit", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    if (!pds.account.commitCid || !pds.account.rev) {
      return c.json({ error: "RepoNotFound" }, 404);
    }
    return c.json({ cid: pds.account.commitCid, rev: pds.account.rev });
  });

  app.get("/xrpc/com.atproto.sync.getRepo", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const car = await exportRepoCar(pds.runtime.db, pds.account);
    return new Response(car.slice().buffer, {
      status: 200,
      headers: { "content-type": "application/vnd.ipld.car" },
    });
  });

  app.get("/xrpc/com.atproto.sync.getBlocks", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const cids = c.req.queries("cids") ?? [];
    if (cids.length > 100) {
      return c.json({ error: "InvalidRequest", message: "At most 100 CIDs per request." }, 400);
    }
    const store = new SqliteBlockStore(pds.runtime.db);
    const { found } = await store.getMany(cids);
    const { writeCarStream } = await import("@atcute/car");
    const { fromString } = await import("@atcute/cid");
    const blocks: Array<{ cid: Uint8Array; data: Uint8Array }> = [];
    for (const [cid, data] of found.entries()) {
      try {
        blocks.push({ cid: fromString(cid).bytes, data });
      } catch {
        // Ignore malformed CIDs
      }
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of writeCarStream([], blocks)) {
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    const merged = new Uint8Array(total);
    let off = 0;
    for (const chunk of chunks) {
      merged.set(chunk, off);
      off += chunk.byteLength;
    }
    return new Response(merged.slice().buffer, {
      status: 200,
      headers: { "content-type": "application/vnd.ipld.car" },
    });
  });

  app.get("/xrpc/com.atproto.sync.listRepos", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    return c.json({
      repos: [
        {
          did: pds.account.did,
          head: pds.account.commitCid ?? "",
          rev: pds.account.rev ?? "",
          active: pds.account.active,
        },
      ],
    });
  });

  app.get("/xrpc/com.atproto.sync.getRepoStatus", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    return c.json({
      did: pds.account.did,
      active: pds.account.active,
      rev: pds.account.rev ?? undefined,
    });
  });

  app.get("/xrpc/com.atproto.sync.listBlobs", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const limitParam = Number(c.req.query("limit") ?? 500);
    const cursor = c.req.query("cursor") || undefined;
    const result = await listPdsBlobs(pds.runtime.db, {
      limit: Number.isFinite(limitParam) ? limitParam : 500,
      cursor,
    });
    return c.json(result);
  });

  app.get("/xrpc/com.atproto.sync.getBlob", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const cid = c.req.query("cid") ?? "";
    const blob = await getPdsBlob(pds.runtime, cid);
    if (!blob) return c.json({ error: "BlobNotFound" }, 404);
    const body = blob.body instanceof Uint8Array ? blob.body.slice().buffer : blob.body;
    const headers: Record<string, string> = {
      "content-type": blob.mimeType,
      "content-length": String(blob.size),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    };
    const lowerMime = blob.mimeType.split(";", 1)[0]!.trim().toLowerCase();
    if (
      lowerMime === "image/svg+xml" ||
      lowerMime === "text/html" ||
      lowerMime === "application/xhtml+xml" ||
      lowerMime === "text/xml" ||
      lowerMime === "application/xml" ||
      lowerMime.includes("javascript")
    ) {
      headers["content-disposition"] = "attachment";
    }
    return new Response(body, { status: 200, headers });
  });

  app.get("/xrpc/com.atproto.sync.subscribeRepos", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    if (pds.runtime.firehose.acceptUpgrade) {
      const upgraded = pds.runtime.firehose.acceptUpgrade(c.req.raw, async (socket) => {
        await replayFirehoseToSocket(pds.runtime, c.req.url, socket);
      });
      if (upgraded) return upgraded;
    }
    return c.json(
      { error: "UpgradeRequired", message: "subscribeRepos requires a WebSocket upgrade." },
      426
    );
  });

  // --- ATProto AppView / Chat XRPC proxy (enables signing into bsky.app and other clients) ---
  const XRPC_NSID_RE = /^[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
  const DID_WEB_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

  app.all("/xrpc/:nsid", async (c) => {
    const pds = await loadEnabledPds(c);
    if (!pds) return c.notFound();
    const auth = await verifyPdsAuth(c, pds.account);
    if (!auth) {
      return c.json({ error: "AuthenticationRequired" }, 401);
    }

    const nsid = c.req.param("nsid");
    if (!XRPC_NSID_RE.test(nsid)) {
      return c.json({ error: "InvalidRequest", message: "Invalid XRPC NSID." }, 400);
    }
    const proxyHeader = (c.req.header("atproto-proxy") ?? "").trim();

    let targetDid = "";
    let targetOrigin = "";
    if (proxyHeader) {
      const [didPart, svcPart] = proxyHeader.split("#");
      targetDid = didPart ?? "";
      const svcId = svcPart ? `#${svcPart}` : "";
      if (targetDid === "did:web:api.bsky.app") {
        targetOrigin = "https://api.bsky.app";
      } else if (targetDid === "did:web:api.bsky.chat") {
        targetOrigin = "https://api.bsky.chat";
      } else if (targetDid.startsWith("did:web:")) {
        let host = "";
        try {
          host = decodeURIComponent(targetDid.slice("did:web:".length)).trim().toLowerCase();
        } catch {
          return c.json({ error: "InvalidRequest", message: "Invalid Atproto-Proxy DID." }, 400);
        }
        if (!DID_WEB_HOST_RE.test(host) || !isSafePublicUrl(`https://${host}`, { requireHttps: true })) {
          return c.json({ error: "InvalidRequest", message: "Disallowed Atproto-Proxy host." }, 400);
        }
        const docRes = await safePublicFetch(
          pds.runtime,
          `https://${host}/.well-known/did.json`,
          { headers: { accept: "application/json" }, redirect: "error" },
          { requireHttps: true, timeoutMs: 8000, maxRedirects: 0 }
        ).catch(() => null);
        if (docRes?.ok) {
          try {
            const rawDoc = await readResponseTextWithLimit(docRes, 256 * 1024);
            const doc = JSON.parse(rawDoc) as { service?: Array<{ id?: string; serviceEndpoint?: string }> };
            const svc = doc.service?.find((s) => !svcId || s.id === svcId || s.id === `${targetDid}${svcId}`);
            if (svc?.serviceEndpoint) {
              const ep = isSafePublicUrl(svc.serviceEndpoint, { requireHttps: true });
              if (ep && (ep.pathname === "/" || ep.pathname === "") && !ep.search && !ep.hash) {
                targetOrigin = ep.origin;
              }
            }
          } catch {
            // Ignore malformed or oversized DID document
          }
        }
      }
    } else if (nsid.startsWith("app.bsky.")) {
      targetDid = "did:web:api.bsky.app";
      targetOrigin = "https://api.bsky.app";
    } else if (nsid.startsWith("chat.bsky.")) {
      targetDid = "did:web:api.bsky.chat";
      targetOrigin = "https://api.bsky.chat";
    }

    if (!targetOrigin) {
      return c.json({ error: "MethodNotImplemented", message: `Unsupported XRPC method: ${nsid}` }, 501);
    }

    const reqUrl = new URL(c.req.url);
    const upstreamUrl = `${targetOrigin}/xrpc/${encodeURIComponent(nsid)}${reqUrl.search}`;
    const headers = new Headers();
    const accept = c.req.header("accept");
    if (accept) headers.set("accept", accept);
    const contentType = c.req.header("content-type");
    if (contentType) headers.set("content-type", contentType);
    const labelers = c.req.header("atproto-accept-labelers");
    if (labelers) headers.set("atproto-accept-labelers", labelers);

    if (targetDid) {
      const nowSec = Math.floor(Date.now() / 1000);
      const serviceJwt = await signEs256Jwt(pds.account.signingKeyJwk, {
        iss: pds.account.did,
        aud: targetDid,
        lxm: nsid,
        iat: nowSec,
        exp: nowSec + 60,
        jti: randomId(),
      });
      headers.set("authorization", `Bearer ${serviceJwt}`);
    }

    const method = c.req.method.toUpperCase();
    const body = method !== "GET" && method !== "HEAD" ? await c.req.arrayBuffer() : undefined;
    let upstream: Response;
    try {
      upstream = await safePublicFetch(
        pds.runtime,
        upstreamUrl,
        { method, headers, body, redirect: "error" },
        { requireHttps: true, timeoutMs: 15_000, maxRedirects: 0 }
      );
    } catch {
      return c.json({ error: "UpstreamError", message: "Upstream XRPC service could not be reached." }, 502);
    }
    const respHeaders = new Headers({
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    const upstreamCt = upstream.headers.get("content-type");
    if (upstreamCt) respHeaders.set("content-type", upstreamCt);
    const upstreamLabelers = upstream.headers.get("atproto-content-labelers");
    if (upstreamLabelers) respHeaders.set("atproto-content-labelers", upstreamLabelers);
    return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
  });
}
