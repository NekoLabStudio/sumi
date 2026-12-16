import { EDITORIAL_THEME, type BuiltinTheme } from "../editorial/theme.js";

const BASE_RULES = EDITORIAL_THEME.files["styles.css"]!.replace(
  /^:root\s*\{[\s\S]*?@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?\n\}\n/,
  ""
);

const headerPartial = `<div class="site-header-wrap nocturne-header-wrap">
  <header class="site-header h-card nocturne-header">
    <a class="site-title u-url u-uid p-name nocturne-title" href="/">{% if site.avatar %}<img class="site-avatar u-photo" src="{{ site.avatar | escape }}" alt="">{% endif %}<span>{{ site.title | escape }}</span></a>
    {% if site.description %}<data class="p-note" value="{{ site.description | escape }}"></data>{% endif %}
    <nav class="site-nav nocturne-nav" aria-label="Site">
      {% if site.navigation.size > 0 %}
        {% for item in site.navigation %}<a href="{{ item.url | escape }}">{{ item.name | escape }}</a>{% endfor %}
      {% else %}
        {% for pageItem in pages %}<a href="{{ pageItem.urlPath | escape }}">{{ pageItem.title | default: pageItem.slug | escape }}</a>{% endfor %}
      {% endif %}
      {% if themeDisplay.showFeedLinks %}<a class="nav-rss" href="/feed.xml" data-sumi-navigation="false">RSS</a>{% endif %}
    </nav>
  </header>
</div>`;

const NOCTURNE_CSS = `:root {
  color-scheme: dark;
  --background: #111013;
  --surface: #19181d;
  --surface-subtle: #151419;
  --surface-hover: #232129;
  --text: #ece6dc;
  --text-secondary: #cbc3b7;
  --muted: #938b80;
  --soft: #6a635b;
  --line: rgba(236, 230, 220, 0.09);
  --line-strong: rgba(200, 162, 90, 0.32);
  --accent: #c8a25a;
  --accent-soft: rgba(200, 162, 90, 0.13);
  --link: #d4b26e;
  --link-hover: #f0d79e;
  --selection: rgba(200, 162, 90, 0.24);
  --shadow-soft: 0 12px 32px rgba(0, 0, 0, 0.38);
  --font-body: "Iowan Old Style", "Palatino Linotype", Georgia, serif;
  --font-heading: "Iowan Old Style", Baskerville, Georgia, serif;
  --font-ui: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --measure: 46rem;
  --radius: 12px;
  --image-radius: 10px;
}
${BASE_RULES}
body {
  border-top: 2px solid var(--accent);
}
.nocturne-header-wrap {
  background: var(--background);
  border-bottom: 1px solid var(--line);
}
.nocturne-header {
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 14px;
  padding: 36px 0 26px;
}
.nocturne-title {
  font-size: clamp(1.75rem, 3.8vw, 2.25rem);
  letter-spacing: 0.01em;
}
.nocturne-nav {
  justify-content: center;
}
.home-intro {
  text-align: center;
  padding: 34px 0 30px;
}
.home-description,
.home-bio {
  margin-left: auto;
  margin-right: auto;
}
.social-links,
.topic-bar {
  justify-content: center;
}
.post-list {
  display: grid;
  gap: 20px;
  padding: 30px 0 24px;
}
.post-list-item {
  padding: 28px 30px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: var(--shadow-soft);
}
.post-list-item:last-child {
  border-bottom-color: var(--line);
}
.post-list-item:hover {
  border-color: var(--line-strong);
}
.photo-tile {
  border-color: var(--line);
}
.site-footer-wrap {
  background: var(--surface-subtle);
}
@media (max-width: 640px) {
  .post-list-item {
    padding: 22px 20px;
  }
}
`;

export const NOCTURNE_THEME: BuiltinTheme = {
  id: "nocturne",
  name: "Nocturne",
  manifest: {
    id: "nocturne",
    name: "Nocturne",
    description: "Dark-first midnight salon with warm brass hairlines and framed cards.",
    author: "Sumi",
    version: "1.0.0",
    navigation: true,
    settings: [
      { key: "accentColor", label: "Accent colour", type: "color", default: "#c8a25a" },
      { key: "navigation", label: "Smooth page transitions", type: "boolean", default: true },
    ],
  },
  files: {
    ...EDITORIAL_THEME.files,
    "partials/header.liquid": headerPartial,
    "styles.css": NOCTURNE_CSS,
  },
};
