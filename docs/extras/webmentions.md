# Webmentions

Webmentions let websites send and receive replies directly without a shared social network. Sumi can send outgoing webmentions automatically when you reply to another site, and receive incoming ones either through a bundled Cloudflare Worker or an external receiver such as Webmention.io.

## Receiving webmentions on Cloudflare Workers

If your site deploys to Cloudflare Workers, Sumi can bundle a self-hosted webmention receiver directly into your Worker and create its KV namespace automatically on deploy. Enable it in `sumi.json`:

```json
{
  "comments": true,
  "webmentions": {
    "provider": "cloudflare-workers"
  }
}
```

On the next `./sumi publish`, Sumi creates or reuses a `<projectName>-webmentions` KV namespace in your Cloudflare account and exposes `POST /webmention` and `GET /webmentions.jf2` alongside your static site. Every page emits the standard `<link rel="webmention">` and JF2 feed links automatically, and the default theme displays incoming replies in the comments section.

> **Note:** Your `CLOUDFLARE_API_TOKEN` needs both Workers Scripts edit and Workers KV Storage edit permissions when Cloudflare Workers webmentions are enabled.

## Receiving webmentions with Webmention.io or another endpoint

Static-only hosts such as GitHub Pages, GitLab Pages and Netlify cannot handle incoming `POST` requests directly. Point `webmentions.endpoint` at Webmention.io or any other W3C Webmention receiver instead:

```json
{
  "comments": true,
  "webmentions": {
    "endpoint": "https://webmention.io/example.com/webmention"
  }
}
```

When the endpoint belongs to `webmention.io`, Sumi derives the public JF2 feed URL automatically so the default theme and readers can display incoming replies. For a custom receiver, set `webmentions.feedUrl` to its JF2 feed URL (use `{target}` as a placeholder if the endpoint expects the target URL in a specific position).

## Turning comments off

Set `"comments": false` in `sumi.json` to hide the comments section in the default theme and suppress webmention `<link>` tags and the bundled Cloudflare Worker receiver:

```json
{
  "comments": false
}
```

## Sending outgoing webmentions

Sumi sends webmentions during `./sumi syndicate` and `./sumi publish` in two ways:

- Replies in `content/replies/*.md` with `syndicate: [webmention]` (or no social `syndicate` targets) and an `in_reply_to` URL in frontmatter. Sumi builds each file to an unlisted `/replies/<slug>/` page with microformats2 markup (`h-entry`, `u-in-reply-to`, `p-author h-card`) without adding it to your homepage, feeds or sitemap, then sends the webmention once deployed. Social-only replies in `content/replies/` (targeting Mastodon, Pixelfed or Bluesky) stay private and are never built as HTML pages.
- Regular posts in `content/posts/` that include `in_reply_to` in their frontmatter.

A webmention reply file in `content/replies/` looks like this:

```markdown
---
date: 2026-12-02T09:00:00Z
syndicate:
  - webmention
in_reply_to:
  url: https://other.example/2026/12/hello/
  title: Hello from another blog
---

Really enjoyed reading this post.
```

After Sumi delivers the webmention, it records the result under `webmention:` in the file's frontmatter so future runs do not send duplicates.
