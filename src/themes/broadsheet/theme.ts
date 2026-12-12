import { EDITORIAL_THEME, type BuiltinTheme } from "../editorial/theme.js";

const BASE_RULES = EDITORIAL_THEME.files["styles.css"]!.replace(
  /^:root\s*\{[\s\S]*?@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?\n\}\n/,
  ""
);

const headerPartial = `<div class="site-header-wrap broadsheet-masthead-wrap">
  <header class="site-header h-card broadsheet-masthead">
    <div class="broadsheet-dateline">
      <span class="broadsheet-edition">{{ site.author | escape }}</span>
      {% if themeDisplay.showFeedLinks %}<a class="nav-rss" href="/feed.xml" data-sumi-navigation="false">RSS Edition</a>{% endif %}
    </div>
    <a class="site-title u-url u-uid p-name broadsheet-title" href="/">{% if site.avatar %}<img class="site-avatar u-photo" src="{{ site.avatar | escape }}" alt="">{% endif %}<span>{{ site.title | escape }}</span></a>
    {% if site.description %}<p class="broadsheet-tagline p-note">{{ site.description | escape }}</p>{% endif %}
    <nav class="site-nav broadsheet-nav" aria-label="Site">
      {% if site.navigation.size > 0 %}
        {% for item in site.navigation %}<a href="{{ item.url | escape }}">{{ item.name | escape }}</a>{% endfor %}
      {% else %}
        {% for pageItem in pages %}<a href="{{ pageItem.urlPath | escape }}">{{ pageItem.title | default: pageItem.slug | escape }}</a>{% endfor %}
      {% endif %}
    </nav>
  </header>
</div>`;

const homeLiquid = `{% if themeDisplay.showCategories and categories.size > 0 %}
<nav class="topic-bar broadsheet-topics" aria-label="Categories">
  <span class="topic-label">Sections</span>
  <div class="topic-links">
    {% for cat in categories %}<a href="{{ cat.urlPath | escape }}">{{ cat.name | escape }}</a>{% endfor %}
  </div>
</nav>
{% endif %}
{% if posts.size > 0 %}
<section class="h-feed">
  <data class="p-name" value="{{ site.title | escape }}"></data>
  <data class="u-url" value="/"></data>
  {% if pagination.current == 1 %}
    {% assign lead = posts.first %}
    <article class="broadsheet-lead h-entry">
      <div class="broadsheet-lead-meta">
        <a class="post-meta u-url u-uid" href="{{ lead.urlPath | escape }}"><time class="dt-published" datetime="{{ lead.dateIso | escape }}">{{ lead.dateDisplay | escape }}</time></a>
        {% if themeDisplay.showCategories and lead.categoryLinks.size > 0 %}
          <span class="post-card-categories">{% for cat in lead.categoryLinks %}<a class="p-category" href="{{ cat.url | escape }}">{{ cat.name | escape }}</a>{% endfor %}</span>
        {% endif %}
      </div>
      {% if lead.title %}
        <h2 class="broadsheet-lead-heading"><a class="post-title u-url p-name" href="{{ lead.urlPath | escape }}">{{ lead.title | escape }}</a></h2>
      {% endif %}
      <span class="p-author h-card" hidden><a class="p-name u-url" href="/">{{ site.author | escape }}</a>{% if site.avatar %}<data class="u-photo" value="{{ site.avatar | escape }}"></data>{% endif %}</span>
      {% if lead.inReplyTo %}<a class="u-in-reply-to" hidden href="{{ lead.inReplyTo | escape }}"></a>{% endif %}
      {% if lead.photos.size > 0 %}
      <div class="photo-grid" data-count="{{ lead.photos.size }}">
        {% for photo in lead.photos %}<a class="photo-tile" href="{{ lead.urlPath | escape }}"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" loading="lazy" decoding="async"></a>{% endfor %}
      </div>
      {% endif %}
      {% if lead.videos.size > 0 %}
      <div class="video-list">
        {% for video in lead.videos %}<video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or lead.poster %} poster="{{ video.poster | default: lead.poster | escape }}"{% endif %}></video>{% endfor %}
      </div>
      {% endif %}
      {% if themeDisplay.homePostStyle == "full" %}
        <div class="e-content broadsheet-lead-summary">{{ lead.html }}</div>
      {% elsif lead.title and lead.excerptHtml %}
        <div class="p-summary broadsheet-lead-summary">{{ lead.excerptHtml }}</div>
        {% if lead.hasMore %}<p class="read-more"><a href="{{ lead.urlPath | escape }}">Read full piece <span class="read-more-arrow" aria-hidden="true">&rarr;</span></a></p>{% endif %}
      {% else %}
        <div class="e-content broadsheet-lead-summary">{{ lead.html }}</div>
      {% endif %}
    </article>
    {% if posts.size > 1 %}
    <ol class="post-list broadsheet-columns">
      {% for post in posts offset:1 %}
        {% render 'partials/post_card', post: post, site: site, themeDisplay: themeDisplay %}
      {% endfor %}
    </ol>
    {% endif %}
  {% else %}
    <ol class="post-list broadsheet-columns">
      {% for post in posts %}
        {% render 'partials/post_card', post: post, site: site, themeDisplay: themeDisplay %}
      {% endfor %}
    </ol>
  {% endif %}
</section>
{% else %}
<section class="single-entry">
  <p class="muted">No dispatches published yet.</p>
</section>
{% endif %}
{% render 'partials/pagination', pagination: pagination %}`;

