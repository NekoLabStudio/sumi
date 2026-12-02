import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Bundles the self-hosted W3C Webmention receiver deployed alongside a Sumi
/// site on Cloudflare Workers and automatically provisions its KV namespace.
public enum CloudflareWebmentionsWorker {
    public static let kvBindingName = "WEBMENTIONS"
    public static let workerRoutes = ["/webmention", "/webmentions.jf2"]

    public static func kvNamespaceTitle(for scriptName: String) -> String {
        "\(scriptName)-webmentions"
    }

    public static func ensureKVNamespace(
        accountID: String,
        apiToken: String,
        scriptName: String,
        http: @escaping HTTPClient,
        log: (String) -> Void
    ) async throws -> String {
        let title = kvNamespaceTitle(for: scriptName)
        let encodedAccount = pathSegment(accountID)

        var page = 1
        while page <= 20 {
            let listURL = "https://api.cloudflare.com/client/v4/accounts/\(encodedAccount)/storage/kv/namespaces?per_page=100&page=\(page)"
            let request = makeRequest(url: listURL, method: "GET", bearerToken: apiToken)
            let response = try await http(request)
            if response.statusCode == 401 || response.statusCode == 403 {
                throw SumiError.io("Cloudflare Workers webmentions require Workers KV Storage edit permission on CLOUDFLARE_API_TOKEN.")
            }
            let json = try decodeCloudflareJSON(response, action: "Cloudflare KV namespace lookup")
            let items = json["result"] as? [[String: Any]] ?? []
            if let existing = items.first(where: { ($0["title"] as? String) == title }),
               let id = existing["id"] as? String, !id.isEmpty {
                return id
            }
            let resultInfo = json["result_info"] as? [String: Any]
            let totalPages = resultInfo?["total_pages"] as? Int ?? 1
            if page >= totalPages || items.isEmpty {
                break
            }
            page += 1
        }

        let createBody = try JSONSerialization.data(withJSONObject: ["title": title])
        let createURL = "https://api.cloudflare.com/client/v4/accounts/\(encodedAccount)/storage/kv/namespaces"
        let createRequest = makeRequest(
            url: createURL,
            method: "POST",
            bearerToken: apiToken,
            contentType: "application/json",
            body: createBody
        )
        let createResponse = try await http(createRequest)
        if createResponse.statusCode == 401 || createResponse.statusCode == 403 {
            throw SumiError.io("Cloudflare Workers webmentions require Workers KV Storage edit permission on CLOUDFLARE_API_TOKEN.")
        }
        let created = try decodeCloudflareJSON(createResponse, action: "Cloudflare KV namespace creation")
        guard let id = (created["result"] as? [String: Any])?["id"] as? String, !id.isEmpty else {
            throw SumiError.io("Cloudflare KV namespace creation did not return a namespace ID.")
        }
        log("Cloudflare KV: created namespace \(title).")
        return id
    }

    private static func makeRequest(
        url: String,
        method: String,
        bearerToken: String,
        contentType: String? = nil,
        body: Data? = nil
    ) -> URLRequest {
        var request = URLRequest(url: URL(string: url)!)
        request.httpMethod = method
        request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        request.setValue("\(SumiMetadata.executableName)/\(SumiMetadata.currentVersion)", forHTTPHeaderField: "User-Agent")
        if let contentType {
            request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        request.httpBody = body
        return request
    }

    private static func decodeCloudflareJSON(_ response: HTTPResponse, action: String) throws -> [String: Any] {
        let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
        guard (200..<300).contains(response.statusCode) else {
            let errors = (json?["errors"] as? [[String: Any]])?.compactMap { $0["message"] as? String }.joined(separator: "; ")
            let detail = (errors?.isEmpty == false) ? errors! : "HTTP \(response.statusCode)"
            throw SumiError.io("\(action) failed: \(detail).")
        }
        if let success = json?["success"] as? Bool, !success {
            let errors = (json?["errors"] as? [[String: Any]])?.compactMap { $0["message"] as? String }.joined(separator: "; ")
            let detail = (errors?.isEmpty == false) ? errors! : "API returned success=false"
            throw SumiError.io("\(action) failed: \(detail).")
        }
        return json ?? [:]
    }

    private static func pathSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    /// Self-contained Cloudflare Worker module serving static assets alongside
    /// W3C Webmention ingestion (`POST /webmention`) and JF2 retrieval (`GET /webmentions.jf2`).
    public static let script: String = #"""
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_PER_POST = 200;
const MAX_RECENT = 100;
const RECENT_KEY = "recent:index";

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
    ...extra
  };
}

