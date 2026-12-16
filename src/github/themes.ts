import type { SumiRuntime } from "../ports/index.js";
import {
  getCustomTheme,
  listCustomThemes,
  saveCustomTheme,
  updateThemeGitHubMetadata,
  type StoredTheme,
  type ThemeManifest,
} from "../db/themes.js";
import { updateSiteSettings } from "../db/site.js";
import {
  decodeBase64Utf8,
  GitHubApiError,
  githubApiJson,
  normalizeGitHubRepo,
  normalizeGitHubSubpath,
} from "./client.js";
import {
  encodeThemeBinaryFromBase64,
  isAllowedThemeFile,
  isBinaryThemeFile,
  MAX_THEME_FILE_BYTES,
  MAX_THEME_FILES,
} from "../themes/files.js";
import { BUILTIN_THEME_IDS } from "../themes/registry.js";

export const GITHUB_THEME_CHECK_INTERVAL_MS = 30 * 60 * 1000;

interface GitHubRepoResponse {
  full_name: string;
  name: string;
  description?: string | null;
  default_branch?: string;
  owner?: { login?: string };
}

interface GitHubBranchResponse {
  name: string;
  commit: {
    sha: string;
    commit: {
      tree: {
        sha: string;
      };
    };
  };
}

interface GitHubTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
}

interface GitHubTreeResponse {
  sha: string;
  truncated?: boolean;
  tree: GitHubTreeEntry[];
}

interface GitHubBlobResponse {
  sha: string;
  encoding: string;
  content: string;
  size?: number;
}

function sanitizeThemeId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "github-theme";
}

