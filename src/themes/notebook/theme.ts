import { EDITORIAL_THEME, type BuiltinTheme } from "../editorial/theme.js";

const BASE_RULES = EDITORIAL_THEME.files["styles.css"]!.replace(
  /^:root\s*\{[\s\S]*?@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?\n\}\n/,
  ""
);

const layoutLiquid = `<!doctype html>
<html lang="{{ site.lang | default: 'en' | escape }}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{ meta.title | escape }}</title>
  {% if meta.description %}<meta name="description" content="{{ meta.description | escape }}">{% endif %}
  <meta property="og:title" content="{{ meta.title | escape }}">
  {% if meta.description %}<meta property="og:description" content="{{ meta.description | escape }}">{% endif %}
  {% if meta.canonicalUrl %}<link rel="canonical" href="{{ meta.canonicalUrl | escape }}"><meta property="og:url" content="{{ meta.canonicalUrl | escape }}">{% endif %}
  <link rel="indieauth-metadata" href="{{ site.url | escape }}/.well-known/oauth-authorization-server">
  <link rel="micropub" href="{{ site.url | escape }}/micropub">
  {% if site.features.webmentions %}<link rel="webmention" href="{{ site.url | escape }}/webmention">{% endif %}
  {% if meta.activityPubHref %}<link rel="alternate" type="application/activity+json" href="{{ meta.activityPubHref | escape }}">{% endif %}
  {% if meta.activityPubActorHref %}<link rel="me" href="{{ meta.activityPubActorHref | escape }}">{% endif %}
  {% if meta.fediverseCreator %}<meta name="fediverse:creator" content="{{ meta.fediverseCreator | escape }}">{% endif %}
  {% if meta.atprotoPublicationUri %}<link rel="site.standard.publication" href="{{ meta.atprotoPublicationUri | escape }}">{% endif %}
  {% if meta.blogrollHref %}<link rel="blogroll" type="text/x-opml" title="{{ site.title | escape }} Recommendations" href="{{ meta.blogrollHref | escape }}">{% endif %}
  {% if meta.markdownUrl %}<link rel="alternate" type="text/markdown" href="{{ meta.markdownUrl | escape }}">{% endif %}
  {% for feed in meta.feedAlternates %}
  <link rel="alternate" type="{{ feed.type | escape }}" title="{{ feed.title | escape }}" href="{{ feed.href | escape }}">
  {% endfor %}
  {% if site.avatar %}<link rel="icon" href="{{ site.avatar | escape }}"><link rel="apple-touch-icon" href="{{ site.avatar | escape }}">{% endif %}
  {% for social in site.social %}{% if social.relMe or social.url contains 'http' %}<link rel="me" href="{{ social.url | escape }}">{% endif %}{% endfor %}
  <link rel="stylesheet" href="/_sumi/theme/{{ theme.id | escape }}/v/{{ theme.cacheKey | escape }}/styles.css">
  {{ themeOverridesCss }}
</head>
<body id="top">
  <div class="notebook-shell">
    <aside class="notebook-rail h-card">
      <div class="notebook-rail-inner">
        <a class="site-title u-url u-uid p-name" href="/">{% if site.avatar %}<img class="site-avatar u-photo" src="{{ site.avatar | escape }}" alt="">{% endif %}<span>{{ site.title | escape }}</span></a>
        {% if site.description %}<p class="notebook-desc p-note">{{ site.description | escape }}</p>{% endif %}
        <nav class="notebook-nav" aria-label="Site">
          <a href="/">Journal</a>
          {% if site.navigation.size > 0 %}
            {% for item in site.navigation %}<a href="{{ item.url | escape }}">{{ item.name | escape }}</a>{% endfor %}
          {% else %}
            {% for pageItem in pages %}<a href="{{ pageItem.urlPath | escape }}">{{ pageItem.title | default: pageItem.slug | escape }}</a>{% endfor %}
          {% endif %}
          {% if themeDisplay.showFeedLinks %}
          <a href="/feed.xml" data-sumi-navigation="false">RSS Feed</a>
          <a href="/feed.json" data-sumi-navigation="false">JSON Feed</a>
          {% endif %}
        </nav>
        {% if site.social.size > 0 %}
        <ul class="notebook-social" aria-label="Links">
          {% for social in site.social %}<li><a class="u-url" href="{{ social.url | escape }}"{% if social.relMe %} rel="me"{% endif %}>{{ social.name | escape }} &nearr;</a></li>{% endfor %}
        </ul>
        {% endif %}
        <p class="notebook-copy">&copy; {{ now.year }} {{ site.author | escape }}</p>
      </div>
    </aside>
    <main class="notebook-main">{{ content }}</main>
  </div>
  {% if enableNavigation %}
  <script type="application/json" data-sumi-navigation>{"root":"main","viewTransitions":false,"scroll":"top","progressBar":true,"progressBarDelay":450}</script>
  <script src="/_sumi/runtime.js" defer></script>
  {% endif %}
  {% if themeDisplay.showReplies %}
  <script src="/_sumi/replies.js" defer></script>
  {% endif %}
</body>
</html>`;

