import type { SumiRuntime } from "../ports/index.js";

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export class ResponseSizeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResponseSizeLimitError";
  }
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function isPrivateIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast & reserved/broadcast
  return false;
}

/** Expands any IPv6 text form (including `::` and a dotted IPv4 tail) to eight hextets. */
function parseIpv6Hextets(ip: string): number[] | null {
  let text = ip;
  const dotted = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(text);
  if (dotted) {
    const octets = parseIpv4Octets(dotted[2]!);
    if (!octets) return null;
    text = `${dotted[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string) => (part ? part.split(":") : []);
  const head = parsePart(halves[0]!);
  const tail = halves.length === 2 ? parsePart(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const values = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return values.some((v) => Number.isNaN(v)) ? null : values;
}

function ipv4FromHextets(hi: number, lo: number): [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isPrivateIpv6Hextets(h: number[]): boolean {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  // Unspecified, loopback and IPv4-compatible (::a.b.c.d)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return h6 === 0 || isPrivateIpv4Octets(ipv4FromHextets(h6, h7));
  }
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-translated (::ffff:0:a.b.c.d)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && ((h4 === 0 && h5 === 0xffff) || (h4 === 0xffff && h5 === 0))) {
    return isPrivateIpv4Octets(ipv4FromHextets(h6, h7));
  }
  // NAT64 (64:ff9b::/96 and local-use 64:ff9b:1::/48) embed an IPv4 address in the last 32 bits
  if (h0 === 0x64 && h1 === 0xff9b) return h2 === 1 || isPrivateIpv4Octets(ipv4FromHextets(h6, h7));
  // 6to4 (2002::/16) embeds an IPv4 address in bits 16-47
  if (h0 === 0x2002) return isPrivateIpv4Octets(ipv4FromHextets(h1, h2));
  // Teredo (2001::/32) embeds an obfuscated client address; never a legitimate server
  if (h0 === 0x2001 && h1 === 0) return true;
  // Documentation (2001:db8::/32)
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (!ip) return true;

  const v4 = parseIpv4Octets(ip);
  if (v4) return isPrivateIpv4Octets(v4);

  if (ip.includes(":")) {
    const hextets = parseIpv6Hextets(ip.split("%", 1)[0]!);
    return hextets ? isPrivateIpv6Hextets(hextets) : true;
  }

  return false;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

export function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!lower) return true;
  if (BLOCKED_HOSTNAMES.has(lower)) return true;
  if (
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".home.arpa")
  ) {
    return true;
  }
  return isPrivateOrReservedIp(lower);
}

export interface SafeUrlOptions {
  requireHttps?: boolean;
}

export function isSafePublicUrl(raw: string, options: SafeUrlOptions = {}): URL | null {
  if (!raw || typeof raw !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (options.requireHttps) {
    if (parsed.protocol !== "https:") return null;
  } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (isBlockedHostname(parsed.hostname)) return null;
  return parsed;
}

export interface SafeFetchOptions extends SafeUrlOptions {
  timeoutMs?: number;
  maxRedirects?: number;
}

/**
 * SSRF-hardened outbound fetch helper for all untrusted or external URLs.
 * - Blocks private, loopback, link-local and metadata IP ranges / hostnames.
 * - Resolves DNS addresses via `runtime.resolveHostIps` on standalone hosts.
 * - Validates every redirect hop manually and strips credentials on origin change.
 * - Applies a bounded timeout via `AbortSignal.timeout`.
 */
export async function safePublicFetch(
  runtime: Pick<SumiRuntime, "fetch" | "resolveHostIps">,
  rawUrl: string | URL,
  init: RequestInit = {},
  options: SafeFetchOptions = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRedirects = init.redirect === "error" ? 0 : (options.maxRedirects ?? 4);

  let currentUrl = typeof rawUrl === "string" ? rawUrl : rawUrl.toString();
  let currentInit: RequestInit = { ...init };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = isSafePublicUrl(currentUrl, { requireHttps: options.requireHttps });
    if (!validated) {
      throw new UnsafeUrlError(`Blocked unsafe or private outbound URL: ${currentUrl}`);
    }

    if (runtime.resolveHostIps) {
      // Fail closed: a lookup that errors here could succeed moments later
      // with a private address (DNS rebinding), so never fetch unchecked.
      let ips: string[];
      try {
        ips = await runtime.resolveHostIps(validated.hostname);
      } catch {
        throw new UnsafeUrlError(`Could not resolve outbound host: ${validated.hostname}`);
      }
      for (const ip of ips) {
        if (isPrivateOrReservedIp(ip)) {
          throw new UnsafeUrlError(`Blocked outbound URL resolving to private IP (${ip}): ${validated.hostname}`);
        }
      }
    }

    let signal: AbortSignal | undefined = currentInit.signal ?? undefined;
    if (!signal && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      signal = AbortSignal.timeout(timeoutMs);
    }

    const res = await runtime.fetch(validated.toString(), {
      ...currentInit,
      redirect: "manual",
      ...(signal ? { signal } : {}),
    });

    // Callers resolve relative links against res.url, so it must name the hop actually fetched
    // (a runtime's or mock's Response may leave it empty)
    if (res.url !== validated.toString()) {
      Object.defineProperty(res, "url", { value: validated.toString() });
    }

    const isRedirect = res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308;
    if (!isRedirect) {
      return res;
    }
    if (init.redirect === "manual") {
      return res;
    }
    if (hop >= maxRedirects) {
      throw new UnsafeUrlError("Too many redirects.");
    }
    const location = res.headers.get("location");
    if (!location) return res;

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, validated);
    } catch {
      throw new UnsafeUrlError("Invalid redirect location.");
    }

    // Strip sensitive headers when crossing origins
    const nextHeaders = new Headers(currentInit.headers);
    if (nextUrl.origin !== validated.origin) {
      nextHeaders.delete("authorization");
      nextHeaders.delete("cookie");
    }
    if (res.status === 303 && currentInit.method && currentInit.method.toUpperCase() !== "GET" && currentInit.method.toUpperCase() !== "HEAD") {
      currentInit = { ...currentInit, method: "GET", body: undefined, headers: nextHeaders };
    } else {
      currentInit = { ...currentInit, headers: nextHeaders };
    }
    currentUrl = nextUrl.toString();
  }

  throw new UnsafeUrlError("Too many redirects.");
}

export async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ResponseSizeLimitError(`Response exceeds maximum size of ${maxBytes} bytes.`);
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new ResponseSizeLimitError(`Response exceeds maximum size of ${maxBytes} bytes.`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ResponseSizeLimitError(`Response exceeds maximum size of ${maxBytes} bytes.`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readResponseTextWithLimit(res: Response, maxBytes: number): Promise<string> {
  const bytes = await readResponseBytesWithLimit(res, maxBytes);
  return new TextDecoder().decode(bytes);
}
