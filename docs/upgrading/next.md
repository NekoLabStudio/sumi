# Sumi 3.0.0

Sumi v3 is a full rewrite of Sumi as a TypeScript personal publishing backend running on both Cloudflare Workers (SQLite Durable Object + R2) and a self-hosted single binary or Docker container.

## Highlights

- Instant publishing for articles, notes, pages, photos, videos and scheduled posts with zero Git or CI build loops.
- Built-in web admin at `/admin` powered by Sumi Drive, with passkeys, username/password + TOTP 2FA and emergency CLI/Cloudflare recovery.
- Built-in Editorial and Minimal LiquidJS themes plus custom theme uploads, styled browser RSS feeds and JSON Feed.
- Structured Lists and unlisted Wishlists with visitor gift reservations, One/Multiple/Unlimited quantities and surprise-preserving reveal dates.
- Native opt-in Fediverse (ActivityPub via Fedify), embedded single-user Bluesky ATProto PDS, bidirectional Webmentions and DB-backed OAuth cross-posting (Mastodon, Pixelfed, Bluesky, Flickr, Buffer).
- One-step v2 site importer (`sumi import` or web admin) and portable Markdown ZIP export.

## Upgrading from v2

Sumi v2 sites do not upgrade in place because v3 replaces static Git builds with a live backend. Start a fresh v3 site (on Cloudflare Workers or self-hosted) and import your existing v2 site folder using the [Migrating from Sumi v2](../extras/migrating-from-v2.md) guide.