const postCardPartial = `<li class="notebook-entry h-entry{% unless post.title %} is-note{% endunless %}">
  <div class="notebook-margin">
    <a class="post-meta u-url u-uid" href="{{ post.urlPath | escape }}"><time class="dt-published" datetime="{{ post.dateIso | escape }}">{{ post.dateDisplay | escape }}</time></a>
  </div>
  <div class="notebook-body">
    <span class="p-author h-card" hidden><a class="p-name u-url" href="/">{{ site.author | escape }}</a>{% if site.avatar %}<data class="u-photo" value="{{ site.avatar | escape }}"></data>{% endif %}</span>
    {% if post.inReplyTo %}<a class="u-in-reply-to" hidden href="{{ post.inReplyTo | escape }}"></a>{% endif %}
    {% if post.title %}
      <h2 class="post-heading"><a class="post-title u-url p-name" href="{{ post.urlPath | escape }}">{{ post.title | escape }}</a></h2>
      {% if themeDisplay.homePostStyle == "full" %}
        {% if post.attachedPhotos.size > 0 %}
        <div class="photo-grid" data-count="{{ post.attachedPhotos.size }}">
          {% for photo in post.attachedPhotos %}<a class="photo-tile" href="{{ post.urlPath | escape }}"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" loading="lazy" decoding="async"></a>{% endfor %}
        </div>
        {% endif %}
        {% if post.attachedVideos.size > 0 %}
        <div class="video-list">
          {% for video in post.attachedVideos %}<video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or post.poster %} poster="{{ video.poster | default: post.poster | escape }}"{% endif %}></video>{% endfor %}
        </div>
        {% endif %}
        <div class="e-content">{{ post.html }}</div>
      {% else %}
        {% if post.excerptPhotos.size > 0 %}
        <div class="photo-grid" data-count="{{ post.excerptPhotos.size }}">
          {% for photo in post.excerptPhotos %}<a class="photo-tile" href="{{ post.urlPath | escape }}"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" loading="lazy" decoding="async"></a>{% endfor %}
        </div>
        {% endif %}
        {% if post.excerptVideos.size > 0 %}
        <div class="video-list">
          {% for video in post.excerptVideos %}<video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or post.poster %} poster="{{ video.poster | default: post.poster | escape }}"{% endif %}></video>{% endfor %}
        </div>
        {% endif %}
        {% if post.excerptHtml %}<div class="p-summary">{{ post.excerptHtml }}</div>{% endif %}
        {% if post.hasMore %}<p class="read-more"><a href="{{ post.urlPath | escape }}">Read entry <span class="read-more-arrow" aria-hidden="true">&rarr;</span></a></p>{% endif %}
      {% endif %}
    {% else %}
      {% if post.attachedPhotos.size > 0 %}
      <div class="photo-grid" data-count="{{ post.attachedPhotos.size }}">
        {% for photo in post.attachedPhotos %}<a class="photo-tile" href="{{ post.urlPath | escape }}"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" loading="lazy" decoding="async"></a>{% endfor %}
      </div>
      {% endif %}
      {% if post.attachedVideos.size > 0 %}
      <div class="video-list">
        {% for video in post.attachedVideos %}<video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or post.poster %} poster="{{ video.poster | default: post.poster | escape }}"{% endif %}></video>{% endfor %}
      </div>
      {% endif %}
      <div class="e-content notebook-note">{{ post.html }}</div>
    {% endif %}
    {% if themeDisplay.showCategories and post.categoryLinks.size > 0 %}
      <div class="post-card-categories notebook-cats">{% for cat in post.categoryLinks %}<a class="p-category" href="{{ cat.url | escape }}">&#35;{{ cat.name | escape }}</a>{% endfor %}</div>
    {% endif %}
  </div>
</li>`;

const homeLiquid = `{% if themeDisplay.showCategories and categories.size > 0 %}
<nav class="topic-bar notebook-topics" aria-label="Categories">
  <span class="topic-label">Index</span>
  <div class="topic-links">
    {% for cat in categories %}<a href="{{ cat.urlPath | escape }}">&#35;{{ cat.name | escape }}</a>{% endfor %}
  </div>
</nav>
{% endif %}
{% if posts.size > 0 %}
<section class="h-feed">
  <data class="p-name" value="{{ site.title | escape }}"></data>
  <data class="u-url" value="/"></data>
  <ol class="post-list notebook-ledger">
    {% for post in posts %}
      {% render 'partials/post_card', post: post, site: site, themeDisplay: themeDisplay %}
    {% endfor %}
  </ol>
</section>
{% else %}
<section class="single-entry">
  <p class="muted">No notebook entries yet.</p>
</section>
{% endif %}
{% render 'partials/pagination', pagination: pagination %}`;