function jsonResponse(payload, status = 200, contentType = "application/json; charset=utf-8", extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: corsHeaders({ "Content-Type": contentType, ...extraHeaders })
  });
}

function normalizePath(rawPath) {
  let path = String(rawPath || "/").trim();
  if (!path.startsWith("/")) path = "/" + path;
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path;
}

function normalizeHost(hostname) {
  return String(hostname || "").toLowerCase().replace(/^www\./, "");
}

function stableId(input) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0"));
}

function decodeEntities(text) {
  if (!text) return "";
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function stripTags(html) {
  if (!html) return "";
  const cleaned = String(html)
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|blockquote|h[1-6])>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(cleaned)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function getAttr(tag, name) {
  const re = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'>]+))", "i");
  const m = tag.match(re);
  if (!m) return "";
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "").trim();
}

function hasClass(tag, className) {
  const cls = getAttr(tag, "class");
  if (!cls) return false;
  return cls.split(/\s+/).includes(className);
}

function extractElementByClass(html, className) {
  const openRe = /<([a-z][a-z0-9-]*)\b[^>]*>/gi;
  let m;
  while ((m = openRe.exec(html)) !== null) {
    const tag = m[0];
    if (!hasClass(tag, className)) continue;
    const tagName = m[1].toLowerCase();
    const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source"]);
    if (voidTags.has(tagName) || tag.endsWith("/>")) {
      return { tag, innerHtml: "", outerHtml: tag };
    }
    let depth = 1;
    const contentStart = m.index + tag.length;
    const walkRe = new RegExp("<(/?)" + tagName + "\\b[^>]*>", "gi");
    walkRe.lastIndex = contentStart;
    let wm;
    while ((wm = walkRe.exec(html)) !== null) {
      if (wm[1] === "/") {
        depth -= 1;
        if (depth === 0) {
          return {
            tag,
            innerHtml: html.slice(contentStart, wm.index),
            outerHtml: html.slice(m.index, wm.index + wm[0].length)
          };
        }
      } else if (!wm[0].endsWith("/>")) {
        depth += 1;
      }
    }
    return { tag, innerHtml: html.slice(contentStart), outerHtml: html.slice(m.index) };
  }
  return null;
}

function extractAllHrefsByClass(html, className, baseUrl) {
  const results = [];
  const re = /<(?:a|link)\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (!hasClass(m[0], className)) continue;
    const href = getAttr(m[0], "href");
    if (!href) continue;
    try {
      results.push(new URL(href, baseUrl).href);
    } catch (_) {}
  }
  return results;
}

function resolveOptionalUrl(raw, baseUrl) {
  if (!raw) return "";
  try {
    const u = new URL(raw, baseUrl);
    return (u.protocol === "https:" || u.protocol === "http:") ? u.href : "";
  } catch (_) {
    return "";
  }
}

function urlMatchesTarget(candidate, targetUrl) {
  try {
    const c = new URL(candidate);
    return normalizeHost(c.hostname) === normalizeHost(targetUrl.hostname)
      && normalizePath(c.pathname) === normalizePath(targetUrl.pathname);
  } catch (_) {
    return false;
  }
}

