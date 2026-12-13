import type { SiteSettings } from "../db/site.js";

export interface ThemeDisplayOptions {
  showReplies: boolean;
  showSyndicationLinks: boolean;
  homePostStyle: "excerpts" | "full";
  showFeedLinks: boolean;
  showCategories: boolean;
  fontStyle: "theme" | "serif" | "sans" | "mono";
}

export interface DerivedAccentPalette {
  light: string;
  lightHover: string;
  lightSoft: string;
  dark: string;
  darkHover: string;
  darkSoft: string;
}

const DARK_ONLY_THEMES = new Set(["nocturne"]);

const LIGHT_BG: [number, number, number] = [249, 246, 240]; // #f9f6f0
const DARK_BG: [number, number, number] = [20, 18, 16]; // #141210 (close to Nocturne #111013)

export function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1]!;
    const g = trimmed[2]!;
    const b = trimmed[3]!;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return null;
}

function hexToRgb(hex: string): [number, number, number] {
  const value = parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${clamp(r).toString(16).padStart(2, "0")}${clamp(g).toString(16).padStart(2, "0")}${clamp(b).toString(16).padStart(2, "0")}`;
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb: [number, number, number]): number {
  return 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
}

export function accentButtonText(hex: string): string {
  const rgb = hexToRgb(hex);
  return contrastRatio(rgb, [255, 255, 255]) >= contrastRatio(rgb, [0, 0, 0]) ? "#fff" : "#000";
}

export function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
}

function adjustForBackground(
  rgb: [number, number, number],
  bg: [number, number, number],
  direction: "darken" | "lighten",
  minContrast: number
): [number, number, number] {
  if (contrastRatio(rgb, bg) >= minContrast) return rgb;
  const [h, s, startL] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  // Slightly soften extreme saturation when lifting very dark tones onto a dark surface
  const adjustedS = direction === "lighten" && s > 0.72 ? 0.72 : s;
  let lo = direction === "darken" ? 0.05 : startL;
  let hi = direction === "darken" ? startL : 0.94;
  let best = hslToRgb(h, adjustedS, direction === "darken" ? lo : hi);

  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    const candidate = hslToRgb(h, adjustedS, mid);
    if (contrastRatio(candidate, bg) >= minContrast) {
      best = candidate;
      if (direction === "darken") {
        lo = mid;
      } else {
        hi = mid;
      }
    } else if (direction === "darken") {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}

function shiftLightness(rgb: [number, number, number], delta: number): [number, number, number] {
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const nextL = Math.max(0.06, Math.min(0.95, l + delta));
  return hslToRgb(h, s, nextL);
}

export function deriveThemeAccentPalette(rawHex: unknown): DerivedAccentPalette | null {
  const hex = normalizeHexColor(rawHex);
  if (!hex) return null;
  const base = hexToRgb(hex);

  const lightRgb = adjustForBackground(base, LIGHT_BG, "darken", 4.6);
  const lightHoverRgb = shiftLightness(lightRgb, -0.09);

  const darkRgb = adjustForBackground(base, DARK_BG, "lighten", 5.0);
  const darkHoverRgb = shiftLightness(darkRgb, 0.09);

  return {
    light: rgbToHex(...lightRgb),
    lightHover: rgbToHex(...lightHoverRgb),
    lightSoft: `rgba(${lightRgb[0]}, ${lightRgb[1]}, ${lightRgb[2]}, 0.11)`,
    dark: rgbToHex(...darkRgb),
    darkHover: rgbToHex(...darkHoverRgb),
    darkSoft: `rgba(${darkRgb[0]}, ${darkRgb[1]}, ${darkRgb[2]}, 0.16)`,
  };
}

export function resolveThemeDisplay(themeSettings: SiteSettings["themeSettings"] | undefined): ThemeDisplayOptions {
  const settings = themeSettings ?? {};
  const rawFont = typeof settings.fontStyle === "string" ? settings.fontStyle.trim().toLowerCase() : "theme";
  const fontStyle: ThemeDisplayOptions["fontStyle"] =
    rawFont === "serif" || rawFont === "sans" || rawFont === "mono" ? rawFont : "theme";
  return {
    showReplies: settings.showReplies !== false,
    showSyndicationLinks: settings.showSyndicationLinks !== false,
    homePostStyle: settings.homePostStyle === "full" ? "full" : "excerpts",
    showFeedLinks: settings.showFeedLinks !== false,
    showCategories: settings.showCategories !== false,
    fontStyle,
  };
}

function fontStackForStyle(style: ThemeDisplayOptions["fontStyle"]): string | null {
  switch (style) {
    case "serif":
      return '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, Georgia, serif';
    case "sans":
      return '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
    case "mono":
      return 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace';
    default:
      return null;
  }
}

/**
 * Generates an inline `<style>` block applying contrast-safe light/dark accent
 * overrides and optional typography overrides from `site.themeSettings`.
 */
export function buildThemeOverridesStyle(
  themeId: string,
  themeSettings: SiteSettings["themeSettings"] | undefined
): string {
  const settings = themeSettings ?? {};
  const palette = deriveThemeAccentPalette(settings.accentColor);
  const display = resolveThemeDisplay(settings);
  const fontStack = fontStackForStyle(display.fontStyle);

  const rootDecls: string[] = [];
  const darkDecls: string[] = [];

  if (palette) {
    if (DARK_ONLY_THEMES.has(themeId)) {
      rootDecls.push(
        `--accent: ${palette.dark}`,
        `--accent-soft: ${palette.darkSoft}`,
        `--link: ${palette.dark}`,
        `--link-hover: ${palette.darkHover}`,
        `--sumi-progress-color: ${palette.dark}`
      );
    } else {
      rootDecls.push(
        `--accent: ${palette.light}`,
        `--accent-soft: ${palette.lightSoft}`,
        `--link: ${palette.light}`,
        `--link-hover: ${palette.lightHover}`,
        `--sumi-progress-color: ${palette.light}`
      );
      darkDecls.push(
        `--accent: ${palette.dark}`,
        `--accent-soft: ${palette.darkSoft}`,
        `--link: ${palette.dark}`,
        `--link-hover: ${palette.darkHover}`,
        `--sumi-progress-color: ${palette.dark}`
      );
    }
  }

  if (fontStack) {
    rootDecls.push(`--font-body: ${fontStack}`, `--font-heading: ${fontStack}`);
  }

  if (rootDecls.length === 0 && darkDecls.length === 0) return "";

  const rules: string[] = [];
  if (rootDecls.length > 0) {
    rules.push(`:root { ${rootDecls.join("; ")}; }`);
  }
  if (darkDecls.length > 0) {
    rules.push(`@media (prefers-color-scheme: dark) { :root { ${darkDecls.join("; ")}; } }`);
  }
  return `<style>${rules.join(" ")}</style>`;
}
