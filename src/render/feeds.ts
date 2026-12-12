import type { AppContext } from "../core/context.js";
import type { PostRecord } from "../db/posts.js";
import { effectiveSiteAuthor, getSiteSettings, type SiteSettings } from "../db/site.js";
import { htmlToPlainText } from "../syndication/text.js";
import { inferMimeType } from "../media/dimensions.js";
import { resolveTheme } from "../themes/registry.js";
import { deriveThemeAccentPalette, normalizeHexColor } from "../themes/accent.js";
import { absolutizeHtmlUrls, jsonForHtmlScript } from "../content/safe-html.js";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function absoluteUrl(siteUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = siteUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${base}${cleanPath}`;
}

export function renderRssFeed(
  site: SiteSettings,
  posts: PostRecord[],
  options: {
    title?: string;
    feedPath?: string;
    homePath?: string;
    presentationScriptSrc?: string;
    blogrollPath?: string;
  } = {}
): string {
  const feedTitle = options.title ?? site.title;
  const feedUrl = absoluteUrl(site.url, options.feedPath ?? "/feed.xml");
  const homeUrl = absoluteUrl(site.url, options.homePath ?? "/");
  const scriptSrc = options.presentationScriptSrc ?? "/_sumi/feed.js";

  const items = posts
    .map((post) => {
      const link = absoluteUrl(site.url, post.urlPath);
      const pubDate = new Date(post.publishedAt ?? post.updatedAt).toUTCString();
      const categories = post.categories
        .map((c) => `      <category>${escapeXml(c)}</category>`)
        .join("\n");
      const titleTag = post.title ? `\n      <title>${escapeXml(post.title)}</title>` : "";
      const firstVideo = post.videos[0];
      const enclosureTag = firstVideo
        ? `\n      <enclosure url="${escapeXml(absoluteUrl(site.url, firstVideo.url))}" length="${firstVideo.sizeBytes ?? 0}" type="${escapeXml(firstVideo.contentType ?? inferMimeType(firstVideo.url))}"/>`
        : "";
      const safeHtml = absolutizeHtmlUrls(post.html, site.url).replace(/]]>/g, "]]]]><![CDATA[>");

      return `    <item>${titleTag}
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <pubDate>${pubDate}</pubDate>${enclosureTag}
      <description><![CDATA[${safeHtml}]]></description>
      <content:encoded><![CDATA[${safeHtml}]]></content:encoded>${categories ? `\n${categories}` : ""}
    </item>`;
    })
    .join("\n");

  const presentationTag = scriptSrc
    ? `\n    <script xmlns="http://www.w3.org/1999/xhtml" src="${escapeXml(scriptSrc)}"></script>`
    : "";
  const blogrollUrl = options.blogrollPath ? absoluteUrl(site.url, options.blogrollPath) : null;
  const sourceNamespace = blogrollUrl ? ' xmlns:source="http://source.scripting.com/"' : "";
  const blogrollTag = blogrollUrl ? `\n    <source:blogroll>${escapeXml(blogrollUrl)}</source:blogroll>` : "";

  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom"${sourceNamespace}>
  <channel>
    <title>${escapeXml(feedTitle)}</title>
    <link>${escapeXml(homeUrl)}</link>
    <description>${escapeXml(site.description ?? site.title)}</description>
    <language>${escapeXml(site.lang)}</language>
    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml"/>${blogrollTag}${presentationTag}
${items}
  </channel>
</rss>
`;
}

/**
 * Browser presentation script for RSS feeds (Sumi v2 parity):
 * RSS readers ignore `<script xmlns="http://www.w3.org/1999/xhtml">`, while
 * browsers execute it to turn raw RSS XML into a calm, readable feed preview
 * styled with the site's accent colour and a one-click copy URL button.
 */
