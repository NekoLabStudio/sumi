import { EDITORIAL_THEME, type BuiltinTheme } from "../editorial/theme.js";

const BASE_RULES = EDITORIAL_THEME.files["styles.css"]!.replace(
  /^:root\s*\{[\s\S]*?@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?\n\}\n/,
  ""
);

const postCardPartial = `<li class="folio-item h-entry{% if post.photos.size > 0 %} is-visual{% else %} is-text{% endif %}">
  <span class="p-author h-card" hidden><a class="p-name u-url" href="/">{{ site.author | escape }}</a>{% if site.avatar %}<data class="u-photo" value="{{ site.avatar | escape }}"></data>{% endif %}</span>
  {% if post.inReplyTo %}<a class="u-in-reply-to" hidden href="{{ post.inReplyTo | escape }}"></a>{% endif %}
  {% if post.photos.size > 0 %}
    <div class="folio-media photo-grid" data-count="{{ post.photos.size }}">
      {% for photo in post.photos %}<a class="photo-tile folio-plate" href="{{ post.urlPath | escape }}"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" loading="lazy" decoding="async"></a>{% endfor %}
    </div>
    <div class="folio-placard">
      <div class="folio-placard-top">
        {% if post.title %}
          <h2 class="folio-title"><a class="u-url p-name" href="{{ post.urlPath | escape }}">{{ post.title | escape }}</a></h2>
        {% else %}
          <a class="folio-caption-link u-url" href="{{ post.urlPath | escape }}">{{ post.displayTitle | escape }}</a>
        {% endif %}
        <a class="folio-date u-url u-uid" href="{{ post.urlPath | escape }}"><time class="dt-published" datetime="{{ post.dateIso | escape }}">{{ post.dateDisplay | escape }}</time></a>
      </div>
      {% if post.title and post.excerptHtml %}
        <div class="p-summary folio-summary">{{ post.excerptHtml }}</div>
      {% elsif post.title == nil and post.html != '' %}
        <div class="e-content" hidden>{{ post.html }}</div>
      {% endif %}
      {% if themeDisplay.showCategories and post.categoryLinks.size > 0 %}
        <div class="post-card-categories">{% for cat in post.categoryLinks %}<a class="p-category" href="{{ cat.url | escape }}">&#35;{{ cat.name | escape }}</a>{% endfor %}</div>
      {% endif %}
    </div>
  {% else %}
    <div class="folio-text-card">
      <div class="post-date">
        <a class="post-meta u-url u-uid" href="{{ post.urlPath | escape }}"><time class="dt-published" datetime="{{ post.dateIso | escape }}">{{ post.dateDisplay | escape }}</time></a>
        {% if themeDisplay.showCategories and post.categoryLinks.size > 0 %}
        <span class="post-card-categories">{% for cat in post.categoryLinks %}<a class="p-category" href="{{ cat.url | escape }}">&#35;{{ cat.name | escape }}</a>{% endfor %}</span>
        {% endif %}
      </div>
      {% if post.videos.size > 0 %}
      <div class="video-list">
        {% for video in post.videos %}<video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or post.poster %} poster="{{ video.poster | default: post.poster | escape }}"{% endif %}></video>{% endfor %}
      </div>
      {% endif %}
      {% if post.title %}
        <h2 class="folio-title"><a class="post-title u-url p-name" href="{{ post.urlPath | escape }}">{{ post.title | escape }}</a></h2>
        {% if themeDisplay.homePostStyle == "full" %}
          <div class="e-content">{{ post.html }}</div>
        {% else %}
          {% if post.excerptHtml %}<div class="p-summary">{{ post.excerptHtml }}</div>{% endif %}
          {% if post.hasMore %}<p class="read-more"><a href="{{ post.urlPath | escape }}">Read more <span class="read-more-arrow" aria-hidden="true">&rarr;</span></a></p>{% endif %}
        {% endif %}
      {% else %}
        <div class="e-content">{{ post.html }}</div>
      {% endif %}
    </div>
  {% endif %}
</li>`;

const homeLiquid = `{% if site.description or site.social.size > 0 %}
<section class="home-intro folio-intro">
  {% if site.description %}<p class="home-description">{{ site.description | escape }}</p>{% endif %}
  {% if site.social.size > 0 %}
  <ul class="social-links" aria-label="Links">
    {% for social in site.social %}
    <li><a href="{{ social.url | escape }}"{% if social.relMe %} rel="me"{% endif %}>{{ social.name | escape }} <span aria-hidden="true">&nearr;</span></a></li>
    {% endfor %}
  </ul>
  {% endif %}
</section>
{% endif %}
{% if themeDisplay.showCategories and categories.size > 0 %}
<nav class="topic-bar" aria-label="Categories">
  <span class="topic-label">Collections</span>
  <div class="topic-links">
    {% for cat in categories %}<a href="{{ cat.urlPath | escape }}">{{ cat.name | escape }}</a>{% endfor %}
  </div>
</nav>
{% endif %}
{% if posts.size > 0 %}
<section class="h-feed">
  <data class="p-name" value="{{ site.title | escape }}"></data>
  <data class="u-url" value="/"></data>
  <ol class="folio-grid">
    {% for post in posts %}
      {% render 'partials/post_card', post: post, site: site, themeDisplay: themeDisplay %}
    {% endfor %}
  </ol>
</section>
{% else %}
<section class="single-entry">
  <p class="muted">No works published yet.</p>
</section>
{% endif %}
{% render 'partials/pagination', pagination: pagination %}`;

