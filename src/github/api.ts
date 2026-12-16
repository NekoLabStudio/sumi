import type { AppContext } from "../core/context.js";
import { getCustomTheme, updateThemeGitHubMetadata } from "../db/themes.js";
import {
  deleteGitHubConnection,
  getGitHubConnectionSummary,
  GitHubApiError,
  listAccessibleGitHubRepos,
  normalizeGitHubSubpath,
  saveGitHubConnection,
  type SaveGitHubConnectionInput,
} from "./client.js";
import { installThemeFromGitHub, syncGitHubTheme } from "./themes.js";

function handleError(c: AppContext, error: unknown): Response {
  if (error instanceof GitHubApiError) {
    const status =
      error.status >= 400 && error.status < 600
        ? (error.status as 400 | 401 | 403 | 404 | 500 | 503)
        : 500;
    return c.json({ error: error.code, message: error.message }, status);
  }
  const message = error instanceof Error ? error.message : String(error);
  return c.json({ error: "github_error", message }, 500);
}

export async function handleGetGitHubIntegrationApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const connection = await getGitHubConnectionSummary(runtime.db);
  return c.json({ connection });
}

export async function handlePutGitHubIntegrationApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  try {
    const body = (await c.req.json()) as Partial<SaveGitHubConnectionInput>;
    if (!body.accessToken || typeof body.accessToken !== "string") {
      return c.json({ error: "invalid_request", message: "accessToken is required." }, 400);
    }
    const connection = await saveGitHubConnection(runtime, {
      accessToken: body.accessToken,
      refreshToken: body.refreshToken ?? null,
      expiresIn: typeof body.expiresIn === "number" ? body.expiresIn : null,
      tokenExpiresAt: typeof body.tokenExpiresAt === "string" ? body.tokenExpiresAt : null,
      refreshTokenExpiresIn: typeof body.refreshTokenExpiresIn === "number" ? body.refreshTokenExpiresIn : null,
      refreshTokenExpiresAt: typeof body.refreshTokenExpiresAt === "string" ? body.refreshTokenExpiresAt : null,
      clientId: typeof body.clientId === "string" ? body.clientId : null,
      appSlug: typeof body.appSlug === "string" ? body.appSlug : null,
      authKind: body.authKind,
    });
    return c.json({ connection });
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleDeleteGitHubIntegrationApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  await deleteGitHubConnection(runtime.db);
  return c.body(null, 204);
}

export async function handleListGitHubReposApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  try {
    const result = await listAccessibleGitHubRepos(runtime);
    return c.json(result);
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleInstallGitHubThemeApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  try {
    const body = (await c.req.json()) as {
      repo?: string;
      branch?: string;
      path?: string;
      themeId?: string;
      name?: string;
      autoUpdate?: boolean;
      activate?: boolean;
    };
    if (!body.repo || typeof body.repo !== "string") {
      return c.json({ error: "invalid_request", message: "repo is required (e.g. owner/repo)." }, 400);
    }
    const theme = await installThemeFromGitHub(runtime, {
      repo: body.repo,
      branch: body.branch ?? null,
      path: body.path ?? null,
      themeId: body.themeId ?? null,
      name: body.name ?? null,
      autoUpdate: Boolean(body.autoUpdate),
      activate: Boolean(body.activate),
    });
    return c.json(theme, 201);
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handlePatchThemeApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  try {
    const existing = await getCustomTheme(runtime.db, id);
    if (!existing) return c.json({ error: "not_found" }, 404);
    const body = (await c.req.json()) as {
      autoUpdate?: boolean;
      githubAutoUpdate?: boolean;
      branch?: string;
      githubBranch?: string;
      path?: string | null;
      githubPath?: string | null;
    };

    const rawAuto = body.autoUpdate !== undefined ? body.autoUpdate : body.githubAutoUpdate;
    const rawBranch = body.branch !== undefined ? body.branch : body.githubBranch;
    const rawPath = body.path !== undefined ? body.path : body.githubPath;

    const updated = await updateThemeGitHubMetadata(runtime.db, id, {
      ...(rawAuto !== undefined ? { githubAutoUpdate: Boolean(rawAuto) } : {}),
      ...(rawBranch !== undefined ? { githubBranch: rawBranch.trim() || "main" } : {}),
      ...(rawPath !== undefined ? { githubPath: normalizeGitHubSubpath(rawPath) } : {}),
    });

    return c.json(updated);
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleSyncGitHubThemeApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  try {
    let force = false;
    try {
      const body = (await c.req.json()) as { force?: boolean };
      force = Boolean(body.force);
    } catch {
      // Optional JSON body
    }
    const result = await syncGitHubTheme(runtime, id, { force });
    return c.json(result);
  } catch (error) {
    return handleError(c, error);
  }
}
