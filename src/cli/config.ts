import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { escapeHtml } from "../content/safe-html.js";

export interface SavedSiteProfile {
  alias: string;
  url: string;
  token: string;
  title?: string;
  addedAt: string;
}

export interface SumiCliConfig {
  active?: string;
  sites: Record<string, SavedSiteProfile>;
}

export interface ResolvedSiteTarget {
  alias: string;
  url: string;
  token: string;
  title?: string;
}

export function getCliConfigPath(): string {
  if (process.env.SUMI_CONFIG_DIR) {
    return join(process.env.SUMI_CONFIG_DIR, "sites.json");
  }
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "sumi", "sites.json");
}

export function normalizeSiteUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("Site URL is required.");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function deriveSiteAlias(siteUrl: string): string {
  const parsed = new URL(siteUrl);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (parsed.port) return `${host}-${parsed.port}`;
  return host;
}

export async function loadCliConfig(): Promise<SumiCliConfig> {
  const filePath = getCliConfigPath();
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SumiCliConfig>;
    return {
      active: typeof parsed.active === "string" ? parsed.active : undefined,
      sites: parsed.sites && typeof parsed.sites === "object" ? parsed.sites : {},
    };
  } catch {
    return { sites: {} };
  }
}

export async function saveCliConfig(config: SumiCliConfig): Promise<void> {
  const filePath = getCliConfigPath();
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(filePath, 0o600);
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
}

export async function resolveSiteTarget(flags: Record<string, string | boolean>): Promise<ResolvedSiteTarget> {
  const siteFlag = typeof flags.site === "string" ? flags.site.trim() : undefined;
  const tokenFlag = typeof flags.token === "string" ? flags.token.trim() : undefined;
  const envSite = process.env.SUMI_SITE?.trim();
  const envToken = process.env.SUMI_TOKEN?.trim();

  const config = await loadCliConfig();

  // Direct URL + token via flags or environment variables
  const explicitUrlOrAlias = siteFlag || envSite;
  if (explicitUrlOrAlias) {
    // Check saved aliases first
    const byAlias = config.sites[explicitUrlOrAlias];
    if (byAlias) {
      return {
        alias: byAlias.alias,
        url: byAlias.url,
        token: tokenFlag || envToken || byAlias.token,
        title: byAlias.title,
      };
    }

    // Match by normalized URL against saved profiles
    const normalized = normalizeSiteUrl(explicitUrlOrAlias);
    const byUrl = Object.values(config.sites).find((s) => s.url === normalized);
    const token = tokenFlag || envToken || byUrl?.token;
    if (!token) {
      throw new Error(
        `No saved token for ${normalized}. Run 'sumi login ${normalized}' or pass --token / SUMI_TOKEN.`
      );
    }
    return {
      alias: byUrl?.alias ?? deriveSiteAlias(normalized),
      url: normalized,
      token,
      title: byUrl?.title,
    };
  }

  // Default to active saved profile
  const activeAlias = config.active ?? Object.keys(config.sites)[0];
  if (activeAlias && config.sites[activeAlias]) {
    const profile = config.sites[activeAlias]!;
    return {
      alias: profile.alias,
      url: profile.url,
      token: tokenFlag || envToken || profile.token,
      title: profile.title,
    };
  }

  throw new Error("Not connected to a Sumi site. Run 'sumi login <url>' first, or set SUMI_SITE and SUMI_TOKEN.");
}

export function openInBrowser(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || /[\u0000-\u001f\u007f]/.test(url)) {
    return;
  }
  const safeUrl = parsed.toString();
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "rundll32.exe"
        : "xdg-open";
  const args =
    process.platform === "win32" ? ["url.dll,FileProtocolHandler", safeUrl] : [safeUrl];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true, shell: false });
    child.unref();
  } catch {
    // User can always open the printed URL manually
  }
}