const FOLIO_CSS = `:root {
  color-scheme: light dark;
  --background: #f7f7f5;
  --surface: #ffffff;
  --surface-subtle: #f0f0ec;
  --surface-hover: #e7e7e2;
  --text: #16181a;
  --text-secondary: #3c4147;
  --muted: #697077;
  --soft: #969da4;
  --line: rgba(22, 24, 26, 0.09);
  --line-strong: rgba(22, 24, 26, 0.18);
  --accent: #1d6b78;
  --accent-soft: rgba(29, 107, 120, 0.1);
  --link: #1d6b78;
  --link-hover: #124852;
  --selection: rgba(29, 107, 120, 0.16);
  --shadow-soft: 0 2px 10px rgba(0, 0, 0, 0.04);
  --font-body: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  --font-heading: "Avenir Next", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --font-ui: var(--font-body);
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --measure: 68rem;
  --radius: 6px;
  --image-radius: 4px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #0e0f10;
    --surface: #17191b;
    --surface-subtle: #131517;
    --surface-hover: #212428;
    --text: #f0f2f4;
    --text-secondary: #c5cbd1;
    --muted: #8b939b;
    --soft: #636b73;
    --line: rgba(240, 242, 244, 0.09);
    --line-strong: rgba(240, 242, 244, 0.18);
    --accent: #5cb4c2;
    --accent-soft: rgba(92, 180, 194, 0.14);
    --link: #5cb4c2;
    --link-hover: #88cdd8;
    --selection: rgba(92, 180, 194, 0.22);
    --shadow-soft: 0 4px 18px rgba(0, 0, 0, 0.35);
  }
}
${BASE_RULES}
body { border-top: 0; }
.site-header-wrap, .site-footer-wrap { background: var(--background); }
.folio-intro { padding: 36px 0 26px; }
.folio-grid {
  list-style: none;
  margin: 0;
  padding: 32px 0 44px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 34px 28px;
  align-items: start;
}
.folio-item.is-visual:first-child {
  grid-column: 1 / -1;
}
.folio-media {
  margin: 0 0 12px;
}
.folio-plate {
  border-radius: var(--image-radius);
  border: 1px solid var(--line);
  background: var(--surface);
  padding: 8px;
  box-shadow: var(--shadow-soft);
}
.folio-item:not(:first-child) .folio-media[data-count="1"] .folio-plate img {
  aspect-ratio: 4 / 3;
  object-fit: cover;
}
.folio-item:first-child .folio-media[data-count="1"] .folio-plate img {
  max-height: 70vh;
  width: 100%;
  object-fit: cover;
}
.folio-placard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 2px;
}
.folio-placard-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.folio-title {
  margin: 0;
  font-size: 1.12rem;
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.3;
}
.folio-title a,
.folio-caption-link {
  color: var(--text);
  text-decoration: none;
}
.folio-title a:hover,
.folio-caption-link:hover {
  color: var(--accent);
}
.folio-caption-link {
  font-size: 0.96rem;
  font-weight: 500;
}
.folio-date {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: 0.74rem;
  color: var(--muted);
  text-decoration: none;
}
.folio-date:hover { color: var(--accent); }
.folio-summary {
  margin-top: 2px;
  font-size: 0.94rem;
  color: var(--muted);
  line-height: 1.55;
}
.folio-text-card {
  padding: 24px 24px 22px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: var(--shadow-soft);
}
.folio-text-card .folio-title {
  font-size: 1.28rem;
  margin-bottom: 10px;
}
.single-entry,
.page-content {
  max-width: 46rem;
  margin: 0 auto;
}
.entry-photos .photo-tile {
  padding: 10px;
  background: var(--surface);
}
@media (max-width: 760px) {
  .folio-grid {
    grid-template-columns: 1fr;
    gap: 28px;
  }
}
`;

export const FOLIO_THEME: BuiltinTheme = {
  id: "folio",
  name: "Folio",
  manifest: {
    id: "folio",
    name: "Folio",
    description: "Wide exhibition gallery with framed photo plates and quiet placard captions.",
    author: "Sumi",
    version: "1.0.0",
    navigation: true,
    settings: [
      { key: "accentColor", label: "Accent colour", type: "color", default: "#1d6b78" },
      { key: "navigation", label: "Smooth page transitions", type: "boolean", default: true },
    ],
  },
  files: {
    ...EDITORIAL_THEME.files,
    "partials/post_card.liquid": postCardPartial,
    "home.liquid": homeLiquid,
    "styles.css": FOLIO_CSS,
  },
};
