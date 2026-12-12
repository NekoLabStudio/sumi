import type { AppContext } from "../core/context.js";
import { consumeChallenge, saveChallenge } from "../db/auth.js";
import { resolveAdminAuth, resolveAuth } from "../auth/middleware.js";
import { backupKeyId } from "./crypto.js";
import { BackupError } from "./adapter.js";
import {
  deleteBackupTarget,
  deleteSnapshotForProvider,
  exportEncryptedSnapshotBytes,
  generateAndStoreBackupEncryptionKey,
  getAllBackupsStatus,
  getBackupEncryptionRecord,
  isBackupProvider,
  listSnapshotsForProvider,
  restoreBackupFromEncryptedBytes,
  restoreBackupFromProvider,
  runBackupForProvider,
  saveBackupTarget,
  type SaveBackupTargetInput,
} from "./engine.js";
import { GOOGLE_DRIVE_SCOPE, GOOGLE_TOKEN_URL } from "./gdrive.js";

function handleError(c: AppContext, error: unknown): Response {
  if (error instanceof BackupError) {
    const status = error.status >= 400 && error.status < 600 ? (error.status as 400 | 401 | 403 | 404 | 500) : 500;
    return c.json({ error: error.code, message: error.message }, status);
  }
  const message = error instanceof Error ? error.message : String(error);
  return c.json({ error: "backup_error", message }, 500);
}

export async function handleGetBackupsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const status = await getAllBackupsStatus(runtime.db);
  return c.json(status);
}

export async function handleGenerateBackupKeyApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  try {
    const existing = await getBackupEncryptionRecord(runtime.db);
    if (existing) {
      const body = (await c.req.json().catch(() => ({}))) as { confirmRotate?: boolean };
      if (body.confirmRotate !== true) {
        return c.json(
          {
            error: "key_already_configured",
            message: "A backup recovery key is already configured. Pass confirmRotate: true to rotate it.",
          },
          409
        );
      }
    }
    const generated = await generateAndStoreBackupEncryptionKey(runtime.db);
    return c.json(
      {
        keyId: await backupKeyId(generated.publicKeyJwk),
        recoveryKey: generated.recoveryKey,
        keyFingerprint: generated.keyFingerprint,
        createdAt: generated.createdAt,
      },
      201,
      { "cache-control": "no-store" }
    );
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handlePutBackupTargetApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const providerRaw = c.req.param("provider") ?? "";
  if (!isBackupProvider(providerRaw)) {
    return c.json({ error: "not_found", message: `Unknown backup provider '${providerRaw}'.` }, 404);
  }
  try {
    const body = (await c.req.json()) as SaveBackupTargetInput;
    const summary = await saveBackupTarget(runtime, providerRaw, body);
    return c.json({ target: summary });
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleDeleteBackupTargetApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const providerRaw = c.req.param("provider") ?? "";
  if (!isBackupProvider(providerRaw)) {
    return c.json({ error: "not_found" }, 404);
  }
  await deleteBackupTarget(runtime.db, providerRaw);
  return c.body(null, 204);
}

export async function handleRunBackupTargetApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const providerRaw = c.req.param("provider") ?? "";
  if (!isBackupProvider(providerRaw)) {
    return c.json({ error: "not_found" }, 404);
  }
  try {
    const origin = new URL(c.req.url).origin;
    const result = await runBackupForProvider(runtime, providerRaw, { origin });
    return c.json(result);
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleListBackupSnapshotsApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const providerRaw = c.req.param("provider") ?? "";
  if (!isBackupProvider(providerRaw)) {
    return c.json({ error: "not_found" }, 404);
  }
  try {
    const items = await listSnapshotsForProvider(runtime, providerRaw);
    return c.json({ items });
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleDeleteBackupSnapshotApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const providerRaw = c.req.param("provider") ?? "";
  const snapshotId = c.req.param("snapshotId") ?? "";
  if (!isBackupProvider(providerRaw) || !snapshotId) {
    return c.json({ error: "not_found" }, 404);
  }
  try {
    await deleteSnapshotForProvider(runtime, providerRaw, snapshotId);
    return c.body(null, 204);
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleRestoreBackupTargetApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const providerRaw = c.req.param("provider") ?? "";
  if (!isBackupProvider(providerRaw)) {
    return c.json({ error: "not_found" }, 404);
  }
  try {
    const body = (await c.req.json()) as { snapshotId?: string; recoveryKey?: string };
    if (!body.snapshotId || !body.recoveryKey) {
      return c.json({ error: "invalid_request", message: "snapshotId and recoveryKey are required." }, 400);
    }
    const result = await restoreBackupFromProvider(runtime, providerRaw, body.snapshotId, body.recoveryKey);
    return c.json(result);
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleDownloadEncryptedSnapshotApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  try {
    const includeCredentials = c.req.query("includeCredentials") === "1" || c.req.query("includeCredentials") === "true";
    const includeOwnerCredentials = ["1", "true"].includes(c.req.query("includeOwnerCredentials") ?? "");
    if (includeCredentials || includeOwnerCredentials) {
      const auth = await resolveAuth(c);
      if (!auth || (auth.kind !== "session" && auth.kind !== "bootstrap")) {
        return c.json(
          { error: "forbidden", message: "Interactive owner session required to export credentials." },
          403
        );
      }
    }
    const origin = new URL(c.req.url).origin;
    const { snapshotId, bytes } = await exportEncryptedSnapshotBytes(runtime, { includeCredentials, includeOwnerCredentials, origin });
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return new Response(buf, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="sumi-snapshot-${snapshotId}.enc"`,
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleRestoreEncryptedUploadApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  try {
    const form = await c.req.parseBody();
    const snapshot = form.snapshot;
    const recoveryKey = typeof form.recoveryKey === "string" ? form.recoveryKey.trim() : "";
    if (!(snapshot instanceof File) || !recoveryKey) {
      return c.json({ error: "invalid_request", message: "Choose a snapshot file and enter your recovery key." }, 400);
    }
    const result = await restoreBackupFromEncryptedBytes(
      runtime,
      new Uint8Array(await snapshot.arrayBuffer()),
      recoveryKey
    );
    return c.json(result);
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleStartGoogleDriveOAuthApi(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  try {
    const body = (await c.req.json()) as { clientId?: string; clientSecret?: string; folderName?: string };
    const clientId = body.clientId?.trim();
    const clientSecret = body.clientSecret?.trim();
    if (!clientId || !clientSecret) {
      return c.json(
        { error: "invalid_request", message: "Google OAuth Client ID and Client Secret are required." },
        400
      );
    }
    const origin = new URL(c.req.url).origin;
    const redirectUri = `${origin}/admin/settings/oauth/gdrive/callback`;
    const stateId = await saveChallenge(
      runtime.db,
      "gdrive_oauth",
      JSON.stringify({
        clientId,
        clientSecret,
        folderName: body.folderName?.trim() || "Sumi Backups",
        redirectUri,
      }),
      15
    );

    const authorizeUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("scope", GOOGLE_DRIVE_SCOPE);
    authorizeUrl.searchParams.set("access_type", "offline");
    authorizeUrl.searchParams.set("prompt", "consent");
    authorizeUrl.searchParams.set("state", stateId);

    return c.json({ authorizeUrl: authorizeUrl.toString(), redirectUri });
  } catch (error) {
    return handleError(c, error);
  }
}

export async function handleGoogleDriveOAuthCallback(c: AppContext): Promise<Response> {
  const runtime = c.get("runtime");
  const auth = await resolveAdminAuth(c);
  if (!auth) {
    // Come back to this callback after signing in so the connection still completes
    const url = new URL(c.req.url);
    return c.redirect(`/admin/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`, 302);
  }

  const errorParam = c.req.query("error");
  if (errorParam) {
    return c.redirect(`/admin/settings?gdrive_error=${encodeURIComponent(errorParam)}#backups`, 302);
  }

  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state) {
    return c.redirect("/admin/settings?gdrive_error=Missing+OAuth+code+or+state#backups", 302);
  }

  const rawState = await consumeChallenge(runtime.db, state, "gdrive_oauth");
  if (!rawState) {
    return c.redirect("/admin/settings?gdrive_error=OAuth+session+expired.+Try+again.#backups", 302);
  }

  try {
    const stateData = JSON.parse(rawState) as {
      clientId: string;
      clientSecret: string;
      folderName: string;
      redirectUri: string;
    };

    const params = new URLSearchParams({
      code,
      client_id: stateData.clientId,
      client_secret: stateData.clientSecret,
      redirect_uri: stateData.redirectUri,
      grant_type: "authorization_code",
    });

    const tokenRes = await runtime.fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        Accept: "application/json",
      },
      body: params.toString(),
    });

    if (!tokenRes.ok) {
      return c.redirect(`/admin/settings?gdrive_error=${encodeURIComponent(`Token exchange failed (${tokenRes.status})`)}#backups`, 302);
    }

    const tokenData = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!tokenData.access_token) {
      return c.redirect("/admin/settings?gdrive_error=Google+did+not+return+an+access+token#backups", 302);
    }

    await saveBackupTarget(runtime, "gdrive", {
      folderName: stateData.folderName,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token ?? null,
      expiresIn: tokenData.expires_in ?? null,
      clientId: stateData.clientId,
      clientSecret: stateData.clientSecret,
    });

    return c.redirect("/admin/settings?gdrive_connected=1#backups", 302);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return c.redirect(`/admin/settings?gdrive_error=${encodeURIComponent(message)}#backups`, 302);
  }
}
