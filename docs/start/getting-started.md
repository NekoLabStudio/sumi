# Getting started

Sumi is a personal publishing engine for indie websites. You write in Markdown, publish articles, notes, photos, videos and lists from the web admin or an app, and optionally connect your site to the Fediverse, Bluesky and social networks.

In this guide you will learn:

- how to choose between Cloudflare Workers and self-hosting
- how to start your first Sumi site
- how to finish the onboarding wizard and publish your first post

## Two ways to run Sumi

Sumi runs the same TypeScript core on two deployment targets. Both store your posts, settings, followers and search index in SQLite and let you export your entire site as a Markdown ZIP at any time.

- **Cloudflare Workers** runs inside a single SQLite Durable Object with R2 media storage. It fits inside Cloudflare's free tier for personal websites and needs no server to maintain.
- **Self-hosted binary or Docker** runs as a single compiled executable on macOS, Linux or Windows, backed by local SQLite and either local disk or S3-compatible object storage.

## Option 1: Host on Cloudflare Workers

If you use the Inkstead app on iPhone, iPad or Mac, tap **Create Website** and choose **Host on Cloudflare (Free Tier)**. Inkstead guides you through creating a scoped Cloudflare API token, sets up the Worker, R2 bucket and custom domain automatically and connects your site in under a minute.

To deploy from the command line instead, install Sumi or run from a clone of the repository and run the deploy helper:

```bash
sumi deploy
```

Sumi creates the R2 bucket, sets a one-time bootstrap token and deploys your Worker with Wrangler. See the [Cloudflare Workers guide](../deployment/cloudflare-workers.md) for custom domains and environment variables.

## Option 2: Self-host on your own machine or server

Install the standalone Sumi binary with Homebrew on macOS (Apple Silicon) or Linux (x86_64 or arm64):

```bash
brew install nekolabstudio/tap/sumi
```

Or install directly with the shell installer (macOS arm64 and Linux x86_64/arm64):

```bash
curl -fsSL https://oss.nekolab.studio/sumi/install.sh | sh
```

On Windows (x86_64), download `sumi-windows-x64.exe` from the [GitHub Releases page](https://github.com/NekoLabStudio/sumi/releases) and place it on your `PATH` as `sumi.exe`.

Start your site locally or on a server with a data directory and your public URL:

```bash
sumi serve --data-dir ./data --site-url https://example.com
```

On first boot, Sumi prints a one-time setup key in the terminal (or uses `--bootstrap-token` if you pass one). See the [Self-hosting guide](../self-hosting.md) for Docker, reverse proxies and S3 storage.

## Finish the setup guide

Open `/admin` in your browser and sign in with your one-time setup key. Sumi walks you through four short steps:

1. **Name your site** with a site name and an optional short about line.
2. **Choose a theme** (Editorial or Minimal) and an accent colour.
3. **Choose how you sign in** by registering a passkey or setting a username, password and optional two-factor authenticator app.
4. **Connect the wider web** by toggling Fediverse, Bluesky or replies from other sites (all optional and changeable later).

> **Note:** The setup key stops working as soon as your site has a passkey, a password or an app token, so it can never be used to sign in later. You can remove any `BOOTSTRAP_TOKEN` environment variable at that point.

## Publish your first post

Click **Write** in the admin sidebar to open the editor. Leave the title blank for a short note, or add a title for an article. Drag photos or videos onto the editor to upload them, then click **Publish**.

Your site serves HTML pages, a styled RSS feed at `/feed.xml`, a JSON Feed at `/feed.json` and a sitemap at `/sitemap.xml` immediately.
