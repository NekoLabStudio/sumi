import { EDITORIAL_THEME, type BuiltinTheme } from "../editorial/theme.js";

const MINIMAL_CSS = `:root {
  color-scheme: light dark;
  --background: #ffffff;
  --surface: #f5f5f4;
  --surface-subtle: #fafaf9;
  --surface-hover: #e7e5e4;
  --text: #18181b;
  --text-secondary: #3f3f46;
  --muted: #71717a;
  --soft: #a1a1aa;
  --line: rgba(24, 24, 27, 0.09);
  --line-strong: rgba(24, 24, 27, 0.18);
  --accent: #18181b;
  --accent-soft: rgba(24, 24, 27, 0.07);
  --link: #18181b;
  --link-hover: #52525b;
  --selection: rgba(24, 24, 27, 0.14);
  --shadow-soft: 0 1px 2px rgba(0, 0, 0, 0.04);
  --font-body: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  --font-heading: var(--font-body);
  --font-ui: var(--font-body);
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --measure: 40rem;
  --radius: 8px;
  --image-radius: 8px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #09090b;
    --surface: #18181b;
    --surface-subtle: #111113;
    --surface-hover: #27272a;
    --text: #f4f4f5;
    --text-secondary: #d4d4d8;
    --muted: #a1a1aa;
    --soft: #71717a;
    --line: rgba(244, 244, 245, 0.1);
    --line-strong: rgba(244, 244, 245, 0.2);
    --accent: #f4f4f5;
    --accent-soft: rgba(244, 244, 245, 0.1);
    --link: #f4f4f5;
    --link-hover: #a1a1aa;
    --selection: rgba(244, 244, 245, 0.2);
  }
}
${EDITORIAL_THEME.files["styles.css"]!.replace(/^:root\s*\{[\s\S]*?@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?\n\}\n/, "")}
body { border-top: 0; }
.site-header-wrap, .site-footer-wrap { background: transparent; }
`;

export const MINIMAL_THEME: BuiltinTheme = {
  id: "minimal",
  name: "Minimal",
  manifest: {
    id: "minimal",
    name: "Minimal",
    description: "Clean monochrome sans-serif theme focused purely on reading.",
    author: "Sumi",
    version: "1.0.0",
    navigation: true,
    settings: [
      { key: "accentColor", label: "Accent colour", type: "color", default: "#18181b" },
      { key: "navigation", label: "Smooth page transitions", type: "boolean", default: true },
    ],
  },
  files: {
    ...EDITORIAL_THEME.files,
    "styles.css": MINIMAL_CSS,
  },
};
