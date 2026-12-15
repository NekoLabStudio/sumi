# Building a theme

A Sumi theme is a folder of Liquid templates and assets. You can try a design locally with sample posts, photos, pages and replies before connecting to a live website.

## Start from an existing design

[Install the v3 CLI](../self-hosting.md) and open a terminal in the parent directory for your theme. To copy Editorial into a new folder and open a preview, run:

```bash
sumi theme init ./my-theme --from editorial
sumi theme dev ./my-theme --open
```

Edit `home.liquid` and save it. The preview reloads when the folder changes. Use another terminal to run checks or press Ctrl+C to stop the preview.

## Build a small theme from scratch

For a separate example, create an empty folder called `field-notes`. The following files replace the homepage and layout. Sumi uses Editorial for missing post, page, category and error templates.

Save this manifest as `theme.json`. Use an identifier that is distinct from the built-in themes:

```json
{
  "id": "field-notes",
  "name": "Field notes",
  "version": "1.0.0",
  "feedAccentColor": "#237a62"
}
```

Save the outer document as `layout.liquid`. Sumi fills `content` with the rendered page. Escape plain text such as the site name. Leave the rendered HTML in `content` intact:

```liquid
<!doctype html>
<html lang="{{ site.lang | default: 'en' | escape }}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{ meta.title | escape }}</title>
  <link rel="stylesheet" href="/_sumi/theme/{{ theme.id | escape }}/v/{{ theme.cacheKey | escape }}/styles.css">
  <link rel="alternate" type="application/rss+xml" href="/feed.xml">
  <link rel="indieauth-metadata" href="{{ site.url | escape }}/.well-known/oauth-authorization-server">
  <link rel="micropub" href="{{ site.url | escape }}/micropub">
  {% if site.features.webmentions %}<link rel="webmention" href="{{ site.url | escape }}/webmention">{% endif %}
</head>
<body>
  <header><a href="/">{{ site.title | escape }}</a></header>
  <main>{{ content }}</main>
</body>
</html>
```

Save the post list as `home.liquid`. An untitled note gets a date link. The newest page has no Newer link:

```liquid
{% for post in posts %}
  <article>
    <h2><a href="{{ post.urlPath | escape }}">{{ post.title | default: post.publishedAt | escape }}</a></h2>
    {{ post.html }}
  </article>
{% else %}
  <p>Nothing published yet.</p>
{% endfor %}
<nav>
  {% if pagination.previousUrl %}<a href="{{ pagination.previousUrl | escape }}">Newer</a>{% endif %}
  {% if pagination.nextUrl %}<a href="{{ pagination.nextUrl | escape }}">Older</a>{% endif %}
</nav>
```

Save this as `styles.css` to keep the text readable on wide screens:

```css
body { max-width: 42rem; margin: auto; padding: 1rem; font: 1.125rem/1.6 Georgia, serif; }
img, video { max-width: 100%; height: auto; }
article { margin-block: 2rem; }
nav { display: flex; gap: 1rem; }
```

## Check the result

Run the checker from the directory containing `field-notes`. Start the preview if the checks pass:

```bash
sumi theme check ./field-notes
sumi theme dev ./field-notes --open
```

Follow a post link and return home. Check narrow and wide screens, titles containing ampersands, pagination and pages with no images. A successful check means the sample routes rendered. Review the design yourself before activating it.

For more features, see the [template reference](templates.md). The generated Editorial layout is a working example of discovery links, social metadata and reply scripts.

## Upload your theme

Enable media storage and [sign in](../extras/app-connection.md) to the destination. From the terminal, check which site you are using before uploading:

```bash
sumi login https://example.com --alias blog
sumi site info --site blog
sumi theme push ./field-notes --site blog
```

Select the uploaded theme in **Appearance**. To activate it as part of a push, add `--activate`. A push to an existing theme ID replaces its files, so keep a local copy of the last working version.

For updates from a repository, [install the theme from GitHub](../start/themes.md#install-from-github).
