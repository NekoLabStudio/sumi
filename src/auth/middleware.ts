import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { AppContext, AppEnv } from "../core/context.js";
import { isBootstrapPeriod, verifyBearerToken, verifySession, type TokenRecord } from "../db/auth.js";
import type { SumiRuntime } from "../ports/index.js";
import { timingSafeEqualHash } from "./crypto.js";

export const SESSION_COOKIE = "sumi_session";

export interface AuthContext {
  kind: "token" | "bootstrap" | "session";
  scopes: string[];
  tokenRecord?: TokenRecord;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** True when `raw` is the configured bootstrap key and the site is still in its setup period. */
export async function matchesActiveBootstrapToken(runtime: SumiRuntime, raw: string): Promise<boolean> {
  if (!runtime.config.bootstrapToken) return false;
  if (!(await timingSafeEqualHash(raw, runtime.config.bootstrapToken))) return false;
  return isBootstrapPeriod(runtime.db);
}

/**
 * Verifies that a browser-originated state-changing request came from the same
 * origin (protecting cookie-authenticated mutations against cross-site and
 * cross-subdomain CSRF).
 */
export function isSameOriginRequest(c: AppContext, allowMissingOrigin = false): boolean {
  const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  const originHeader = c.req.header("origin")?.trim();
  const reqOrigin = new URL(c.req.url).origin;
  const runtime = c.get("runtime");
  let configuredOrigin: string | null = null;
  if (runtime.config.siteUrl) {
    try {
      configuredOrigin = new URL(runtime.config.siteUrl).origin;
    } catch {
      configuredOrigin = null;
    }
  }

  if (originHeader) {
    if (originHeader === "null") return false;
    return originHeader === reqOrigin || (configuredOrigin !== null && originHeader === configuredOrigin);
  }

  const refererHeader = c.req.header("referer")?.trim();
  if (refererHeader) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      return refOrigin === reqOrigin || (configuredOrigin !== null && refOrigin === configuredOrigin);
    } catch {
      return false;
    }
  }

  return allowMissingOrigin;
}

export async function resolveAuth(
  c: AppContext,
  options: { allowCookie?: boolean } = {}
): Promise<AuthContext | null> {
  const runtime = c.get("runtime");
  const authHeader = c.req.header("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const raw = authHeader.slice(7).trim();
    if (raw) {
      if (await matchesActiveBootstrapToken(runtime, raw)) {
        return { kind: "bootstrap", scopes: ["admin", "create", "update", "delete", "media"] };
      }
      const record = await verifyBearerToken(runtime.db, raw);
      if (record) {
        return { kind: "token", scopes: record.scopes, tokenRecord: record };
      }
    }
    return null;
  }

  if (options.allowCookie === false) {
    return null;
  }

  const sessionCookie = getCookie(c, SESSION_COOKIE);
  if (sessionCookie) {
    const method = c.req.method.toUpperCase();
    if (!SAFE_METHODS.has(method) && !isSameOriginRequest(c, false)) {
      return null;
    }
    const valid = await verifySession(runtime.db, sessionCookie);
    if (valid) {
      return { kind: "session", scopes: ["admin", "create", "update", "delete", "media"] };
    }
  }

  return null;
}

/** Auth for owner-only pages and callbacks: anything short of the admin scope counts as signed out. */
export async function resolveAdminAuth(c: AppContext): Promise<AuthContext | null> {
  const auth = await resolveAuth(c);
  return auth && hasScope(auth, "admin") ? auth : null;
}

export function hasScope(auth: AuthContext, required: string): boolean {
  return auth.scopes.includes("admin") || auth.scopes.includes(required);
}

export function requireAuth(requiredScope?: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const auth = await resolveAuth(c);
    if (!auth) {
      return c.json({ error: "unauthorized", error_description: "Authentication required." }, 401);
    }
    if (requiredScope && !hasScope(auth, requiredScope)) {
      return c.json({ error: "insufficient_scope", error_description: `Missing scope: ${requiredScope}` }, 403);
    }
    c.set("auth", auth);
    await next();
  };
}

/**
 * The client address used for rate limiting. Cloudflare sets
 * `cf-connecting-ip`; the standalone server always overwrites
 * `x-sumi-remote-addr` with the socket address (or, behind a trusted proxy,
 * the address that proxy saw), so neither can be spoofed by the client.
 */
export function clientIp(c: AppContext): string {
  const runtime = c.get("runtime");
  if (runtime.runtime === "cloudflare") {
    return c.req.header("cf-connecting-ip")?.trim() || "unknown";
  }
  return c.req.header("x-sumi-remote-addr")?.trim() || "local";
}
