import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Bundles the composable Cloudflare Worker deployed alongside a Sumi site on
/// Cloudflare Workers, automatically provisioning KV namespaces for enabled
/// capabilities (Webmentions and/or Collection reservations).
public enum CloudflareSiteWorker {
    public static let webmentionsKVBindingName = "WEBMENTIONS"
    public static let collectionsKVBindingName = "COLLECTIONS"
    public static let webmentionsRoutes = ["/webmention", "/webmentions.jf2"]
    public static let collectionsRoutes = ["/_sumi/collections/*"]
    public static let markdownRoutes = [
        "/*",
        "!/media/*",
        "!/assets/*",
        "!/_sumi/assets/*",
        "!/*.css",
        "!/*.js",
        "!/*.mjs",
        "!/*.png",
        "!/*.jpg",
        "!/*.jpeg",
        "!/*.gif",
        "!/*.webp",
        "!/*.avif",
        "!/*.svg",
        "!/*.ico",
        "!/*.mp4",
        "!/*.webm",
        "!/*.woff",
        "!/*.woff2",
        "!/*.xml",
        "!/*.json"
    ]

    public static func webmentionsKVTitle(for scriptName: String) -> String {
        "\(scriptName)-webmentions"
    }

    public static func collectionsKVTitle(for scriptName: String) -> String {
        "\(scriptName)-collections"
    }

