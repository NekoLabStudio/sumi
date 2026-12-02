# Unreleased

<!-- unreleased-intro-start (support/prepare-release.sh drops this block at release) -->
The notes for the next release: everything below is in `main` and ships
together when the version is tagged.
<!-- unreleased-intro-end -->

## Collections and wishlist reservations

Sumi now supports declarative `collections` in `sumi.json` backed by `content/collections/<name>/*.md`, with configurable `list` and `grid` layouts, grouping, sorting, typed fields and `public` or `unlisted` visibility. Sites hosted on Cloudflare Workers can also enable item reservations with automatic KV and Turnstile provisioning. See [Collections](../extras/collections.md) for details.

## Webmentions and comments configuration

Sumi now supports sending and receiving W3C Webmentions, plus a top-level `comments` boolean in `sumi.json` to control whether the default theme renders the comments section. Sites hosted on Cloudflare Workers can enable `"webmentions": { "provider": "cloudflare-workers" }` to deploy a self-hosted receiver and KV namespace automatically; static-only hosts can point `"webmentions": { "endpoint": "..." }` at Webmention.io or another receiver. See [Webmentions](../extras/webmentions.md) for details.

## Remote ActivityPub URLs for Mastodon replies

Mastodon replies in `content/replies/` now accept `in_reply_to.url` without an `in_reply_to.id`, resolving remote Mastodon or ActivityPub post URLs via your instance's search API before replying. Make sure your Mastodon token includes the `read:search` scope if you use remote replies.
