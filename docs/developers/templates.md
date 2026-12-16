# Template reference

Sumi uses LiquidJS. It renders the template for a route first, then passes the result to `layout.liquid` as `content`. See [Building a theme](building-a-theme.md) for a complete example.

## Files and routes

| File | Available data |
| --- | --- |
| `layout.liquid` | `content`, `site`, `theme`, `meta` and the route's variables |
| `home.liquid` | `posts`, `articles`, `pages`, `categories` and `pagination` |
| `category.liquid` | The current `category`, filtered `posts` and `pagination` |
| `post.liquid` | `post` and `webmentions` |
| `page.liquid` | `page`, `pages`, `posts`, `articles` and `photoPosts` |
| `collection.liquid` | `collection`, sorted `items` and `reservationStatus` |
| `404.liquid` | Site and page metadata for an unknown address |
| `styles.css` | Stylesheet at `/_sumi/theme/<id>/v/<hash>/styles.css` |

Use `theme.id` and `theme.cacheKey` for the stylesheet address. `themeSettings` contains the site's settings. `themeDisplay` contains display options and `themeOverridesCss` is the generated style block. `now.year` and `now.iso` use UTC.

Liquid does not escape values by default. Use `| escape` for text and attribute values, including numbers. Insert HTML prepared by Sumi, such as `content` and `post.html`, directly. Pass variables into partials explicitly, for example `{% render 'partials/header', site: site, pages: pages %}`.

## Posts and excerpts

A post has a `title`, `urlPath`, `publishedAt` and rendered `html`. A note may have no title. For an article preview, use the `post_excerpt` filter inside a loop over `posts`:

```liquid
{% assign preview = post | post_excerpt: 70 %}
{{ preview.excerptHtml }}
{% if preview.hasMore %}
  <a href="{{ post.urlPath | escape }}">Continue reading</a>
{% endif %}
```

Sumi usually finishes the block containing the 70th word. It can shorten an unusually long opening block. A manual `<!-- more -->` marker takes priority. For adjacent posts on a single entry, check that `post.previous` or `post.next` exists before using its `urlPath` and `displayTitle`.

## Pagination and navigation

`pagination.current` starts at 1. `pagination.total` counts pages. `pagination.previousUrl` points to newer posts and `pagination.nextUrl` to older ones. Test each URL directly, including on category archives.

Loop over `site.navigation` for menu entries with `name` and `url`. When the menu is empty you can loop over `pages` instead. For a profile link, use the corresponding entry in `site.social`.

Sumi Drive looks for a navigation configuration and a matching element in both documents. With exactly one `main` element per page, add this before the closing body tag:

```liquid
{% if enableNavigation %}
  <script type="application/json" data-sumi-navigation>{"root":"main","scroll":"top","progressBar":true}</script>
  <script src="/_sumi/runtime.js" defer></script>
{% endif %}
```

Put anything that changes between pages inside that root. Test a direct visit, an internal link and the browser's Back button.

## Replies

The `webmentions` array contains replies for the page. Use `authorName` and `contentText` to display a simple list:

```liquid
{% if webmentions.size > 0 %}
  <h2>Replies</h2>
  {% for reply in webmentions %}
    <p><strong>{{ reply.authorName | escape }}</strong> {{ reply.contentText | escape }}</p>
  {% endfor %}
{% endif %}
```

For threaded replies and comments from connected services, start with Editorial's `post.liquid` and the `/_sumi/replies.js` script in its layout. Keep the data attributes used by the script.

## Lists

On the homepage, `collectionList` contains public lists and `collections` indexes them by name. For example, `collections.reading.items` gives the items from a public list named reading. Unlisted lists do not appear in these variables.

On a list's own page, use `item.title` and `item.fields` inside a loop over `items`. If you supply `collection.liquid`, you take over rendering the list. Leave it out to keep Sumi's built-in [reservation controls](../start/lists.md#take-reservations). Style `.sumi-collection` in your layout to match the width of other pages.

## Discovery links

Keep the IndieAuth metadata, Micropub and Webmention links from the [sample layout](building-a-theme.md). For social discovery, include the values provided for the current route in the document head:

```liquid
{% if meta.activityPubHref %}<link rel="alternate" type="application/activity+json" href="{{ meta.activityPubHref | escape }}">{% endif %}
{% if meta.activityPubActorHref %}<link rel="me" href="{{ meta.activityPubActorHref | escape }}">{% endif %}
{% if meta.markdownUrl %}<link rel="alternate" type="text/markdown" href="{{ meta.markdownUrl | escape }}">{% endif %}
```

## Feeds

Sumi generates RSS and JSON Feed directly. Set `"feedAccentColor": "#237a62"` in `theme.json` to change the browser's RSS preview. If you omit it, Sumi uses the site accent. Feed readers receive the full posts.

To advertise the feeds for the current page, replace the sample layout's fixed RSS link with this loop:

```liquid
{% for feed in meta.feedAlternates %}
  <link rel="alternate" type="{{ feed.type | escape }}" title="{{ feed.title | escape }}" href="{{ feed.href | escape }}">
{% endfor %}
```

## Static files and custom pages

Files under `public/` use paths relative to the site root. For example, `public/fonts/body.woff2` is served at `/fonts/body.woff2`. Keep each asset within 1 MiB. Existing routes, posts, pages and lists take precedence.

Sumi serves `public/guide/index.html` unchanged at `/guide/`. A `public/guide/index.liquid` file can use `site`, `posts`, `articles`, `photoPosts`, `categories` and `pages`. A complete HTML document starting with a doctype or `<html>` stands alone. A fragment uses the theme layout. Choose one file for each address.