    public static func ensureKVNamespace(
        accountID: String,
        apiToken: String,
        title: String,
        featureDescription: String,
        http: @escaping HTTPClient,
        log: (String) -> Void
    ) async throws -> String {
        let encodedAccount = pathSegment(accountID)

        var page = 1
        while page <= 20 {
            let listURL = "https://api.cloudflare.com/client/v4/accounts/\(encodedAccount)/storage/kv/namespaces?per_page=100&page=\(page)"
            let request = makeRequest(url: listURL, method: "GET", bearerToken: apiToken)
            let response = try await http(request)
            if response.statusCode == 401 || response.statusCode == 403 {
                throw SumiError.io("Cloudflare Workers \(featureDescription) require Workers KV Storage edit permission on CLOUDFLARE_API_TOKEN.")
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
            throw SumiError.io("Cloudflare Workers \(featureDescription) require Workers KV Storage edit permission on CLOUDFLARE_API_TOKEN.")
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

    /// Composable Cloudflare Worker serving static assets alongside W3C Webmention
    /// endpoints (`/webmention`, `/webmentions.jf2`) and collection reservation
    /// endpoints (`/_sumi/collections/:name/...`).
    public static let script: String = #"""
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_PER_POST = 200;
const MAX_RECENT = 100;
const RECENT_KEY = "recent:index";

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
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
    .replace(/<\/?(?:a|abbr|b|bdi|bdo|cite|code|data|del|dfn|em|font|i|ins|kbd|label|mark|q|s|samp|small|span|strong|sub|sup|time|u|var|wbr)\b[^>]*>/gi, "")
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

function bytesToHex(bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function generateCancelToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function sha256Hex(value) {
  const data = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

function constantTimeEqual(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function allowedCollections(env) {
  const raw = String(env.SUMI_COLLECTIONS_ALLOWED || "").trim();
  if (!raw) return null;
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

function collectionLimits(env) {
  const raw = String(env.SUMI_COLLECTIONS_LIMITS || "").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function resolveItemLimit(collectionName, slug, bodyQuantity, env) {
  const limits = collectionLimits(env);
  const colLimits = limits && limits[collectionName];
  if (colLimits && typeof colLimits === "object" && Object.prototype.hasOwnProperty.call(colLimits, slug)) {
    const configured = Number(colLimits[slug]);
    if (Number.isFinite(configured)) {
      return configured <= 0 ? 0 : Math.floor(configured);
    }
  }
  if (bodyQuantity !== undefined && bodyQuantity !== null && bodyQuantity !== "") {
    if (String(bodyQuantity).trim().toLowerCase() === "unlimited") return 0;
    const hinted = Number(bodyQuantity);
    if (Number.isFinite(hinted)) {
      return hinted <= 0 ? 0 : Math.floor(hinted);
    }
  }
  return 1;
}

function normalizeEntries(rawEntry) {
  if (!rawEntry) return [];
  if (Array.isArray(rawEntry)) return rawEntry.filter((item) => item && typeof item === "object");
  if (typeof rawEntry === "object") return [rawEntry];
  return [];
}

function isValidCollectionName(name, env) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  const allowed = allowedCollections(env);
  return !allowed || allowed.has(name);
}

function isValidItemSlug(slug) {
  return typeof slug === "string" && slug.length > 0 && slug.length <= 160 && /^[A-Za-z0-9._-]+$/.test(slug);
}

function parseRevealDate(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed + "T00:00:00Z");
    return Number.isNaN(ms) ? null : trimmed;
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function isRevealed(record, nowMs = Date.now()) {
  if (!record || !record.revealAt) return true;
  const raw = String(record.revealAt).trim();
  if (!raw) return true;
  const revealMs = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? Date.parse(raw + "T00:00:00Z")
    : Date.parse(raw);
  if (Number.isNaN(revealMs)) return true;
  return nowMs >= revealMs;
}

async function readCollectionRecords(kv, name) {
  const raw = await kv.get("col:" + name);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
  } catch (_) {
    return {};
  }
}

async function writeCollectionRecords(kv, name, records) {
  await kv.put("col:" + name, JSON.stringify(records));
}

function requireOwnerAuth(request, env) {
  const expected = String(env.SUMI_COLLECTIONS_OWNER_TOKEN || "").trim();
  if (!expected) {
    return jsonResponse({ error: "Owner authentication is not configured." }, 503);
  }
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match || !constantTimeEqual(match[1].trim(), expected)) {
    return jsonResponse({ error: "Unauthorised." }, 401);
  }
  return null;
}

const RESERVE_RATE_LIMIT_MAX = 10;
const RESERVE_RATE_LIMIT_TTL_SECONDS = 600;

function isAllowedOrigin(request, url) {
  const origin = (request.headers.get("Origin") || "").trim();
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return normalizeHost(parsed.hostname) === normalizeHost(url.hostname);
  } catch (_) {
    return false;
  }
}

async function checkReserveRateLimit(kv, request) {
  const ip = (request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "")
    .split(",")[0]
    .trim();
  if (!ip) return true;
  const key = "rl:reserve:" + (await sha256Hex(ip));
  const raw = await kv.get(key);
  const count = raw ? parseInt(raw, 10) : 0;
  if (Number.isFinite(count) && count >= RESERVE_RATE_LIMIT_MAX) {
    return false;
  }
  await kv.put(key, String((Number.isFinite(count) ? count : 0) + 1), {
    expirationTtl: RESERVE_RATE_LIMIT_TTL_SECONDS
  });
  return true;
}

async function handleCollectionRequest(request, env, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (!env.COLLECTIONS) {
    return jsonResponse({ error: "Collection storage is not configured." }, 503);
  }

  const prefix = "/_sumi/collections/";
  const rest = url.pathname.slice(prefix.length).replace(/\/+$/, "");
  const segments = rest.split("/").map((segment) => {
    try { return decodeURIComponent(segment); } catch (_) { return segment; }
  });
  const name = segments[0] || "";
  if (!isValidCollectionName(name, env)) {
    return jsonResponse({ error: "Collection not found." }, 404);
  }

  if (segments.length === 2 && segments[1] === "state" && request.method === "GET") {
    const records = await readCollectionRecords(env.COLLECTIONS, name);
    const nowMs = Date.now();
    const items = {};
    for (const [slug, rawEntry] of Object.entries(records)) {
      const entries = normalizeEntries(rawEntry);
      if (entries.length === 0) continue;
      const limit = resolveItemLimit(name, slug, undefined, env);
      const isFull = limit > 0 && entries.length >= limit;
      const hidden = isFull && entries.every((entry) => Boolean(entry.revealAt) && isRevealed(entry, nowMs));
      items[slug] = { reserved: isFull, count: entries.length, limit, hidden };
    }
    return jsonResponse(
      { items },
      200,
      "application/json; charset=utf-8",
      { "Cache-Control": "no-store" }
    );
  }

  if (segments.length === 2 && segments[1] === "reserve" && request.method === "POST") {
    if (!isAllowedOrigin(request, url)) {
      return jsonResponse({ error: "Cross-origin reservations are not allowed." }, 403);
    }
    const ct = (request.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("application/json")) {
      return jsonResponse({ error: "Expected application/json request." }, 415);
    }
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "Invalid JSON body." }, 400);
    }
    if (String(body.website || "").trim()) {
      return jsonResponse({ error: "Could not reserve this item." }, 400);
    }
    const allowed = await checkReserveRateLimit(env.COLLECTIONS, request);
    if (!allowed) {
      return jsonResponse({ error: "Too many reservation attempts. Please try again later." }, 429);
    }
    const slug = String(body.slug || "").trim();
    const reserverName = String(body.name || "").trim();
    const email = String(body.email || "").trim();
    const revealAt = parseRevealDate(body.revealAt);
    if (!isValidItemSlug(slug)) {
      return jsonResponse({ error: "Invalid item identifier." }, 400);
    }
    if (!reserverName || reserverName.length > 120) {
      return jsonResponse({ error: "Please provide a name." }, 400);
    }
    if (email.length > 200) {
      return jsonResponse({ error: "Email address is too long." }, 400);
    }
    if (revealAt === null) {
      return jsonResponse({ error: "Invalid reveal date." }, 400);
    }

    const records = await readCollectionRecords(env.COLLECTIONS, name);
    const entries = normalizeEntries(records[slug]);
    const limit = resolveItemLimit(name, slug, body.quantity, env);
    if (limit > 0 && entries.length >= limit) {
      return jsonResponse({ error: "This item has already been reserved." }, 409);
    }
    const cancelToken = generateCancelToken();
    const cancelTokenHash = await sha256Hex(cancelToken);
    const entry = {
      id: generateCancelToken().slice(0, 16),
      reservedAt: new Date().toISOString(),
      name: reserverName,
      cancelTokenHash
    };
    if (email) entry.email = email;
    if (revealAt) entry.revealAt = revealAt;
    entries.push(entry);
    records[slug] = entries;
    await writeCollectionRecords(env.COLLECTIONS, name, records);
    const nowMs = Date.now();
    const isFull = limit > 0 && entries.length >= limit;
    const hidden = isFull && entries.every((item) => Boolean(item.revealAt) && isRevealed(item, nowMs));
    return jsonResponse(
      { ok: true, slug, cancelToken, count: entries.length, limit, reserved: isFull, hidden },
      201,
      "application/json; charset=utf-8",
      { "Cache-Control": "no-store" }
    );
  }

  if (segments.length === 2 && segments[1] === "unreserve" && request.method === "POST") {
    if (!isAllowedOrigin(request, url)) {
      return jsonResponse({ error: "Cross-origin requests are not allowed." }, 403);
    }
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "Invalid JSON body." }, 400);
    }
    const slug = String(body.slug || "").trim();
    const cancelToken = String(body.cancelToken || "").trim();
    if (!isValidItemSlug(slug) || !cancelToken) {
      return jsonResponse({ error: "Invalid unreserve request." }, 400);
    }
    const records = await readCollectionRecords(env.COLLECTIONS, name);
    const entries = normalizeEntries(records[slug]);
    const limit = resolveItemLimit(name, slug, undefined, env);
    if (entries.length === 0) {
      return jsonResponse({ ok: true, count: 0, limit, reserved: false }, 200, "application/json; charset=utf-8", { "Cache-Control": "no-store" });
    }
    const candidateHash = await sha256Hex(cancelToken);
    const matchIndex = entries.findIndex((item) => constantTimeEqual(candidateHash, item.cancelTokenHash || ""));
    if (matchIndex === -1) {
      return jsonResponse({ error: "Invalid cancellation token." }, 403);
    }
    entries.splice(matchIndex, 1);
    if (entries.length === 0) {
      delete records[slug];
    } else {
      records[slug] = entries;
    }
    await writeCollectionRecords(env.COLLECTIONS, name, records);
    return jsonResponse(
      { ok: true, count: entries.length, limit, reserved: limit > 0 && entries.length >= limit },
      200,
      "application/json; charset=utf-8",
      { "Cache-Control": "no-store" }
    );
  }

  if (segments.length === 2 && segments[1] === "reservations" && request.method === "GET") {
    const authError = requireOwnerAuth(request, env);
    if (authError) return authError;
    const records = await readCollectionRecords(env.COLLECTIONS, name);
    const nowMs = Date.now();
    const revealed = {};
    for (const [slug, rawEntry] of Object.entries(records)) {
      const entries = normalizeEntries(rawEntry);
      const visible = [];
      for (const record of entries) {
        if (!isRevealed(record, nowMs)) continue;
        const item = {
          id: record.id || "",
          name: record.name || "",
          reservedAt: record.reservedAt || ""
        };
        if (record.email) item.email = record.email;
        if (record.revealAt) item.revealAt = record.revealAt;
        visible.push(item);
      }
      if (visible.length > 0) {
        revealed[slug] = visible;
      }
    }
    return jsonResponse({ reservations: revealed }, 200, "application/json; charset=utf-8", { "Cache-Control": "no-store" });
  }

  if (segments.length === 4 && segments[1] === "reservations" && segments[3] === "status" && request.method === "GET") {
    const authError = requireOwnerAuth(request, env);
    if (authError) return authError;
    const slug = segments[2] || "";
    if (!isValidItemSlug(slug)) {
      return jsonResponse({ error: "Invalid item identifier." }, 400);
    }
    const records = await readCollectionRecords(env.COLLECTIONS, name);
    const count = normalizeEntries(records[slug]).length;
    return jsonResponse({ reserved: count > 0, count }, 200, "application/json; charset=utf-8", { "Cache-Control": "no-store" });
  }

  if (segments.length === 3 && segments[1] === "reservations" && request.method === "DELETE") {
    const authError = requireOwnerAuth(request, env);
    if (authError) return authError;
    const slug = segments[2] || "";
    if (!isValidItemSlug(slug)) {
      return jsonResponse({ error: "Invalid item identifier." }, 400);
    }
    const targetId = (url.searchParams.get("id") || "").trim();
    const records = await readCollectionRecords(env.COLLECTIONS, name);
    const entries = normalizeEntries(records[slug]);
    let deleted = false;
    if (entries.length > 0) {
      if (targetId) {
        const remaining = entries.filter((item) => item.id !== targetId);
        deleted = remaining.length !== entries.length;
        if (remaining.length === 0) {
          delete records[slug];
        } else {
          records[slug] = remaining;
        }
      } else {
        delete records[slug];
        deleted = true;
      }
      if (deleted) {
        await writeCollectionRecords(env.COLLECTIONS, name, records);
      }
    }
    return jsonResponse({ ok: true, deleted }, 200, "application/json; charset=utf-8", { "Cache-Control": "no-store" });
  }

  return jsonResponse({ error: "Not found." }, 404);
}

