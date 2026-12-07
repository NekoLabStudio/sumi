import type { Database } from "../ports/index.js";
import { getCustomTheme, listCustomThemes, type StoredThemeStaticFile, type ThemeManifest } from "../db/themes.js";
import { EDITORIAL_THEME, type BuiltinTheme } from "./editorial/theme.js";
import { MINIMAL_THEME } from "./minimal/theme.js";
import { BROADSHEET_THEME } from "./broadsheet/theme.js";
import { FOLIO_THEME } from "./folio/theme.js";
import { NOTEBOOK_THEME } from "./notebook/theme.js";
import { TERMINAL_THEME } from "./terminal/theme.js";
import { NOCTURNE_THEME } from "./nocturne/theme.js";
import { ZINE_THEME } from "./zine/theme.js";

export type { BuiltinTheme };

export interface ResolvedTheme {
  id: string;
  name: string;
  source: "builtin" | "custom" | "github";
  manifest: ThemeManifest;
  files: Record<string, string>;
  staticFiles: Record<string, StoredThemeStaticFile>;
  cacheKey: string;
}

const BUILTIN_THEMES: BuiltinTheme[] = [
  EDITORIAL_THEME,
  MINIMAL_THEME,
  BROADSHEET_THEME,
  FOLIO_THEME,
  NOTEBOOK_THEME,
  TERMINAL_THEME,
  NOCTURNE_THEME,
  ZINE_THEME,
];

export const BUILTIN_THEME_IDS = new Set(BUILTIN_THEMES.map((t) => t.id));

export function isBuiltinThemeId(id: string): boolean {
  return BUILTIN_THEME_IDS.has(id);
}

export function getBuiltinTheme(id: string): BuiltinTheme | undefined {
  return BUILTIN_THEMES.find((t) => t.id === id);
}

export function listBuiltinThemes(): BuiltinTheme[] {
  return BUILTIN_THEMES;
}

export async function listAllThemes(db: Database): Promise<
  Array<{
    id: string;
    name: string;
    source: "builtin" | "custom" | "github";
    manifest: ThemeManifest;
    githubRepo?: string | null;
    githubBranch?: string | null;
    githubPath?: string | null;
    githubCommitSha?: string | null;
    githubAutoUpdate?: boolean;
    githubLastCheckedAt?: string | null;
    githubLastError?: string | null;
    updatedAt?: string;
  }>
> {
  const custom = await listCustomThemes(db);
  return [
    ...BUILTIN_THEMES.map((t) => ({
      id: t.id,
      name: t.name,
      source: "builtin" as const,
      manifest: t.manifest,
    })),
    ...custom.map((t) => ({
      id: t.id,
      name: t.name,
      source: t.source,
      manifest: t.manifest,
      githubRepo: t.githubRepo,
      githubBranch: t.githubBranch,
      githubPath: t.githubPath,
      githubCommitSha: t.githubCommitSha,
      githubAutoUpdate: t.githubAutoUpdate,
      githubLastCheckedAt: t.githubLastCheckedAt,
      githubLastError: t.githubLastError,
      updatedAt: t.updatedAt,
    })),
  ];
}

export async function resolveTheme(db: Database, themeId: string): Promise<ResolvedTheme> {
  const custom = await getCustomTheme(db, themeId);
  if (custom) {
    return {
      id: custom.id,
      name: custom.name,
      source: custom.source,
      manifest: custom.manifest,
      files: {
        // Fall back to editorial templates for any template not overridden by the custom theme
        ...EDITORIAL_THEME.files,
        ...custom.files,
      },
      staticFiles: custom.staticFiles,
      cacheKey: custom.versionHash,
    };
  }

  const builtin = BUILTIN_THEMES.find((t) => t.id === themeId) ?? EDITORIAL_THEME;
  return {
    id: builtin.id,
    name: builtin.name,
    source: "builtin",
    manifest: builtin.manifest,
    files: builtin.files,
    staticFiles: {},
    cacheKey: builtin.manifest.version ?? "1",
  };
}
