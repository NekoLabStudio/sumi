import { EDITORIAL_THEME, type BuiltinTheme } from "../editorial/theme.js";

const BASE_RULES = EDITORIAL_THEME.files["styles.css"]!.replace(
  /^:root\s*\{[\s\S]*?@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?\n\}\n/,
  ""
);

const ZINE_CSS = `:root {
  color-scheme: light dark;
  --background: #f5f4ef;
  --surface: #ffffff;
  --surface-subtle: #eceae2;
  --surface-hover: #e2dfd5;
  --text: #141413;
  --text-secondary: #30302d;
  --muted: #5a5954;
  --soft: #85837c;
  --ink: #141413;
  --line: rgba(20, 20, 19, 0.16);
  --line-strong: #141413;
  --accent: #d94826;
  --accent-soft: rgba(217, 72, 38, 0.12);
  --link: #d94826;
  --link-hover: #9e2f16;
  --selection: rgba(217, 72, 38, 0.18);
  --shadow-soft: 4px 4px 0 var(--ink);
  --font-body: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  --font-heading: "Avenir Next", "Helvetica Neue", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  --font-ui: var(--font-heading);
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --measure: 64rem;
  --radius: 4px;
  --image-radius: 2px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #141413;
    --surface: #1e1e1c;
    --surface-subtle: #191917;
    --surface-hover: #282825;
    --text: #f5f4ef;
    --text-secondary: #d4d2c9;
    --muted: #9e9b91;
    --soft: #706e66;
    --ink: #f5f4ef;
    --line: rgba(245, 244, 239, 0.18);
    --line-strong: rgba(245, 244, 239, 0.78);
    --accent: #ff6b47;
    --accent-soft: rgba(255, 107, 71, 0.16);
    --link: #ff6b47;
    --link-hover: #ff947a;
    --selection: rgba(255, 107, 71, 0.24);
    --shadow-soft: 4px 4px 0 rgba(245, 244, 239, 0.35);
  }
}
${BASE_RULES}
body {
  border-top: 6px solid var(--accent);
  font-size: 1rem;
  line-height: 1.65;
}
.site-header-wrap {
  background: var(--background);
  border-bottom: 2px solid var(--line-strong);
}
.site-title {
  font-size: 1.55rem;
  font-weight: 800;
  letter-spacing: -0.035em;
  text-transform: uppercase;
}
.site-nav a {
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  font-size: 0.76rem;
  border-radius: 3px;
}
.site-nav a.nav-rss {
  border: 2px solid var(--line-strong);
  font-weight: 700;
}
.home-intro {
  border-bottom: 2px solid var(--line-strong);
}
.home-description {
  font-family: var(--font-heading);
  font-weight: 700;
  letter-spacing: -0.025em;
  font-size: clamp(1.35rem, 3vw, 1.75rem);
  line-height: 1.3;
}
.topic-bar {
  border-bottom: 2px solid var(--line-strong);
}
.topic-links a,
.post-card-categories a,
.categories a {
  border: 1.5px solid var(--line-strong);
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  font-size: 0.7rem;
  color: var(--text);
  background: var(--surface);
}
.post-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
  padding: 32px 0 36px;
}
.post-list-item {
  padding: 24px;
  background: var(--surface);
  border: 2px solid var(--line-strong);
  border-radius: var(--radius);
  box-shadow: var(--shadow-soft);
  transition: transform 140ms ease, box-shadow 140ms ease;
}
.post-list-item:first-child {
  grid-column: 1 / -1;
}
.post-list-item:last-child {
  border-bottom-color: var(--line-strong);
}
.post-list-item:hover {
  transform: translate(-2px, -2px);
  box-shadow: 6px 6px 0 var(--ink);
}
.post-heading {
  font-weight: 800;
  letter-spacing: -0.03em;
  line-height: 1.15;
}
.read-more a {
  border: 2px solid var(--line-strong);
  border-radius: 3px;
  background: var(--accent);
  color: #ffffff;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  font-size: 0.74rem;
}
.read-more a:hover {
  background: var(--text);
  color: var(--background);
}
.single-entry,
.page-content {
  max-width: 46rem;
  margin: 0 auto;
}
.entry-header {
  border-bottom: 2px solid var(--line-strong);
}
.entry-header::after { height: 4px; width: 64px; }
h1 {
  font-weight: 800;
  letter-spacing: -0.035em;
}
.site-footer-wrap {
  background: var(--background);
  border-top: 2px solid var(--line-strong);
}
@media (max-width: 760px) {
  .post-list {
    grid-template-columns: 1fr;
  }
}
`;

export const ZINE_THEME: BuiltinTheme = {
  id: "zine",
  name: "Zine",
  manifest: {
    id: "zine",
    name: "Zine",
    description: "Small-press Swiss risograph style with bold ink borders and offset cards.",
    author: "Sumi",
    version: "1.0.0",
    navigation: true,
    settings: [
      { key: "accentColor", label: "Accent colour", type: "color", default: "#d94826" },
      { key: "navigation", label: "Smooth page transitions", type: "boolean", default: true },
    ],
  },
  files: {
    ...EDITORIAL_THEME.files,
    "styles.css": ZINE_CSS,
  },
};
