import { withAuthorReplies } from "../syndication/replies-sync.js";
import type { AppContext } from "../core/context.js";
import { getPostByUrlPath } from "../db/posts.js";
import { getSiteSettings } from "../db/site.js";
import { enqueueJob } from "../db/jobs.js";
import { claimAuthAttempt } from "../db/auth.js";
import { clientIp } from "../auth/middleware.js";
import { registerJobHandler } from "../jobs/runner.js";
import { safeHttpUrl, stripHtmlTagsStrict } from "../content/safe-html.js";
import { isSafePublicUrl, readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import {
  deleteWebmentionById,
  deleteWebmentionByPair,
  listAllWebmentions,
  updateWebmentionStatus,
  upsertWebmention,
  type WebmentionKind,
  type WebmentionStatus,
} from "./db.js";

export const VERIFY_WEBMENTION_JOB = "webmention:verify";

function stripTags(html: string): string {
  return stripHtmlTagsStrict(html);
}

function normalizeUrlForCompare(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    const path = u.pathname.endsWith("/") && u.pathname.length > 1 ? u.pathname.slice(0, -1) : u.pathname;
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return raw.trim();
  }
}

export function parseSourceMicroformats(
  html: string,
  targetUrl: string,
  sourceUrl: string
): {
  linksToTarget: boolean;
  kind: WebmentionKind;
  authorName: string | null;
  authorUrl: string | null;
  authorPhoto: string | null;
  contentText: string | null;
} {
  const normalizedTarget = normalizeUrlForCompare(targetUrl);
  let linksToTarget = false;
  let kind: WebmentionKind = "mention";

  const anchorRegex = /<a\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    const tag = match[0];
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!hrefMatch) continue;
    let resolvedHref = hrefMatch[1]!;
    try {
      resolvedHref = new URL(resolvedHref, sourceUrl).toString();
    } catch {
      continue;
    }
    if (normalizeUrlForCompare(resolvedHref) !== normalizedTarget) continue;

    linksToTarget = true;
    const cls = (/\bclass\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? "").toLowerCase();
    if (cls.includes("u-like-of")) kind = "like";
    else if (cls.includes("u-repost-of")) kind = "repost";
    else if (cls.includes("u-in-reply-to")) kind = "reply";
    else if (cls.includes("u-bookmark-of")) kind = "bookmark";
  }

  // Extract basic author info (p-author / h-card)
  let authorName: string | null = null;
  let authorUrl: string | null = null;
  let authorPhoto: string | null = null;

  const authorBlockMatch =
    /<[^>]*class\s*=\s*["'][^"']*(?:p-author|h-card)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span|a|p|header|section)>/i.exec(
      html
    );
  const authorScope = authorBlockMatch ? authorBlockMatch[0] : html;
  const pNameMatch = /<[^>]*class\s*=\s*["'][^"']*\bp-name\b[^"']*["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i.exec(
    authorScope
  );
  if (pNameMatch) {
    authorName = stripTags(pNameMatch[1]!).slice(0, 120) || null;
  }
  const uUrlMatch = /<a\b[^>]*class\s*=\s*["'][^"']*\bu-url\b[^"']*["'][^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(
    authorScope
  );
  if (uUrlMatch) {
    authorUrl = safeHttpUrl(uUrlMatch[1]!, sourceUrl);
  }
  const uPhotoMatch = /<img\b[^>]*class\s*=\s*["'][^"']*\bu-photo\b[^"']*["'][^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(
    authorScope
  );
  if (uPhotoMatch) {
    authorPhoto = safeHttpUrl(uPhotoMatch[1]!, sourceUrl);
  }

  // Extract e-content or p-content text for replies/mentions
  let contentText: string | null = null;
  const contentMatch =
    /<[^>]*class\s*=\s*["'][^"']*\b(?:e-content|p-content)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|p|section|article)>/i.exec(
      html
    );
  if (contentMatch) {
    const cleaned = stripTags(contentMatch[1]!).slice(0, 600);
    if (cleaned) contentText = cleaned;
  }

  if (!authorName) {
    try {
      authorName = new URL(sourceUrl).hostname;
    } catch {
      authorName = null;
    }
  }

  return {
    linksToTarget,
    kind,
    authorName,
    authorUrl: authorUrl ?? sourceUrl,
    authorPhoto,
    contentText: kind === "like" || kind === "repost" ? null : contentText,
  };
}

let inboundRegistered = false;