function sourceLinksToTarget(html, sourceUrl, targetUrl) {
  const hrefRe = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  let m;
  while ((m = hrefRe.exec(html)) !== null) {
    const raw = decodeEntities(m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw) continue;
    try {
      const resolved = new URL(raw, sourceUrl);
      if (urlMatchesTarget(resolved.href, targetUrl)) return true;
    } catch (_) {}
  }
  return false;
}

function parseMention(html, sourceUrl, targetUrl) {
  const entry = extractElementByClass(html, "h-entry");
  const scope = entry ? entry.innerHtml : html;

  const inReplyTo = extractAllHrefsByClass(scope, "u-in-reply-to", sourceUrl);
  const likeOf = extractAllHrefsByClass(scope, "u-like-of", sourceUrl);
  const repostOf = extractAllHrefsByClass(scope, "u-repost-of", sourceUrl);

  let wmProperty = "mention-of";
  if (inReplyTo.some((u) => urlMatchesTarget(u, targetUrl))) {
    wmProperty = "in-reply-to";
  } else if (likeOf.some((u) => urlMatchesTarget(u, targetUrl))) {
    wmProperty = "like-of";
  } else if (repostOf.some((u) => urlMatchesTarget(u, targetUrl))) {
    wmProperty = "repost-of";
  }

  const authorCard = extractElementByClass(scope, "p-author")
    || extractElementByClass(scope, "h-card")
    || extractElementByClass(html, "h-card");
  let authorName = "";
  let authorUrl = "";
  let authorPhoto = "";

  if (authorCard) {
    const nameEl = extractElementByClass(authorCard.outerHtml, "p-name");
    authorName = stripTags(nameEl ? nameEl.innerHtml : authorCard.innerHtml);
    const urlEl = extractElementByClass(authorCard.outerHtml, "u-url");
    authorUrl = resolveOptionalUrl(urlEl ? getAttr(urlEl.tag, "href") : getAttr(authorCard.tag, "href"), sourceUrl);
    const photoEl = extractElementByClass(authorCard.outerHtml, "u-photo");
    authorPhoto = resolveOptionalUrl(photoEl ? (getAttr(photoEl.tag, "src") || getAttr(photoEl.tag, "href")) : "", sourceUrl);
  }
  if (!authorName) {
    const metaAuthor = html.match(/<meta\b[^>]*name=["']author["'][^>]*>/i);
    if (metaAuthor) authorName = getAttr(metaAuthor[0], "content");
  }
  if (!authorName) {
    authorName = new URL(sourceUrl).hostname;
  }
  if (!authorUrl) {
    authorUrl = new URL(sourceUrl).origin + "/";
  }

  const publishedEl = extractElementByClass(scope, "dt-published");
  let published = "";
  if (publishedEl) {
    const dt = getAttr(publishedEl.tag, "datetime") || stripTags(publishedEl.innerHtml);
    const parsedDate = new Date(dt);
    if (!Number.isNaN(parsedDate.getTime())) published = parsedDate.toISOString();
  }
  const nowIso = new Date().toISOString();
  if (!published) published = nowIso;

  const uUrlEl = extractElementByClass(scope, "u-url");
  const canonicalSource = resolveOptionalUrl(uUrlEl ? getAttr(uUrlEl.tag, "href") : "", sourceUrl) || sourceUrl;

  const contentEl = extractElementByClass(scope, "e-content");
  const summaryEl = extractElementByClass(scope, "p-summary");
  const nameEl = extractElementByClass(scope, "p-name");
  let text = stripTags(contentEl ? contentEl.innerHtml : (summaryEl ? summaryEl.innerHtml : (nameEl ? nameEl.innerHtml : "")));
  if (text.length > 4000) text = text.slice(0, 4000).trim() + "…";

  const author = { type: "card", name: authorName, url: authorUrl };
  if (authorPhoto) author.photo = authorPhoto;

  const item = {
    type: "entry",
    "wm-id": stableId(sourceUrl + "|" + normalizePath(targetUrl.pathname)),
    url: canonicalSource,
    "wm-source": sourceUrl,
    "wm-target": targetUrl.href,
    "wm-received": nowIso,
    "wm-property": wmProperty,
    published,
    author
  };
  if (inReplyTo.length > 0) {
    item["in-reply-to"] = inReplyTo;
  }
  if (text) {
    item.content = { text };
  }
  return item;
}

async function readArray(kv, key) {
  const raw = await kv.get(key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

async function removeMention(kv, targetPath, sourceUrl) {
  const key = "path:" + targetPath;
  const existing = await readArray(kv, key);
  const filtered = existing.filter((m) => m["wm-source"] !== sourceUrl && m.url !== sourceUrl);
  if (filtered.length !== existing.length) {
    await kv.put(key, JSON.stringify(filtered));
  }
  const recent = await readArray(kv, RECENT_KEY);
  const filteredRecent = recent.filter((m) => !(m["wm-source"] === sourceUrl && normalizePath(new URL(m["wm-target"]).pathname) === targetPath));
  if (filteredRecent.length !== recent.length) {
    await kv.put(RECENT_KEY, JSON.stringify(filteredRecent));
  }
}

async function storeMention(kv, targetPath, mention) {
  const key = "path:" + targetPath;
  const existing = await readArray(kv, key);
  const next = existing.filter((m) => m["wm-source"] !== mention["wm-source"]);
  next.push(mention);
  next.sort((a, b) => String(a.published || "").localeCompare(String(b.published || "")));
  const capped = next.length > MAX_PER_POST ? next.slice(next.length - MAX_PER_POST) : next;
  await kv.put(key, JSON.stringify(capped));

  const recent = await readArray(kv, RECENT_KEY);
  const nextRecent = recent.filter((m) => !(m["wm-source"] === mention["wm-source"] && m["wm-id"] === mention["wm-id"]));
  nextRecent.unshift(mention);
  nextRecent.sort((a, b) => String(b["wm-received"] || b.published || "").localeCompare(String(a["wm-received"] || a.published || "")));
  await kv.put(RECENT_KEY, JSON.stringify(nextRecent.slice(0, MAX_RECENT)));
}

async function readLimitedText(response) {
  if (!response.body) {
    return (await response.text()).slice(0, MAX_SOURCE_BYTES);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  while (bytes < MAX_SOURCE_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    const slice = value.byteLength + bytes > MAX_SOURCE_BYTES
      ? value.subarray(0, MAX_SOURCE_BYTES - bytes)
      : value;
    bytes += slice.byteLength;
    text += decoder.decode(slice, { stream: true });
  }
  try { await reader.cancel(); } catch (_) {}
  return text + decoder.decode();
}

async function handleReceive(request, env) {
  if (!env.WEBMENTIONS) {
    return jsonResponse({ error: "Webmention storage is not configured." }, 503);
  }
  let sourceRaw = "";
  let targetRaw = "";
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    const body = await request.json().catch(() => ({}));
    sourceRaw = String(body.source || "").trim();
    targetRaw = String(body.target || "").trim();
  } else {
    const params = new URLSearchParams(await request.text());
    sourceRaw = String(params.get("source") || "").trim();
    targetRaw = String(params.get("target") || "").trim();
  }

  let sourceUrl;
  let targetUrl;
  try {
    sourceUrl = new URL(sourceRaw);
    targetUrl = new URL(targetRaw);
  } catch (_) {
    return jsonResponse({ error: "Invalid source or target URL." }, 400);
  }
  if ((sourceUrl.protocol !== "https:" && sourceUrl.protocol !== "http:") ||
      (targetUrl.protocol !== "https:" && targetUrl.protocol !== "http:")) {
    return jsonResponse({ error: "Only http and https URLs are supported." }, 400);
  }
  if (sourceUrl.href === targetUrl.href) {
    return jsonResponse({ error: "Source and target URLs must differ." }, 400);
  }

  const requestUrl = new URL(request.url);
  if (normalizeHost(targetUrl.hostname) !== normalizeHost(requestUrl.hostname)) {
    return jsonResponse({ error: "Target URL does not belong to this site." }, 400);
  }

  const targetAssetCheck = await env.ASSETS.fetch(new Request(new URL(targetUrl.pathname, requestUrl.origin).href, { method: "GET" }));
  if (targetAssetCheck.status >= 400) {
    return jsonResponse({ error: "Target URL not found on this site." }, 400);
  }

  const targetPath = normalizePath(targetUrl.pathname);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  let sourceRes;
  try {
    sourceRes = await fetch(sourceUrl.href, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "Accept": "text/html, application/xhtml+xml;q=0.9, */*;q=0.1",
        "User-Agent": "Sumi-Webmention/1.0"
      }
    });
  } catch (_) {
    clearTimeout(timeout);
    return jsonResponse({ error: "Could not fetch source URL." }, 400);
  }
  clearTimeout(timeout);

  if (sourceRes.status === 404 || sourceRes.status === 410) {
    await removeMention(env.WEBMENTIONS, targetPath, sourceUrl.href);
    return jsonResponse({ status: "deleted" }, 200);
  }
  if (!sourceRes.ok) {
    return jsonResponse({ error: "Source URL returned HTTP " + sourceRes.status + "." }, 400);
  }

  const html = await readLimitedText(sourceRes);
  if (!sourceLinksToTarget(html, sourceUrl.href, targetUrl)) {
    return jsonResponse({ error: "Source URL does not contain a link to target URL." }, 400);
  }

  const mention = parseMention(html, sourceUrl.href, targetUrl);
  await storeMention(env.WEBMENTIONS, targetPath, mention);
  return jsonResponse({ status: "accepted", id: mention["wm-id"] }, 202);
}

async function handleFeed(request, env) {
  if (!env.WEBMENTIONS) {
    return jsonResponse({ type: "feed", name: "Webmentions", children: [] }, 200, "application/jf2feed+json; charset=utf-8");
  }
  const url = new URL(request.url);
  const targetParam = url.searchParams.get("target");
  const sinceParam = url.searchParams.get("since");
  const properties = [
    ...url.searchParams.getAll("wm-property[]"),
    ...url.searchParams.getAll("wm-property")
  ].filter(Boolean);

  let items;
  if (targetParam) {
    let targetPath;
    try {
      targetPath = normalizePath(new URL(targetParam).pathname);
    } catch (_) {
      targetPath = normalizePath(targetParam);
    }
    items = await readArray(env.WEBMENTIONS, "path:" + targetPath);
  } else {
    items = await readArray(env.WEBMENTIONS, RECENT_KEY);
  }

  if (sinceParam) {
    const sinceDate = new Date(sinceParam);
    if (!Number.isNaN(sinceDate.getTime())) {
      const sinceMs = sinceDate.getTime();
      items = items.filter((item) => {
        const ts = new Date(item["wm-received"] || item.published || 0).getTime();
        return !Number.isNaN(ts) && ts >= sinceMs;
      });
    }
  }

  if (properties.length > 0) {
    const allowed = new Set(properties);
    items = items.filter((item) => allowed.has(item["wm-property"]));
  }

  return jsonResponse(
    { type: "feed", name: "Webmentions", children: items },
    200,
    "application/jf2feed+json; charset=utf-8",
    { "Cache-Control": "public, max-age=60" }
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/webmention") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
      if (request.method === "POST") return handleReceive(request, env);
      return jsonResponse({ error: "Send a POST request with source and target parameters." }, 405);
    }
    if (url.pathname === "/webmentions.jf2") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
      if (request.method === "GET") return handleFeed(request, env);
      return jsonResponse({ error: "Method not allowed." }, 405);
    }
    return env.ASSETS.fetch(request);
  }
};
"""#
}