function isAllowedDiscoveredEndpoint(candidate: string, siteParsed: URL): boolean {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && siteParsed.protocol === "http:")) {
      return false;
    }
    return parsed.origin === siteParsed.origin;
  } catch {
    return false;
  }
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function runIndieAuthLoopbackLogin(
  rawSiteUrl: string,
  options: { openBrowser?: boolean; timeoutMs?: number } = {}
): Promise<{ token: string; siteUrl: string }> {
  const siteUrl = normalizeSiteUrl(rawSiteUrl);
  const siteParsed = new URL(siteUrl);

  // Discover IndieAuth endpoints (falling back to standard Sumi v3 paths)
  let authorizeEndpoint = `${siteUrl}/auth/authorize`;
  let tokenEndpoint = `${siteUrl}/auth/token`;
  try {
    const metaRes = await fetch(`${siteUrl}/.well-known/oauth-authorization-server`, {
      headers: { Accept: "application/json" },
    });
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as {
        authorization_endpoint?: string;
        token_endpoint?: string;
      };
      if (meta.authorization_endpoint && isAllowedDiscoveredEndpoint(meta.authorization_endpoint, siteParsed)) {
        authorizeEndpoint = meta.authorization_endpoint;
      }
      if (meta.token_endpoint && isAllowedDiscoveredEndpoint(meta.token_endpoint, siteParsed)) {
        tokenEndpoint = meta.token_endpoint;
      }
    }
  } catch {
    // Use default Sumi paths
  }

  const state = base64Url(randomBytes(24));
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());
  const clientId = "https://oss.nekolab.studio/sumi/cli/";
  const scope = "admin create update delete media";

  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      fn();
    };

    const server = createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/callback") {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }

      const errorParam = reqUrl.searchParams.get("error");
      const returnedState = reqUrl.searchParams.get("state");
      const code = reqUrl.searchParams.get("code");

      if (errorParam) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(`<!doctype html><html><body style="font-family:system-ui;padding:40px"><h2>Sign-in cancelled</h2><p>${escapeHtml(errorParam)}</p></body></html>`);
        finish(() => rejectPromise(new Error(`Authorisation failed: ${errorParam}`)));
        return;
      }

      if (!code || returnedState !== state) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("<!doctype html><html><body style=\"font-family:system-ui;padding:40px\"><h2>Invalid callback</h2><p>State mismatch or missing authorisation code.</p></body></html>");
        finish(() => rejectPromise(new Error("Invalid OAuth callback (state mismatch or missing code).")));
        return;
      }

      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/callback`;

      try {
        const body = new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        });
        const tokenRes = await fetch(tokenEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: body.toString(),
        });
        const tokenData = (await tokenRes.json().catch(() => ({}))) as {
          access_token?: string;
          error_description?: string;
          error?: string;
        };
        if (!tokenRes.ok || !tokenData.access_token) {
          throw new Error(tokenData.error_description || tokenData.error || `Token exchange failed (HTTP ${tokenRes.status}).`);
        }

        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          "<!doctype html><html><body style=\"font-family:system-ui;padding:40px;max-width:460px;margin:40px auto\"><h2>Connected to Sumi CLI</h2><p>You can close this tab and return to your terminal.</p></body></html>"
        );
        finish(() => resolvePromise({ token: tokenData.access_token!, siteUrl }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.statusCode = 500;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(`<!doctype html><html><body style="font-family:system-ui;padding:40px"><h2>Could not finish sign-in</h2><p>${escapeHtml(msg)}</p></body></html>`);
        finish(() => rejectPromise(err instanceof Error ? err : new Error(msg)));
      }
    });

    const timer = setTimeout(() => {
      finish(() => rejectPromise(new Error("Timed out waiting for browser authorisation.")));
    }, timeoutMs);

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const authUrl = new URL(authorizeEndpoint);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("code_challenge", codeChallenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("scope", scope);

      console.log(`Opening ${siteUrl} in your browser to approve CLI access...`);
      console.log(`If it does not open automatically, visit:\n  ${authUrl.toString()}\n`);
      if (options.openBrowser !== false) {
        openInBrowser(authUrl.toString());
      }
    });
  });
}

export class SumiRemoteClient {
  readonly target: ResolvedSiteTarget;

  constructor(target: ResolvedSiteTarget) {
    this.target = target;
  }

  private url(path: string): string {
    const clean = path.startsWith("/") ? path : `/${path}`;
    return `${this.target.url}${clean}`;
  }

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.target.token}`);
    headers.set("User-Agent", "sumi-cli");
    return fetch(this.url(path), { ...init, headers });
  }

  async json<T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    headers.set("Accept", "application/json");
    const res = await this.request(path, { ...init, headers });
    if (res.status === 204) {
      return undefined as T;
    }
    const text = await res.text();
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    }
    if (!res.ok) {
      const errObj = parsed as { message?: string; error?: string };
      const detail = errObj.message || errObj.error || `HTTP ${res.status}`;
      throw new Error(`${this.target.url}${path}: ${detail} (HTTP ${res.status})`);
    }
    return parsed as T;
  }
}
