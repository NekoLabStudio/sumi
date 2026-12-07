# Migrating from Sumi v2

Sumi v3 moves from a static site generator backed by a Git repository to a dynamic personal publishing engine backed by SQLite and object storage. All of your existing v2 content (posts, pages, lists, images and site metadata) imports cleanly.

## What changed in v3

- **Instant publishing:** No Git commits, CI rebuilds or deploy loops. Posts go live in milliseconds.
- **Built-in web admin:** Write posts, manage lists, moderate replies and configure social accounts directly at `/admin`.
- **Native social features:** Built-in Fediverse (ActivityPub), embedded Bluesky PDS, bidirectional Webmentions and OAuth cross-posting without manual CI secrets.
- **LiquidJS themes:** Custom themes now use LiquidJS (`.liquid` files) instead of `.sumi` templates.

## Importing your v2 site

### Option 1: From the web admin

Open **Settings** -> **Export & import** in `/admin`, pick your v2 site folder (containing `sumi.json`, `content/posts/`, `content/pages/`, `content/collections/` and `content/media/`) and click **Import v2 folder**.

### Option 2: From the CLI (self-hosted)

Run `sumi import` against your local data directory:

```bash
sumi import ./path/to/my-v2-site --data-dir ./data
```

## What gets imported

- **Site settings:** Title, author, description, URL, language, posts per page, categories and navigation/social links from `sumi.json`.
- **Posts and pages:** Markdown body, title, publish date, slug, draft status, categories, photos and videos.
- **Lists (collections):** Collection definitions (layout, visibility, fields, wishlist reservation settings) and every item under `content/collections/<name>/`.
- **Media:** All referenced photos and videos under `content/media/` or `static/media/`, remapped cleanly to `/media/...`.

## Exporting back to Markdown at any time

Sumi v3 never locks your writing into a proprietary database. Click **Download ZIP backup** under **Settings** -> **Export & import** (or run `sumi export backup.zip`) to download a standard Markdown and media archive of your entire site.