export function registerInboundWebmentionHooks(): void {
  if (inboundRegistered) return;
  inboundRegistered = true;

  registerJobHandler(VERIFY_WEBMENTION_JOB, async (job, runtime) => {
    const sourceUrl = typeof job.payload.source === "string" ? job.payload.source : "";
    const targetUrl = typeof job.payload.target === "string" ? job.payload.target : "";
    const postId = typeof job.payload.postId === "string" ? job.payload.postId : null;
    if (!sourceUrl || !targetUrl) return;

    const res = await safePublicFetch(
      runtime,
      sourceUrl,
      {
        method: "GET",
        headers: { accept: "text/html, application/xhtml+xml;q=0.9, */*;q=0.1" },
      },
      { timeoutMs: 10_000, maxRedirects: 4 }
    );

    if (res.status === 410 || res.status === 404) {
      await deleteWebmentionByPair(runtime.db, targetUrl, sourceUrl);
      return;
    }
    if (!res.ok) {
      throw new Error(`Could not verify webmention source ${sourceUrl} (${res.status})`);
    }

    const html = await readResponseTextWithLimit(res, 1024 * 1024);
    const parsed = parseSourceMicroformats(html, targetUrl, sourceUrl);
    if (!parsed.linksToTarget) {
      await deleteWebmentionByPair(runtime.db, targetUrl, sourceUrl);
      return;
    }

    // Keep things calm: ignore vanity likes and reposts rather than surfacing them.
    if (parsed.kind === "like" || parsed.kind === "repost") {
      return;
    }

    await upsertWebmention(runtime.db, {
      postId,
      targetUrl,
      sourceUrl,
      kind: parsed.kind,
      authorName: parsed.authorName,
      authorUrl: parsed.authorUrl,
      authorPhoto: parsed.authorPhoto,
      contentText: parsed.contentText,
      status: "approved",
    });
  });
}

export async function handleReceiveWebmention(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  if (!site.features.webmentions) {
    return c.json({ error: "webmentions_disabled" }, 404);
  }

  const ip = clientIp(c);
  const rateKey = `webmention:ip:${ip}`;
  const rate = await claimAuthAttempt(runtime.db, rateKey, 30);
  if (!rate.allowed) {
    return c.json({ error: "rate_limited", message: "Too many webmentions. Try again later." }, 429);
  }

  let source = "";
  let target = "";
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const body = (await c.req.json()) as { source?: string; target?: string };
    source = (body.source ?? "").trim();
    target = (body.target ?? "").trim();
  } else {
    const body = await c.req.parseBody();
    source = typeof body.source === "string" ? body.source.trim() : "";
    target = typeof body.target === "string" ? body.target.trim() : "";
  }

  if (!source || !target) {
    return c.json({ error: "invalid_request", message: "Both source and target URLs are required." }, 400);
  }

  let sourceUrl: URL;
  let targetUrl: URL;
  try {
    sourceUrl = new URL(source);
    targetUrl = new URL(target);
  } catch {
    return c.json({ error: "invalid_url" }, 400);
  }

  if (
    (sourceUrl.protocol !== "http:" && sourceUrl.protocol !== "https:") ||
    (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") ||
    sourceUrl.toString() === targetUrl.toString() ||
    !isSafePublicUrl(sourceUrl.toString())
  ) {
    return c.json({ error: "invalid_url" }, 400);
  }

  const siteHost = new URL(site.url || origin).hostname.toLowerCase();
  if (targetUrl.hostname.toLowerCase() !== siteHost) {
    return c.json({ error: "invalid_target", message: "Target must belong to this site." }, 400);
  }

  const post = await getPostByUrlPath(runtime.db, targetUrl.pathname);
  if (!post || post.status !== "published") {
    return c.json({ error: "target_not_found" }, 400);
  }

  const existingJob = await runtime.db.first<{ id: string }>(
    `SELECT id FROM jobs
     WHERE type = ? AND status IN ('pending', 'running') AND payload_json = ?
     LIMIT 1`,
    [
      VERIFY_WEBMENTION_JOB,
      JSON.stringify({ source: sourceUrl.toString(), target: targetUrl.toString(), postId: post.id }),
    ]
  );
  if (existingJob) {
    return c.json({ accepted: true, jobId: existingJob.id }, 202);
  }

  const job = await enqueueJob(
    runtime.db,
    VERIFY_WEBMENTION_JOB,
    {
      source: sourceUrl.toString(),
      target: targetUrl.toString(),
      postId: post.id,
    },
    { maxAttempts: 3, alarms: runtime.alarms }
  );

  return c.json({ accepted: true, jobId: job.id }, 202);
}

export async function handleListWebmentionsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const statusParam = c.req.query("status");
  const status =
    statusParam === "approved" || statusParam === "pending" || statusParam === "rejected"
      ? (statusParam as WebmentionStatus)
      : undefined;
  const postId = c.req.query("postId")?.trim() || undefined;
  const items = await listAllWebmentions(runtime.db, status, postId);
  return c.json({ items: !status && c.req.query("includeAuthor") === "1" ? await withAuthorReplies(runtime.db, items) : items });
}

export async function handleUpdateWebmentionApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const body = (await c.req.json()) as { status?: WebmentionStatus };
  if (body.status !== "approved" && body.status !== "pending" && body.status !== "rejected") {
    return c.json({ error: "invalid_status" }, 400);
  }
  const updated = await updateWebmentionStatus(runtime.db, id, body.status);
  if (!updated) return c.json({ error: "not_found" }, 404);
  return c.json(updated);
}

export async function handleDeleteWebmentionApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const removed = await deleteWebmentionById(runtime.db, id);
  if (!removed) return c.json({ error: "not_found" }, 404);
  return c.body(null, 204);
}