export async function serveFeedPresentationScript(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const origin = new URL(c.req.url).origin;
  const site = await getSiteSettings(runtime.db, runtime.config.siteUrl ?? origin);
  const theme = await resolveTheme(runtime.db, site.themeId);
  const accent = normalizeHexColor(theme.manifest.feedAccentColor) ?? normalizeHexColor(site.themeSettings.accentColor) ?? "#9a3b26";
  const palette = deriveThemeAccentPalette(accent)!;

  const js = `(function(){
  function renderStyledFeed() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    if (document.documentElement.nodeName.toLowerCase() !== 'rss') return;
    var channel = document.querySelector('channel');
    if (!channel) return;
    function textOf(parent, sel) {
      var el = parent.querySelector(sel);
      return el ? (el.textContent || '').trim() : '';
    }
    function esc(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }
    var title = textOf(channel, ':scope > title') || 'RSS Feed';
    var link = textOf(channel, ':scope > link') || '/';
    var desc = textOf(channel, ':scope > description');
    var feedUrl = window.location.href;
    var items = Array.prototype.slice.call(channel.querySelectorAll(':scope > item')).map(function(item) {
      var enc = item.getElementsByTagNameNS('http://purl.org/rss/1.0/modules/content/', 'encoded')[0];
      return {
        title: textOf(item, ':scope > title'),
        link: textOf(item, ':scope > link'),
        pubDate: textOf(item, ':scope > pubDate'),
        html: enc ? (enc.textContent || '') : textOf(item, ':scope > description')
      };
    });
    var accent = ${jsonForHtmlScript(palette.light)};
    var darkAccent = ${jsonForHtmlScript(palette.dark)};
    var doc = document.implementation.createHTMLDocument(title);
    var style = doc.createElement('style');
    style.textContent =
      ':root{color-scheme:light dark;--bg:#faf8f4;--surface:#fff;--ink:#1b1814;--muted:#6e665c;--line:rgba(27,24,20,.12);--accent:' + accent + ';}' +
      '@media(prefers-color-scheme:dark){:root{--bg:#141210;--surface:#1c1915;--ink:#eee8de;--muted:#a39a8e;--line:rgba(238,232,222,.14);--accent:' + darkAccent + ';}}' +
      '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;-webkit-font-smoothing:antialiased;}' +
      '.wrap{max-width:680px;margin:0 auto;padding:40px 20px 72px;}' +
      '.banner{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin-bottom:32px;display:flex;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap;}' +
      '.banner p{margin:0;font-size:14px;color:var(--muted);line-height:1.5;flex:1;min-width:220px;}' +
      '.banner strong{color:var(--ink);}' +
      '.btn{appearance:none;border:1px solid var(--line);background:var(--accent);color:var(--bg);font:500 13.5px/1 inherit;padding:9px 14px;border-radius:8px;cursor:pointer;white-space:nowrap;}' +
      'header{margin-bottom:32px;padding-bottom:20px;border-bottom:1px solid var(--line);}' +
      'header h1{margin:0 0 6px;font:600 1.75rem/1.2 Georgia,serif;letter-spacing:-.02em;}' +
      'header a{color:inherit;text-decoration:none;}header p{margin:0;color:var(--muted);}' +
      'article{padding:24px 0;border-bottom:1px solid var(--line);}' +
      'article h2{margin:0 0 6px;font:600 1.25rem/1.3 Georgia,serif;}' +
      'article h2 a{color:var(--ink);text-decoration:none;}article h2 a:hover{color:var(--accent);}' +
      '.date{display:block;font-size:13px;color:var(--muted);margin-bottom:12px;}' +
      '.body img,.body video{max-width:100%;height:auto;border-radius:8px;}' +
      '.body a{color:var(--accent);}';
    doc.head.appendChild(style);
    var wrap = doc.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML =
      '<div class="banner">' +
        '<p><strong>This is a web feed</strong> (RSS). Subscribe by copying the address into your feed reader.</p>' +
        '<button type="button" class="btn" id="sumi-copy-feed">Copy feed URL</button>' +
      '</div>' +
      '<header><h1><a href="' + esc(link) + '">' + esc(title) + '</a></h1>' +
        (desc ? '<p>' + esc(desc) + '</p>' : '') +
      '</header>' +
      (items.length === 0
        ? '<p style="color:var(--muted)">No posts published yet.</p>'
        : items.map(function(it) {
            var d = it.pubDate ? new Date(it.pubDate) : null;
            var dateStr = d && !isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
            return '<article>' +
              (it.title ? '<h2><a href="' + esc(it.link) + '">' + esc(it.title) + '</a></h2>' : '') +
              '<a class="date" href="' + esc(it.link) + '">' + esc(dateStr || it.link) + '</a>' +
              '<div class="body">' + it.html + '</div>' +
            '</article>';
          }).join(''));
    doc.body.appendChild(wrap);
    var imported = document.importNode(doc.documentElement, true);
    document.replaceChild(imported, document.documentElement);
    var copyBtn = document.getElementById('sumi-copy-feed');
    if (copyBtn) {
      copyBtn.addEventListener('click', function() {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(feedUrl).then(function() { copyBtn.textContent = 'Copied!'; });
        }
      });
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderStyledFeed);
  } else {
    renderStyledFeed();
  }
})();`;

  return new Response(js, {
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

export function renderJsonFeed(
  site: SiteSettings,
  posts: PostRecord[],
  options: { title?: string; feedPath?: string; homePath?: string } = {}
): Record<string, unknown> {
  return {
    version: "https://jsonfeed.org/version/1.1",
    title: options.title ?? site.title,
    home_page_url: absoluteUrl(site.url, options.homePath ?? "/"),
    feed_url: absoluteUrl(site.url, options.feedPath ?? "/feed.json"),
    description: site.description ?? undefined,
    language: site.lang,
    authors: [{ name: effectiveSiteAuthor(site), url: site.url, avatar: site.avatar ?? undefined }],
    items: posts.map((post) => {
      const url = absoluteUrl(site.url, post.urlPath);
      return {
        id: url,
        url,
        title: post.title ?? undefined,
        content_html: absolutizeHtmlUrls(post.html, site.url),
        content_text: htmlToPlainText(post.html),
        date_published: post.publishedAt ?? post.updatedAt,
        date_modified: post.updatedAt,
        tags: post.categories.length > 0 ? post.categories : undefined,
        image: post.photos[0]?.url ? absoluteUrl(site.url, post.photos[0].url) : (post.poster ? absoluteUrl(site.url, post.poster) : undefined),
        attachments: post.videos.length > 0
          ? post.videos.map((v) => ({
              url: absoluteUrl(site.url, v.url),
              mime_type: v.contentType ?? inferMimeType(v.url),
              ...(v.alt ? { title: v.alt } : {}),
              ...(v.sizeBytes !== undefined ? { size_in_bytes: v.sizeBytes } : {}),
            }))
          : undefined,
      };
    }),
  };
}