function acceptsMarkdown(acceptHeader) {
  if (!acceptHeader) return false;
  const entries = String(acceptHeader).split(",");
  for (const rawEntry of entries) {
    const parts = rawEntry.split(";").map((part) => part.trim()).filter(Boolean);
    if (parts.length === 0) continue;
    const mediaType = parts[0].toLowerCase();
    if (mediaType !== "text/markdown" && mediaType !== "text/x-markdown") continue;
    let q = 1;
    for (let i = 1; i < parts.length; i++) {
      const match = parts[i].match(/^q\s*=\s*([0-9.]+)$/i);
      if (match) {
        const parsed = Number(match[1]);
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

function markdownAssetPath(pathname) {
  const path = String(pathname || "/");
  if (path === "/" || path === "") return "/index.md";
  const withoutTrailing = path.replace(/\/+$/, "");
  if (!withoutTrailing) return "/index.md";
  const lower = withoutTrailing.toLowerCase();
  if (lower.endsWith(".md")) return null;
  if (lower.endsWith(".html")) return withoutTrailing.slice(0, -5) + ".md";
  if (lower.endsWith(".htm")) return withoutTrailing.slice(0, -4) + ".md";
  const lastSegment = withoutTrailing.split("/").pop() || "";
  if (lastSegment.includes(".")) return null;
  return `${withoutTrailing}.md`;
}

function withHeaders(response, extraHeaders) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (key.toLowerCase() === "vary") {
      const existing = headers.get("Vary");
      if (!existing) {
        headers.set("Vary", value);
      } else if (!existing.toLowerCase().split(",").map((s) => s.trim()).includes(value.toLowerCase())) {
        headers.set("Vary", `${existing}, ${value}`);
      }
    } else {
      headers.set(key, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/webmention" && env.WEBMENTIONS) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
      if (request.method === "POST") return handleReceive(request, env);
      return jsonResponse({ error: "Send a POST request with source and target parameters." }, 405);
    }
    if (url.pathname === "/webmentions.jf2" && env.WEBMENTIONS) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
      if (request.method === "GET") return handleFeed(request, env);
      return jsonResponse({ error: "Method not allowed." }, 405);
    }
    if (url.pathname.startsWith("/_sumi/collections/") && env.COLLECTIONS) {
      return handleCollectionRequest(request, env, url);
    }
    if (url.pathname.toLowerCase().endsWith(".md")) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
      const mdResponse = await env.ASSETS.fetch(request);
      if (mdResponse.status === 200) {
        return withHeaders(mdResponse, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Access-Control-Allow-Origin": "*"
        });
      }
      return mdResponse;
    }
    if ((request.method === "GET" || request.method === "HEAD") && acceptsMarkdown(request.headers.get("Accept"))) {
      const mdPath = markdownAssetPath(url.pathname);
      if (mdPath) {
        const mdUrl = new URL(mdPath, url);
        const mdRequest = new Request(mdUrl.toString(), { method: request.method, headers: request.headers });
        const mdResponse = await env.ASSETS.fetch(mdRequest);
        if (mdResponse.status === 200) {
          return withHeaders(mdResponse, {
            "Content-Type": "text/markdown; charset=utf-8",
            "Vary": "Accept",
            "Access-Control-Allow-Origin": "*"
          });
        }
      }
    }
    const response = await env.ASSETS.fetch(request);
    const contentType = response.headers.get("Content-Type") || "";
    if (contentType.toLowerCase().startsWith("text/html")) {
      return withHeaders(response, { "Vary": "Accept" });
    }
    return response;
  }
};
"""#
}