const NOTEBOOK_CSS = `:root {
  color-scheme: light dark;
  --background: #f4f6f1;
  --surface: #eaf0e5;
  --surface-subtle: #edf2e8;
  --surface-hover: #dde7d5;
  --text: #18211b;
  --text-secondary: #344239;
  --muted: #5d6e63;
  --soft: #85968b;
  --line: rgba(24, 33, 27, 0.11);
  --line-strong: rgba(24, 33, 27, 0.22);
  --accent: #2d6a4f;
  --accent-soft: rgba(45, 106, 79, 0.1);
  --link: #2d6a4f;
  --link-hover: #1b4332;
  --selection: rgba(45, 106, 79, 0.16);
  --shadow-soft: 0 1px 2px rgba(24, 33, 27, 0.04);
  --font-body: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  --font-heading: "Iowan Old Style", "Palatino Linotype", Georgia, serif;
  --font-ui: var(--font-body);
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --measure: 70rem;
  --radius: 8px;
  --image-radius: 8px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #101411;
    --surface: #171e19;
    --surface-subtle: #141a16;
    --surface-hover: #202a23;
    --text: #e6ede8;
    --text-secondary: #c1cec5;
    --muted: #8ea194;
    --soft: #637569;
    --line: rgba(230, 237, 232, 0.1);
    --line-strong: rgba(230, 237, 232, 0.2);
    --accent: #6ab38f;
    --accent-soft: rgba(106, 179, 143, 0.14);
    --link: #6ab38f;
    --link-hover: #96d1b3;
    --selection: rgba(106, 179, 143, 0.22);
  }
}
${BASE_RULES}
body {
  border-top: 0;
  font-size: 1rem;
  line-height: 1.68;
}
.notebook-shell {
  width: min(var(--measure), calc(100% - 48px));
  margin: 0 auto;
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: 56px;
  align-items: start;
}
.notebook-rail {
  position: sticky;
  top: 0;
  padding: 44px 0 32px;
}
.notebook-rail-inner {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-right: 24px;
  border-right: 1px dashed var(--line-strong);
}
.notebook-desc {
  margin: 0;
  font-size: 0.9rem;
  line-height: 1.5;
  color: var(--text-secondary);
}
.notebook-bio {
  margin: 0;
  font-size: 0.84rem;
  line-height: 1.5;
  color: var(--muted);
}
.notebook-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 12px 0;
  border-top: 1px dashed var(--line);
  border-bottom: 1px dashed var(--line);
  font-size: 0.88rem;
}
.notebook-nav a {
  padding: 5px 8px;
  margin-left: -8px;
  border-radius: 6px;
  color: var(--text-secondary);
  text-decoration: none;
}
.notebook-nav a:hover {
  background: var(--accent-soft);
  color: var(--accent);
}
.notebook-social {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 0.8rem;
}
.notebook-social a {
  color: var(--muted);
  text-decoration: none;
}
.notebook-social a:hover { color: var(--accent); }
.notebook-copy {
  margin: 4px 0 0;
  font-size: 0.76rem;
  color: var(--soft);
}
main.notebook-main {
  width: 100%;
  margin: 0;
  padding: 40px 0 76px;
}
.notebook-topics {
  padding-top: 0;
  border-bottom-style: dashed;
}
.notebook-entry {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr);
  gap: 20px;
  padding: 26px 0;
  border-bottom: 1px dashed var(--line);
}
.notebook-entry:last-child { border-bottom-color: transparent; }
.notebook-margin {
  padding-top: 5px;
  font-family: var(--font-mono);
  font-size: 0.76rem;
  color: var(--muted);
}
.notebook-body { min-width: 0; }
.notebook-body .post-heading {
  font-size: 1.38rem;
  margin-bottom: 8px;
}
.notebook-note {
  padding: 14px 16px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-left: 3px solid var(--accent);
  border-radius: var(--radius);
}
.notebook-cats {
  margin-top: 10px;
}
.single-entry,
.page-content {
  padding-top: 6px;
}
@media (max-width: 860px) {
  .notebook-shell {
    grid-template-columns: 1fr;
    gap: 20px;
    width: min(100% - 32px, 44rem);
  }
  .notebook-rail {
    position: static;
    padding: 24px 0 18px;
  }
  .notebook-rail-inner {
    padding-right: 0;
    border-right: 0;
    border-bottom: 1px dashed var(--line-strong);
    padding-bottom: 18px;
  }
  .notebook-nav {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 4px 10px;
  }
  main.notebook-main { padding-top: 8px; }
  .notebook-entry {
    grid-template-columns: 1fr;
    gap: 6px;
  }
}
`;

export const NOTEBOOK_THEME: BuiltinTheme = {
  id: "notebook",
  name: "Notebook",
  manifest: {
    id: "notebook",
    name: "Notebook",
    description: "Sticky garden sidebar paired with a margin-dated commonplace ledger.",
    author: "Sumi",
    version: "1.0.0",
    navigation: true,
    settings: [
      { key: "accentColor", label: "Accent colour", type: "color", default: "#2d6a4f" },
      { key: "navigation", label: "Smooth page transitions", type: "boolean", default: true },
    ],
  },
  files: {
    ...EDITORIAL_THEME.files,
    "layout.liquid": layoutLiquid,
    "partials/post_card.liquid": postCardPartial,
    "home.liquid": homeLiquid,
    "styles.css": NOTEBOOK_CSS,
  },
};