async function fetchThemeSnapshotFromGitHub(
  runtime: SumiRuntime,
  options: {
    repo: string;
    branch?: string | null;
    path?: string | null;
    nowIso?: string;
  }
): Promise<{
  repo: string;
  branch: string;
  path: string | null;
  commitSha: string;
  files: Record<string, string>;
  manifestFromFile: Partial<ThemeManifest>;
  repoMeta: GitHubRepoResponse;
}> {
  const repo = normalizeGitHubRepo(options.repo);
  if (!repo) {
    throw new GitHubApiError("Enter a GitHub repository in owner/repo format.", 400, "invalid_repo");
  }
  const subpath = normalizeGitHubSubpath(options.path);

  const repoMeta = await githubApiJson<GitHubRepoResponse>(runtime, `/repos/${repo}`, {
    requireAuth: false,
    nowIso: options.nowIso,
  });

  const branch = options.branch?.trim() || repoMeta.default_branch || "main";
  const branchInfo = await githubApiJson<GitHubBranchResponse>(
    runtime,
    `/repos/${repo}/branches/${encodeURIComponent(branch)}`,
    { requireAuth: false, nowIso: options.nowIso }
  );

  const commitSha = branchInfo.commit.sha;
  const treeSha = branchInfo.commit.commit.tree.sha;
  const treeRes = await githubApiJson<GitHubTreeResponse>(
    runtime,
    `/repos/${repo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
    { requireAuth: false, nowIso: options.nowIso }
  );

  const prefix = subpath ? `${subpath}/` : "";
  const candidates: Array<{ relPath: string; sha: string }> = [];

  for (const entry of treeRes.tree) {
    if (entry.type !== "blob") continue;
    if (typeof entry.size === "number" && entry.size > MAX_THEME_FILE_BYTES) continue;
    let relPath = entry.path;
    if (prefix) {
      if (!entry.path.startsWith(prefix)) continue;
      relPath = entry.path.slice(prefix.length);
    }
    if (!isAllowedThemeFile(relPath)) continue;
    candidates.push({ relPath, sha: entry.sha });
    if (candidates.length >= MAX_THEME_FILES) break;
  }

  if (candidates.length === 0) {
    throw new GitHubApiError(
      subpath
        ? `No theme files found in ${repo} under '${subpath}'.`
        : `No theme files found in ${repo}.`,
      400,
      "no_theme_files"
    );
  }

  const files: Record<string, string> = {};
  let manifestFromFile: Partial<ThemeManifest> = {};

  for (const item of candidates) {
    const blob = await githubApiJson<GitHubBlobResponse>(
      runtime,
      `/repos/${repo}/git/blobs/${encodeURIComponent(item.sha)}`,
      { requireAuth: false, nowIso: options.nowIso }
    );
    if (isBinaryThemeFile(item.relPath)) {
      files[item.relPath] =
        blob.encoding === "base64"
          ? encodeThemeBinaryFromBase64(blob.content)
          : encodeThemeBinaryFromBase64(btoa(blob.content));
      continue;
    }
    const content = blob.encoding === "base64" ? decodeBase64Utf8(blob.content) : blob.content;
    if (item.relPath === "theme.json") {
      try {
        manifestFromFile = JSON.parse(content) as Partial<ThemeManifest>;
      } catch {
        throw new GitHubApiError("theme.json in this repository is not valid JSON.", 400, "invalid_theme_manifest");
      }
      continue;
    }
    files[item.relPath] = content;
  }

  const hasTemplateOrCss = Object.keys(files).some((k) => k.endsWith(".liquid") || k === "style.css" || k.endsWith("/style.css"));
  if (!hasTemplateOrCss) {
    throw new GitHubApiError(
      "Repository does not contain any .liquid templates or style.css.",
      400,
      "no_theme_templates"
    );
  }

  return {
    repo,
    branch,
    path: subpath,
    commitSha,
    files,
    manifestFromFile,
    repoMeta,
  };
}

export interface InstallGitHubThemeInput {
  repo: string;
  branch?: string | null;
  path?: string | null;
  themeId?: string | null;
  name?: string | null;
  autoUpdate?: boolean;
  activate?: boolean;
}

export async function installThemeFromGitHub(
  runtime: SumiRuntime,
  input: InstallGitHubThemeInput,
  nowIso = new Date().toISOString()
): Promise<StoredTheme> {
  if (!runtime.media) {
    throw new GitHubApiError(
      "Custom themes require media storage (Cloudflare R2 on Cloudflare Workers).",
      503,
      "media_storage_not_configured"
    );
  }
  const snapshot = await fetchThemeSnapshotFromGitHub(runtime, {
    repo: input.repo,
    branch: input.branch,
    path: input.path,
    nowIso,
  });

  const fallbackName =
    input.name?.trim() ||
    snapshot.manifestFromFile.name?.trim() ||
    (snapshot.path ? snapshot.path.split("/").pop() : null) ||
    snapshot.repoMeta.name ||
    snapshot.repo.split("/")[1] ||
    "GitHub theme";

  let themeId = sanitizeThemeId(
    input.themeId?.trim() ||
      snapshot.manifestFromFile.id?.trim() ||
      fallbackName
  );
  if (BUILTIN_THEME_IDS.has(themeId)) {
    themeId = `github-${themeId}`;
  }

  const manifest: ThemeManifest = {
    id: themeId,
    name: fallbackName,
    description: snapshot.manifestFromFile.description ?? snapshot.repoMeta.description ?? undefined,
    author: snapshot.manifestFromFile.author ?? snapshot.repoMeta.owner?.login ?? undefined,
    version: snapshot.manifestFromFile.version ?? "1.0.0",
    navigation: snapshot.manifestFromFile.navigation ?? true,
    feedAccentColor: snapshot.manifestFromFile.feedAccentColor ?? null,
    settings: snapshot.manifestFromFile.settings ?? [],
    ...(snapshot.manifestFromFile.collections ? { collections: snapshot.manifestFromFile.collections } : {}),
  };

  const saved = await saveCustomTheme(runtime.db, runtime.media, {
    id: themeId,
    name: fallbackName,
    source: "github",
    manifest,
    files: snapshot.files,
    githubRepo: snapshot.repo,
    githubBranch: snapshot.branch,
    githubPath: snapshot.path,
    githubCommitSha: snapshot.commitSha,
    githubAutoUpdate: Boolean(input.autoUpdate),
    githubLastCheckedAt: nowIso,
    githubLastError: null,
  });

  if (input.activate) {
    await updateSiteSettings(runtime.db, { themeId: saved.id });
  }

  return saved;
}

export interface SyncGitHubThemeResult {
  updated: boolean;
  commitSha: string;
  theme: StoredTheme;
}

export async function syncGitHubTheme(
  runtime: SumiRuntime,
  themeId: string,
  options: { force?: boolean; nowIso?: string } = {}
): Promise<SyncGitHubThemeResult> {
  if (!runtime.media) {
    throw new GitHubApiError(
      "Custom themes require media storage (Cloudflare R2 on Cloudflare Workers).",
      503,
      "media_storage_not_configured"
    );
  }
  const nowIso = options.nowIso ?? new Date().toISOString();
  const existing = await getCustomTheme(runtime.db, themeId);
  if (!existing || existing.source !== "github" || !existing.githubRepo) {
    throw new GitHubApiError("GitHub theme not found.", 404, "not_found");
  }

  const branch = existing.githubBranch || "main";
  try {
    const branchInfo = await githubApiJson<GitHubBranchResponse>(
      runtime,
      `/repos/${existing.githubRepo}/branches/${encodeURIComponent(branch)}`,
      { requireAuth: false, nowIso }
    );
    const headSha = branchInfo.commit.sha;

    // Older Workers dropped feedAccentColor even when it was present in theme.json.
    // Re-read those snapshots once. An explicit null records a checked, unset colour.
    const manifestIsCurrent = existing.manifest.feedAccentColor !== undefined;
    if (!options.force && manifestIsCurrent && existing.githubCommitSha === headSha) {
      const touched = await updateThemeGitHubMetadata(runtime.db, themeId, {
        githubLastCheckedAt: nowIso,
        githubLastError: null,
      });
      return {
        updated: false,
        commitSha: headSha,
        theme: touched ?? existing,
      };
    }

    const snapshot = await fetchThemeSnapshotFromGitHub(runtime, {
      repo: existing.githubRepo,
      branch,
      path: existing.githubPath,
      nowIso,
    });

    const nextName = snapshot.manifestFromFile.name?.trim() || existing.name;
    const manifest: ThemeManifest = {
      id: existing.id,
      name: nextName,
      description: snapshot.manifestFromFile.description ?? existing.manifest.description,
      author: snapshot.manifestFromFile.author ?? existing.manifest.author,
      version: snapshot.manifestFromFile.version ?? existing.manifest.version ?? "1.0.0",
      navigation: snapshot.manifestFromFile.navigation ?? existing.manifest.navigation ?? true,
      feedAccentColor: snapshot.manifestFromFile.feedAccentColor ?? null,
      settings: snapshot.manifestFromFile.settings ?? existing.manifest.settings ?? [],
      ...(snapshot.manifestFromFile.collections !== undefined
        ? { collections: snapshot.manifestFromFile.collections }
        : existing.manifest.collections
          ? { collections: existing.manifest.collections }
          : {}),
    };

    const saved = await saveCustomTheme(runtime.db, runtime.media, {
      id: existing.id,
      name: nextName,
      source: "github",
      manifest,
      files: snapshot.files,
      githubRepo: snapshot.repo,
      githubBranch: snapshot.branch,
      githubPath: snapshot.path,
      githubCommitSha: snapshot.commitSha,
      githubAutoUpdate: existing.githubAutoUpdate,
      githubLastCheckedAt: nowIso,
      githubLastError: null,
    });

    return {
      updated: true,
      commitSha: snapshot.commitSha,
      theme: saved,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateThemeGitHubMetadata(runtime.db, themeId, {
      githubLastCheckedAt: nowIso,
      githubLastError: message,
    });
    throw error;
  }
}

export async function runAutoUpdateGitHubThemes(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<number> {
  if (!runtime.media) return 0;
  const themes = await listCustomThemes(runtime.db);
  const nowMs = Date.parse(nowIso);
  let updatedCount = 0;

  for (const theme of themes) {
    if (theme.source !== "github" || !theme.githubAutoUpdate || !theme.githubRepo) continue;
    if (theme.githubLastCheckedAt) {
      const checkedMs = Date.parse(theme.githubLastCheckedAt);
      if (Number.isFinite(checkedMs) && nowMs - checkedMs < GITHUB_THEME_CHECK_INTERVAL_MS) {
        continue;
      }
    }
    try {
      const res = await syncGitHubTheme(runtime, theme.id, { force: false, nowIso });
      if (res.updated) updatedCount += 1;
    } catch {
      // Error is persisted on the theme record; never abort other themes or cron tasks.
    }
  }

  return updatedCount;
}
