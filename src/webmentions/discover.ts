import { decodeHTML } from "entities";
import type { SumiRuntime } from "../ports/index.js";
import { getPostById } from "../db/posts.js";
import { getSiteSettings } from "../db/site.js";
import { enqueueJob } from "../db/jobs.js";
import { registerJobHandler, registerPostPublishedHook } from "../jobs/runner.js";
import { canonicalPostUrl } from "../syndication/text.js";
import { isSafePublicUrl, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";

export const SEND_WEBMENTIONS_JOB = "webmention:send";

export function extractExternalLinks(html: string, siteUrl: string): string[] {
  let siteHost = "";
  try {
    siteHost = new URL(siteUrl).hostname.toLowerCase();
  } catch {
    siteHost = "";
  }
  const links = new Set<string>();
  const regex = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const raw = decodeHTML(match[1]!);
    if (!/^https?:\/\//i.test(raw)) continue;
    try {
      const parsed = new URL(raw);
      if (siteHost && parsed.hostname.toLowerCase() === siteHost) continue;
      links.add(parsed.toString());
    } catch {
      // ignore invalid URLs
    }
  }
  return Array.from(links);
}

export function parseLinkHeaderWebmention(header: string | null, baseUrl: string): string | null {
  if (!header) return null;
  const parts = header.split(",");
  for (const part of parts) {
    const urlMatch = /<([^>]+)>/.exec(part);
    const relMatch = /;\s*rel\s*=\s*"?([^";]+)"?/i.exec(part);
    if (!urlMatch || !relMatch) continue;
    const rels = relMatch[1]!.toLowerCase().split(/\s+/);
    if (rels.includes("webmention")) {
      try {
        return new URL(urlMatch[1]!, baseUrl).toString();
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function parseHtmlWebmentionEndpoint(html: string, baseUrl: string): string | null {
  const tagRegex = /<(?:link|a)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    const tag = match[0];
    const relMatch = /\brel\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!relMatch) continue;
    const rels = relMatch[1]!.toLowerCase().split(/\s+/);
    if (!rels.includes("webmention")) continue;
    const hrefMatch = /\bhref\s*=\s*["']([^"']*)["']/i.exec(tag);
    if (!hrefMatch) continue;
    try {
      return new URL(decodeHTML(hrefMatch[1]!), baseUrl).toString();
    } catch {
      return null;
    }
  }
  return null;
}

export async function discoverWebmentionEndpoint(
  runtime: SumiRuntime,
  targetUrl: string
): Promise<string | null> {
  if (!isSafePublicUrl(targetUrl)) return null;
  const res = await safePublicFetch(
    runtime,
    targetUrl,
    {
      method: "GET",
      headers: { accept: "text/html, application/xhtml+xml;q=0.9, */*;q=0.1" },
    },
    { timeoutMs: 10_000, maxRedirects: 4 }
  );
  if (!res.ok) return null;
  // Relative endpoints resolve against the page actually served, after any redirects
  const pageUrl = res.url || targetUrl;

  const fromHeader = parseLinkHeaderWebmention(res.headers.get("link"), pageUrl);
  if (fromHeader) return isSafePublicUrl(fromHeader) ? fromHeader : null;

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
    return null;
  }

  const html = await readResponseTextWithLimit(res, 1024 * 1024);
  const endpoint = parseHtmlWebmentionEndpoint(html, pageUrl);
  return endpoint && isSafePublicUrl(endpoint) ? endpoint : null;
}

export async function sendWebmention(
  runtime: SumiRuntime,
  sourceUrl: string,
  targetUrl: string
): Promise<{ sent: boolean; endpoint?: string; status?: number }> {
  const endpoint = await discoverWebmentionEndpoint(runtime, targetUrl);
  if (!endpoint || !isSafePublicUrl(endpoint)) return { sent: false };

  const body = new URLSearchParams({ source: sourceUrl, target: targetUrl });
  const res = await safePublicFetch(
    runtime,
    endpoint,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    },
    { timeoutMs: 10_000, maxRedirects: 2 }
  );
  return { sent: res.ok || res.status === 202, endpoint, status: res.status };
}

let outboundRegistered = false;

export function registerOutboundWebmentionHooks(): void {
  if (outboundRegistered) return;
  outboundRegistered = true;

  registerPostPublishedHook(async (post, runtime) => {
    if (post.status !== "published") return;
    if (post.kind === "reply" && post.meta.privateReply === true) return;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    const explicitWebmention =
      Array.isArray(post.meta.syndicateTo) && post.meta.syndicateTo.includes("webmention");
    if (!site.features.webmentions && !explicitWebmention) return;

    const targetSet = new Set(extractExternalLinks(post.html, site.url));
    if (post.inReplyTo && /^https?:\/\//i.test(post.inReplyTo)) {
      targetSet.add(post.inReplyTo);
    }
    const targets = Array.from(targetSet);
    if (targets.length === 0) return;

    await enqueueJob(
      runtime.db,
      SEND_WEBMENTIONS_JOB,
      { postId: post.id, targets },
      { maxAttempts: 3, alarms: runtime.alarms }
    );
  });

  registerJobHandler(SEND_WEBMENTIONS_JOB, async (job, runtime) => {
    const postId = typeof job.payload.postId === "string" ? job.payload.postId : "";
    const targets = Array.isArray(job.payload.targets) ? job.payload.targets.map(String) : [];
    if (!postId || targets.length === 0) return;
    const post = await getPostById(runtime.db, postId);
    if (!post) return;
    const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? "");
    const sourceUrl = canonicalPostUrl(site.url, post.urlPath);

    for (const target of targets) {
      try {
        await sendWebmention(runtime, sourceUrl, target);
      } catch {
        // One unreachable target should not block other webmentions
      }
    }
  });
}
