# Sumi

Sumi lets you publish a blog, photos and lists on your own website. Write in Markdown at `/admin` or connect a writing app such as Inkstead. Readers can subscribe by RSS or follow your site on the Fediverse and Bluesky.

## Try v3 locally

From a checkout of the v3 branch, use Node.js 24 or later and npm to start a local site:

```bash
npm ci
npm run build:node
node dist/node/cli.js serve --data-dir ./data
```

Open [the local admin](http://127.0.0.1:3000/admin) and paste the initial admin token printed in the terminal. Set up a sign-in method, test it in another browser window and revoke **Initial admin token** in **Settings** under **Connected apps**. Keep the data directory when you restart Sumi.

Choose **Write**, enter a few words and click **Publish**. Check [the homepage](http://127.0.0.1:3000/) and [the RSS feed](http://127.0.0.1:3000/feed.xml).

## Host a site

[Getting started](docs/start/getting-started.md) walks you through setup. You can [deploy to Cloudflare Workers](docs/deployment/cloudflare-workers.md) with Inkstead or Wrangler, or [run the standalone server or Docker image](docs/self-hosting.md). Both use SQLite. Workers use R2 for uploaded files. On your own server you can use local storage or an S3-compatible bucket.

## Guides

- [Write posts and pages](docs/start/writing-posts.md), [make a wishlist](docs/start/lists.md) or [change the appearance](docs/start/themes.md).
- [Connect an app](docs/extras/app-connection.md), [join the Fediverse](docs/social/fediverse.md) or [host a Bluesky account](docs/social/bluesky.md).
- [Cross-post to other accounts](docs/social/syndication.md) and [receive Webmentions](docs/social/webmentions.md).
- [Back up and restore your site](docs/extras/backups.md), [recover access](docs/extras/security.md) or [upgrade Sumi](docs/upgrading/index.md).
- [Build a theme](docs/developers/building-a-theme.md), [use the CLI](docs/start/commands.md) or [connect to the API and MCP](docs/developers/api.md).

The [documentation site](https://oss.nekolab.studio/sumi/) includes a version picker. The guides in this branch describe v3.

## Development

After installing dependencies with `npm ci`, run the checks and build the Worker locally:

```bash
npm run typecheck
npm test
npm run build:bundle
```

To preview the guides, use Python 3.10 or later from the repository root:

```bash
python3 docs-site/build.py --output dist/preview/sumi
python3 -m http.server 8080 --bind 127.0.0.1 --directory dist/preview
```

Open [the documentation preview](http://127.0.0.1:8080/sumi/). Run `npm run generate:docs` after changing guides to update the offline copy bundled with the CLI.