const BROADSHEET_CSS = `:root {
  color-scheme: light dark;
  --background: #f6f2e9;
  --surface: #ece6d9;
  --surface-subtle: #f1ece0;
  --surface-hover: #e2dac9;
  --text: #171512;
  --text-secondary: #37332c;
  --muted: #655f55;
  --soft: #8d8578;
  --line: rgba(23, 21, 18, 0.14);
  --line-strong: rgba(23, 21, 18, 0.34);
  --accent: #1e3a5f;
  --accent-soft: rgba(30, 58, 95, 0.09);
  --link: #1e3a5f;
  --link-hover: #10233d;
  --selection: rgba(30, 58, 95, 0.15);
  --shadow-soft: none;
  --font-body: "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Georgia, serif;
  --font-heading: "Iowan Old Style", Baskerville, "Palatino Linotype", Georgia, serif;
  --font-ui: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --measure: 62rem;
  --radius: 2px;
  --image-radius: 2px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #131210;
    --surface: #1b1916;
    --surface-subtle: #171512;
    --surface-hover: #25221e;
    --text: #efeae0;
    --text-secondary: #cfc8bc;
    --muted: #9e9689;
    --soft: #756e64;
    --line: rgba(239, 234, 224, 0.13);
    --line-strong: rgba(239, 234, 224, 0.3);
    --accent: #7ca5d8;
    --accent-soft: rgba(124, 165, 216, 0.14);
    --link: #7ca5d8;
    --link-hover: #a7c5ea;
    --selection: rgba(124, 165, 216, 0.22);
  }
}
${BASE_RULES}
body {
  border-top: 0;
}
.broadsheet-masthead-wrap {
  background: var(--background);
  border-bottom: 3px double var(--line-strong);
}
.broadsheet-masthead {
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
  padding: 20px 0 18px;
}
.broadsheet-dateline {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
  font-family: var(--font-ui);
  font-size: 0.72rem;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--muted);
}
.broadsheet-dateline .nav-rss {
  color: var(--muted);
  text-decoration: none;
  border: 1px solid var(--line-strong);
  padding: 2px 9px;
  border-radius: 2px;
}
.broadsheet-dateline .nav-rss:hover {
  color: var(--accent);
  border-color: var(--accent);
}
.broadsheet-title {
  font-size: clamp(2.1rem, 5vw, 3.1rem);
  font-weight: 700;
  letter-spacing: -0.025em;
  line-height: 1.05;
  padding: 6px 0 2px;
}
.broadsheet-tagline {
  margin: 0;
  max-width: 42rem;
  font-style: italic;
  font-size: 0.96rem;
  color: var(--muted);
}
.broadsheet-nav {
  width: 100%;
  justify-content: center;
  margin-top: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
  text-transform: uppercase;
  letter-spacing: 0.07em;
  font-size: 0.74rem;
}
.broadsheet-nav a {
  border-radius: 2px;
  padding: 4px 10px;
}
.broadsheet-topics {
  justify-content: center;
  border-bottom: 1px solid var(--line-strong);
}
.broadsheet-topics a {
  border-radius: 2px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  font-size: 0.72rem;
}
.broadsheet-lead {
  padding: 36px 0 34px;
  border-bottom: 3px double var(--line-strong);
  max-width: 48rem;
  margin: 0 auto;
}
.broadsheet-lead-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-bottom: 12px;
  font-family: var(--font-ui);
  font-size: 0.75rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.broadsheet-lead-heading {
  margin: 0 0 16px;
  font-size: clamp(2rem, 4.4vw, 2.85rem);
  line-height: 1.1;
  letter-spacing: -0.025em;
}
.broadsheet-lead-summary {
  font-size: 1.12rem;
  line-height: 1.72;
}
.broadsheet-columns {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0;
  border-bottom: 1px solid var(--line-strong);
}
.broadsheet-columns .post-list-item {
  padding: 28px 28px 30px 0;
  border-bottom: 1px solid var(--line);
  border-right: 1px solid var(--line);
}
.broadsheet-columns .post-list-item:nth-child(2n) {
  padding-left: 28px;
  padding-right: 0;
  border-right: 0;
}
.broadsheet-columns .post-heading {
  font-size: clamp(1.3rem, 2.2vw, 1.55rem);
}
.post-date {
  text-transform: uppercase;
  letter-spacing: 0.06em;
  font-size: 0.72rem;
}
.post-card-categories a {
  border-radius: 2px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  font-size: 0.68rem;
}
.read-more a {
  border-radius: 2px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  font-size: 0.74rem;
}
.single-entry,
.page-content {
  max-width: 44rem;
  margin: 0 auto;
}
.entry-header {
  border-bottom: 3px double var(--line-strong);
}
.entry-header::after { display: none; }
.site-footer-wrap {
  background: var(--background);
  border-top: 3px double var(--line-strong);
}
@media (max-width: 780px) {
  .broadsheet-columns {
    grid-template-columns: 1fr;
  }
  .broadsheet-columns .post-list-item,
  .broadsheet-columns .post-list-item:nth-child(2n) {
    padding: 26px 0;
    border-right: 0;
  }
}
`;

export const BROADSHEET_THEME: BuiltinTheme = {
  id: "broadsheet",
  name: "Broadsheet",
  manifest: {
    id: "broadsheet",
    name: "Broadsheet",
    description: "Classic print masthead, featured lead story and two-column newspaper grid.",
    author: "Sumi",
    version: "1.0.0",
    navigation: true,
    settings: [
      { key: "accentColor", label: "Accent colour", type: "color", default: "#1e3a5f" },
      { key: "navigation", label: "Smooth page transitions", type: "boolean", default: true },
    ],
  },
  files: {
    ...EDITORIAL_THEME.files,
    "partials/header.liquid": headerPartial,
    "home.liquid": homeLiquid,
    "styles.css": BROADSHEET_CSS,
  },
};
