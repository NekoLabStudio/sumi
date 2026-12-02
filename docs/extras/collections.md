# Collections

Collections let you publish structured lists on your site, such as reading logs, film lists, vinyl shelves, games or wishlists.

## Configuration

Declare collections in `sumi.json` under `collections`, and place one Markdown file per item under `content/collections/<name>/`:

```json
{
  "collections": {
    "books": {
      "title": "Books",
      "visibility": "public",
      "layout": "grid",
      "groupBy": "status",
      "sortBy": "finished",
      "sortOrder": "desc",
      "fields": [
        { "key": "cover", "label": "Cover", "type": "image" },
        { "key": "author", "label": "Author", "type": "text" },
        { "key": "status", "label": "Status", "type": "select", "options": ["Reading", "Read", "Want to read"] },
        { "key": "rating", "label": "Rating", "type": "rating" },
        { "key": "finished", "label": "Finished", "type": "date" },
        { "key": "url", "label": "Link", "type": "url" }
      ]
    }
  }
}
```

Each item file uses frontmatter matching your fields, plus an optional Markdown body for notes:

```markdown
---
title: Piranesi
author: Susanna Clarke
status: Read
rating: 5
finished: 2026-03-14
cover: /media/piranesi.jpg
---

One of the most atmospheric books I have read in years.
```

Items with `status: draft` are skipped at build time. Image fields accept either a local media path (such as `/media/piranesi.jpg`) or an external image URL (`https://...`).

## Visibility

Each collection chooses one of two visibility modes:

- `public` (default): builds to `<path>/index.html`, appears in `sitemap.xml` and site navigation (unless `navigation` is `false`), and is exposed to templates under `collections.<name>`.
- `unlisted`: builds to `<path>/index.html` with `<meta name="robots" content="noindex, nofollow">` and is left out of site navigation, feeds, `sitemap.xml` and global template collection listings. Useful for wishlists you share directly with family and friends.

## Layout, grouping and sorting

- `layout`: `"list"` or `"grid"`.
- `groupBy`: optional field key. Grouping by a `date` field automatically groups items by year (newest first). Grouping by a `select` field respects the order of its `options`.
- `sortBy` and `sortOrder`: sort items within each group by `title`, `date` or any configured field (`"asc"` or `"desc"`).
- Custom themes can override `collection.sumi` or provide a per-collection `collection-<name>.sumi` template.

## Reservations on Cloudflare Workers

When your site deploys to Cloudflare Workers, any public or unlisted collection can enable item reservations (for example, a wishlist):

```json
{
  "collections": {
    "wishlist": {
      "title": "Wishlist",
      "visibility": "unlisted",
      "layout": "grid",
      "reservations": {
        "enabled": true,
        "defaultRevealDate": "2026-12-25"
      }
    }
  }
}
```

On `sumi deploy`, Sumi automatically provisions a `<projectName>-collections` KV namespace. Make sure `CLOUDFLARE_API_TOKEN` includes Workers KV Storage edit permission (included in Cloudflare's default Edit Cloudflare Workers template).

Visitors can reserve an item with their name, an optional email address and an optional reveal date. The Worker enforces same-origin submissions, a honeypot check and per-IP rate limiting in KV. The public state endpoint only returns reservation counts and limits, never exposing names, emails or reveal dates. If `SUMI_COLLECTIONS_OWNER_TOKEN` is set in CI, the Worker also exposes owner-authenticated endpoints that keep pre-reveal reservations hidden until their reveal date passes.

By default, each item allows a single reservation (`quantity: 1`) and dims once reserved. You can set `quantity` in an item's frontmatter to a positive integer (for example `quantity: 3`) to allow multiple reservations, or `quantity: unlimited` to allow unlimited reservations without the item ever marking itself as fully reserved. Fully reserved items with a reveal date stay visible as reserved until that date is reached, then hide automatically from the public list.
