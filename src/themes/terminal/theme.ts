import { EDITORIAL_THEME, type BuiltinTheme } from "../editorial/theme.js";

const BASE_RULES = EDITORIAL_THEME.files["styles.css"]!.replace(
  /^:root\s*\{[\s\S]*?@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?\n\}\n/,
  ""
);

const headerPartial = `<div class="site-header-wrap terminal-header-wrap">
  <header class="site-header h-card">
    <a class="site-title u-url u-uid" href="/">{% if site.avatar %}<img class="site-avatar u-photo" src="{{ site.avatar | escape }}" alt="">{% endif %}<span class="terminal-prompt" aria-hidden="true">~/</span><span class="p-name">{{ site.title | escape }}</span></a>
    {% if site.description %}<data class="p-note" value="{{ site.description | escape }}"></data>{% endif %}
    <nav class="site-nav" aria-label="Site">
      {% if site.navigation.size > 0 %}
        {% for item in site.navigation %}<a href="{{ item.url | escape }}">{{ item.name | escape }}</a>{% endfor %}
      {% else %}
        {% for pageItem in pages %}<a href="{{ pageItem.urlPath | escape }}">{{ pageItem.title | default: pageItem.slug | escape }}</a>{% endfor %}
      {% endif %}
      {% if themeDisplay.showFeedLinks %}<a class="nav-rss" href="/feed.xml" data-sumi-navigation="false">rss.xml</a>{% endif %}
    </nav>
  </header>
</div>`;

const postCardPartial = `<li class="post-list-item terminal-row h-entry{% unless post.title %} note-card{% endunless %}">
  <div class="post-date terminal-stamp">
    <a class="post-meta u-url u-uid" href="{{ post.urlPath | escape }}">[<time class="dt-published" datetime="{{ post.dateIso | escape }}">{{ post.dateIso | slice: 0, 10 | escape }}</time>]</a>
    {% if themeDisplay.showCategories and post.categoryLinks.size > 0 %}
    <span class="post-card-categories">{% for cat in post.categoryLinks %}<a class="p-category" href="{{ cat.url | escape }}">&#35;{{ cat.name | escape }}</a>{% endfor %}</span>
    {% endif %}
  </div>
  <div class="post-body">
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
        {% if post.hasMore %}<p class="read-more"><a href="{{ post.urlPath | escape }}">open entry &rarr;</a></p>{% endif %}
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
      <div class="e-content">{{ post.html }}</div>
    {% endif %}
  </div>
</li>`;

const TERMINAL_CSS = `:root {
  color-scheme: light dark;
  --background: #f3f2ed;
  --surface: #e8e6de;
  --surface-subtle: #eceae2;
  --surface-hover: #dedbd0;
  --text: #1c1b18;
  --text-secondary: #3c3a34;
  --muted: #68645a;
  --soft: #918c7f;
  --line: rgba(28, 27, 24, 0.14);
  --line-strong: rgba(28, 27, 24, 0.28);
  --accent: #b45309;
  --accent-soft: rgba(180, 83, 9, 0.11);
  --link: #b45309;
  --link-hover: #78350f;
  --selection: rgba(180, 83, 9, 0.18);
  --shadow-soft: none;
  --font-body: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --font-heading: var(--font-body);
  --font-ui: var(--font-body);
  --font-mono: var(--font-body);
  --measure: 48rem;
  --radius: 3px;
  --image-radius: 3px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #111214;
    --surface: #191b1f;
    --surface-subtle: #15171b;
    --surface-hover: #23262c;
    --text: #e6e8ec;
    --text-secondary: #c1c6cf;
    --muted: #8a909b;
    --soft: #5f6570;
    --line: rgba(230, 232, 236, 0.12);
    --line-strong: rgba(230, 232, 236, 0.25);
    --accent: #f59e0b;
    --accent-soft: rgba(245, 158, 11, 0.14);
    --link: #f59e0b;
    --link-hover: #fcd34d;
    --selection: rgba(245, 158, 11, 0.22);
  }
}
${BASE_RULES}
body {
  border-top: 2px solid var(--accent);
  font-size: 0.92rem;
  line-height: 1.72;
}
.terminal-prompt {
  color: var(--accent);
  font-weight: 700;
}
.site-title { font-size: 1.08rem; letter-spacing: -0.01em; }
.site-nav a,
.site-nav a.nav-rss,
.social-links a,
.topic-links a,
.post-card-categories a,
.categories a,
.read-more a,
.pagination-link,
.site-footer .footer-top a {
  border-radius: 3px;
}
.terminal-stamp {
  font-size: 0.78rem;
  color: var(--muted);
}
.post-heading {
  font-size: clamp(1.16rem, 2.4vw, 1.35rem);
  font-weight: 700;
}
h1 {
  font-size: clamp(1.45rem, 3.2vw, 1.9rem);
  font-weight: 700;
}
.terminal-row {
  padding: 26px 0;
}
.terminal-row.note-card .e-content {
  padding: 12px 14px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  border-radius: 3px;
}
`;

export const TERMINAL_THEME: BuiltinTheme = {
  id: "terminal",
  name: "Terminal",
  manifest: {
    id: "terminal",
    name: "Terminal",
    description: "Structured monospace field log with architectural rules and ISO timestamps.",
    author: "Sumi",
    version: "1.0.0",
    navigation: true,
    settings: [
      { key: "accentColor", label: "Accent colour", type: "color", default: "#b45309" },
      { key: "navigation", label: "Smooth page transitions", type: "boolean", default: true },
    ],
  },
  files: {
    ...EDITORIAL_THEME.files,
    "partials/header.liquid": headerPartial,
    "partials/post_card.liquid": postCardPartial,
    "styles.css": TERMINAL_CSS,
  },
};
