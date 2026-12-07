# Sumi

Sumi is a personal publishing engine for indie websites. It runs the same TypeScript core on **Cloudflare Workers** (a single SQLite Durable Object plus R2, fitting inside the free tier) or as a **self-hosted binary or Docker container** on macOS and Linux.

## What Sumi includes

- **Calm built-in admin (`/admin`):** Write articles, short notes, static pages and scheduled posts in Markdown with drag-and-drop photo/video uploads, categories, Lists and Sumi Drive transitions.
- **Themes and feeds:** Eight built-in LiquidJS themes (Editorial, Minimal, Broadsheet, Folio, Notebook, Terminal, Nocturne and Zine), custom theme uploads and GitHub theme sync, styled browser RSS (`/feed.xml`), JSON Feed (`/feed.json`), sitemaps and portable Markdown ZIP exports.
- **Lists and wishlists:** Structured public or unlisted collections with gift reservations, One/Multiple/Unlimited quantities and surprise-preserving reveal dates.
- **Native social web:** Opt-in Fediverse support (ActivityPub via Fedify), an embedded single-user Bluesky ATProto PDS (OAuth 2.1, firehose, CAR backup and account migration), bidirectional Webmentions and DB-backed cross-posting (Mastodon, Pixelfed, Bluesky, Flickr and Buffer).
- **Composable security:** Passkeys, username/password with optional TOTP 2FA and recovery codes, IndieAuth + Micropub for apps like Inkstead, plus emergency CLI and Cloudflare recovery.

## Quick start

### Self-hosted binary

Install the standalone binary on macOS (Apple Silicon) or Linux (`x86_64` or `arm64`):

```bash
curl -fsSL https://oss.nekolab.studio/sumi/install.sh | sh
sumi serve --data-dir ./data --site-url https://example.com
```

### Docker

```bash
docker run -d --name sumi --restart unless-stopped \
  -p 3000:3000 -v sumi-data:/data \
  -e SITE_URL=https://example.com \
  ghcr.io/nekolabstudio/sumi:latest
```

### Cloudflare Workers

```bash
npm install
npm run deploy
```

Or use **Create Website -> Host on Cloudflare (Free Tier)** inside the Inkstead app for guided one-tap setup.

## Documentation

Full guides live in `docs/` and publish to [oss.nekolab.studio/sumi](https://oss.nekolab.studio/sumi/):

- [Getting started](docs/start/getting-started.md)
- [Writing posts and pages](docs/start/writing-posts.md)
- [Lists and wishlists](docs/start/lists.md)
- [Themes and appearance](docs/start/themes.md)
- [Commands](docs/start/commands.md)
- [Hosting on Cloudflare Workers](docs/deployment/cloudflare-workers.md)
- [Self-hosting](docs/self-hosting.md)
- [Fediverse (ActivityPub)](docs/social/fediverse.md)
- [Bluesky (ATProto PDS)](docs/social/bluesky.md)
- [Cross-posting and Webmentions](docs/social/syndication.md)
- [Security, sign-in and recovery](docs/extras/security.md)
- [Migrating from Sumi v2](docs/extras/migrating-from-v2.md)

## Development

```bash
npm ci
npm run typecheck
npm test              # Cloudflare Workers + Standalone Node + browser runtime tests
npm run build:node    # Node CLI build
npm run build:bundle  # Cloudflare Worker bundle
python3 docs-site/build.py --output dist/docs-site
```
