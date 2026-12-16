import { randomBytes } from "node:crypto";
import { chmod, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { SUMI_VERSION } from "../env.js";
import { createStandaloneRuntime } from "../adapters/standalone/runtime.js";
import { runMigrations } from "../db/migrations.js";
import {
  downloadAndVerifyWorkerBundle,
  fetchLatestCompatibleReleaseFromNetwork,
  isNewerCompatibleVersion,
  parseExpectedSha256,
  sha256HexBytes,
  uploadCloudflareWorkerPreservingBindings,
  type UpdateStatusSummary,
} from "../updates/engine.js";
import { canonicalReleaseAssetUrl, verifyEd25519Signature } from "../updates/signing.js";
import { resolveSiteTarget, SumiRemoteClient } from "./config.js";

type Flags = Record<string, string | boolean>;

function strFlag(flags: Flags, key: string, envKey?: string): string | undefined {
  const v = flags[key];
  if (typeof v === "string" && v.trim().length > 0) return v.trim();
  if (envKey && process.env[envKey]?.trim()) return process.env[envKey]!.trim();
  return undefined;
}

export function detectBinaryAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  if (platform === "darwin" && arch === "arm64") return "sumi-darwin-arm64";
  if (platform === "linux" && arch === "x64") return "sumi-linux-x64";
  if (platform === "linux" && arch === "arm64") return "sumi-linux-arm64";
  if (platform === "win32" && arch === "x64") return "sumi-windows-x64.exe";
  return null;
}

export async function cmdMigrate(flags: Flags): Promise<void> {
  const dataDir = resolve(strFlag(flags, "data-dir", "SUMI_DATA_DIR") ?? "./data");
  const handle = await createStandaloneRuntime({
    dataDir,
    enableAlarmTimers: false,
    enableImageProcessing: false,
  });
  try {
    const { applied } = await runMigrations(handle.runtime.db);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, dataDir, applied }, null, 2));
      return;
    }
    if (applied.length === 0) {
      console.log(`Database in ${dataDir} is already up to date.`);
    } else {
      console.log(`Applied ${applied.length} migration${applied.length === 1 ? "" : "s"} in ${dataDir}: ${applied.join(", ")}`);
    }
  } finally {
    await handle.close();
  }
}

async function runPostUpdateRemoteMigrate(client: SumiRemoteClient): Promise<string[]> {
  // Retry briefly while Cloudflare finishes rolling the new Worker isolate across edges.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await client.json<{ applied?: string[] }>("/api/v1/admin/migrate", { method: "POST" });
      return res.applied ?? [];
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Could not verify database migrations after update.");
}

async function updateCloudflareWorker(
  flags: Flags,
  fetchImpl: typeof fetch,
  options: { publicKeySpkiB64?: string } = {}
): Promise<void> {
  const checkOnly = Boolean(flags.check);
  const force = Boolean(flags.force);
  const accountId = strFlag(flags, "account-id", "CLOUDFLARE_ACCOUNT_ID");
  const workerName =
    strFlag(flags, "worker-name") ??
    (typeof flags.worker === "string" ? flags.worker.trim() : undefined) ??
    process.env.CLOUDFLARE_WORKER_NAME?.trim();
  const cfToken = strFlag(flags, "cf-token", "CLOUDFLARE_API_TOKEN");
  const explicitSiteUrl = strFlag(flags, "site-url", "SITE_URL");

  // Try resolving a connected Sumi site (optional when direct CF flags are given)
  let remoteClient: SumiRemoteClient | null = null;
  let remoteUrl: string | null = explicitSiteUrl ?? null;
  try {
    const target = await resolveSiteTarget(flags);
    remoteClient = new SumiRemoteClient(target);
    remoteUrl = target.url;
  } catch {
    // OK if direct Cloudflare flags were provided
  }

  // Path 1: Connected site with server-side self-update configured (and no explicit CF override)
  if (remoteClient && (!accountId || !workerName || !cfToken)) {
    const status = await remoteClient.json<UpdateStatusSummary>("/api/v1/updates?refresh=1");
    if (checkOnly) {
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(`Site version:   ${status.currentVersion} (${status.runtime})`);
      console.log(`Latest version: ${status.latest?.version ?? "unknown"}`);
      console.log(`Status:         ${status.updateAvailable ? "Update available" : "Up to date"}`);
      return;
    }

    if (status.runtime !== "cloudflare") {
      throw new Error(
        `Connected site runs on '${status.runtime}', not Cloudflare Workers. Run 'sumi update' on the server host to update the binary.`
      );
    }

    if (!status.updateAvailable && !force) {
      const applied = await runPostUpdateRemoteMigrate(remoteClient);
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, updated: false, version: status.currentVersion, migrationsApplied: applied }, null, 2));
        return;
      }
      console.log(`Cloudflare Worker at ${remoteUrl} is already on Sumi ${status.currentVersion}.`);
      return;
    }

    if (!status.selfUpdate.configured) {
      throw new Error(
        "This Worker does not have self-update credentials saved. Pass --account-id, --worker-name and --cf-token (or set CLOUDFLARE_API_TOKEN), or enable automatic website updates in /admin/settings."
      );
    }

    const appliedRes = await remoteClient.json<{
      ok: boolean;
      updated: boolean;
      fromVersion: string;
      toVersion: string;
    }>("/api/v1/updates/apply", {
      method: "POST",
      body: JSON.stringify({ force }),
    });

    const migrations = await runPostUpdateRemoteMigrate(remoteClient);
    if (flags.json) {
      console.log(JSON.stringify({ ...appliedRes, migrationsApplied: migrations }, null, 2));
      return;
    }
    console.log(`Updated Worker at ${remoteUrl} from ${appliedRes.fromVersion} to ${appliedRes.toVersion}.`);
    if (migrations.length > 0) {
      console.log(`Applied ${migrations.length} database migration(s): ${migrations.join(", ")}`);
    } else {
      console.log("Database migrations verified (up to date).");
    }
    return;
  }

  // Path 2: Direct Cloudflare Workers upload via REST API (no Wrangler needed)
  if (!accountId || !workerName || !cfToken) {
    throw new Error(
      "Updating a Cloudflare Worker directly requires --account-id, --worker-name and --cf-token (or CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKER_NAME and CLOUDFLARE_API_TOKEN), or a connected site via 'sumi login <url>'."
    );
  }

  const latest = await fetchLatestCompatibleReleaseFromNetwork(fetchImpl, SUMI_VERSION);
  if (!latest) {
    throw new Error("Could not find a compatible Sumi 3.x release on oss.nekolab.studio or GitHub.");
  }

  if (checkOnly) {
    const out = {
      target: "worker",
      accountId,
      workerName,
      latestVersion: latest.version,
      workerUrl: latest.workerUrl,
    };
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`Latest Sumi Worker release: ${latest.version}`);
    console.log(`Bundle URL: ${latest.workerUrl}`);
    return;
  }

  const scriptBytes = await downloadAndVerifyWorkerBundle(fetchImpl, latest, {
    publicKeySpkiB64: options.publicKeySpkiB64,
  });
  await uploadCloudflareWorkerPreservingBindings(fetchImpl, {
    accountId,
    workerName,
    apiToken: cfToken,
    scriptBytes,
  });

  let migrationsApplied: string[] = [];
  let healthWarmed = false;
  if (remoteClient) {
    migrationsApplied = await runPostUpdateRemoteMigrate(remoteClient);
    healthWarmed = true;
  } else if (remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
    const healthRes = await fetchImpl(`${remoteUrl.replace(/\/+$/, "")}/api/v1/health`);
    healthWarmed = healthRes.ok;
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          target: "worker",
          workerName,
          toVersion: latest.version,
          migrationsApplied,
          healthWarmed,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(`Updated Cloudflare Worker '${workerName}' to Sumi ${latest.version} (existing bindings preserved).`);
  if (migrationsApplied.length > 0) {
    console.log(`Applied ${migrationsApplied.length} database migration(s): ${migrationsApplied.join(", ")}`);
  } else if (healthWarmed) {
    console.log("Warmed new Worker isolate and verified database migrations.");
  } else {
    console.log("Pass --site-url or log in with 'sumi login' to run post-update migration checks automatically.");
  }
}

async function updateSelfHostedBinary(
  flags: Flags,
  fetchImpl: typeof fetch,
  options: { publicKeySpkiB64?: string } = {}
): Promise<void> {
  const checkOnly = Boolean(flags.check);
  const force = Boolean(flags.force);
  const assetName = detectBinaryAssetName();
  const latest = await fetchLatestCompatibleReleaseFromNetwork(fetchImpl, SUMI_VERSION);
  if (!latest) {
    throw new Error("Could not check the latest Sumi release from oss.nekolab.studio or GitHub.");
  }

  const updateAvailable = isNewerCompatibleVersion(latest.version, SUMI_VERSION);
  if (checkOnly) {
    const out = {
      target: "binary",
      currentVersion: SUMI_VERSION,
      latestVersion: latest.version,
      updateAvailable,
      assetName,
    };
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`Current version: ${SUMI_VERSION}`);
    console.log(`Latest version:  ${latest.version}`);
    console.log(`Status:          ${updateAvailable ? "Update available" : "Up to date"}`);
    return;
  }

  const dataDir = strFlag(flags, "data-dir", "SUMI_DATA_DIR");
  if (!updateAvailable && !force) {
    if (dataDir) {
      await cmdMigrate({ "data-dir": dataDir, ...(flags.json ? { json: true } : {}) });
      return;
    }
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, updated: false, currentVersion: SUMI_VERSION, latestVersion: latest.version }, null, 2));
      return;
    }
    console.log(`Sumi ${SUMI_VERSION} is already up to date.`);
    return;
  }

  if (!assetName) {
    throw new Error(`No prebuilt Sumi binary is published for ${process.platform}/${process.arch}.`);
  }

  const explicitTarget = strFlag(flags, "target");
  const execBase = basename(process.execPath).toLowerCase();
  const runningUnderInterpreter =
    execBase === "node" || execBase === "node.exe" || execBase === "bun" || execBase === "bun.exe";
  if (!explicitTarget && runningUnderInterpreter) {
    throw new Error(
      `Sumi is currently running under ${execBase} (${process.execPath}), not as a standalone binary. Pull the latest source and rebuild, or pass --target /path/to/sumi to install the compiled binary there.`
    );
  }

  const targetPath = resolve(explicitTarget ?? process.execPath);
  const binaryUrl = canonicalReleaseAssetUrl(latest.version, assetName);
  const checksumsUrl = canonicalReleaseAssetUrl(latest.version, "SHA256SUMS.txt");
  const signatureUrl = canonicalReleaseAssetUrl(latest.version, "SHA256SUMS.txt.sig");

  const [binRes, sumRes, sigRes] = await Promise.all([
    fetchImpl(binaryUrl, { headers: { "user-agent": `Sumi/${SUMI_VERSION}` } }),
    fetchImpl(checksumsUrl, { headers: { "user-agent": `Sumi/${SUMI_VERSION}` } }),
    fetchImpl(signatureUrl, { headers: { "user-agent": `Sumi/${SUMI_VERSION}` } }),
  ]);
  if (!binRes.ok) {
    throw new Error(`Could not download ${assetName} for ${latest.tag} (HTTP ${binRes.status}).`);
  }
  if (!sumRes.ok) {
    throw new Error(`Could not download SHA256SUMS.txt for ${latest.tag} (HTTP ${sumRes.status}).`);
  }
  if (!sigRes.ok) {
    throw new Error(`Could not download SHA256SUMS.txt.sig for ${latest.tag} (HTTP ${sigRes.status}).`);
  }

  const [binBytes, sumText, sigText] = await Promise.all([
    binRes.arrayBuffer().then((b) => new Uint8Array(b)),
    sumRes.text(),
    sigRes.text(),
  ]);
  const sigValid = await verifyEd25519Signature(sumText, sigText, options.publicKeySpkiB64);
  if (!sigValid) {
    throw new Error("Ed25519 signature verification failed for SHA256SUMS.txt.");
  }

  const expected = parseExpectedSha256(assetName, sumText);
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error(`SHA256SUMS.txt does not contain a valid checksum for ${assetName}.`);
  }
  const actual = await sha256HexBytes(binBytes);
  if (actual !== expected) {
    throw new Error(`SHA-256 verification failed for ${assetName} (expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...).`);
  }

  const tmpPath = join(dirname(targetPath), `.sumi-update-${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeFile(tmpPath, binBytes, { flag: "wx", mode: 0o755 });
    if (process.platform === "win32" && !explicitTarget) {
      const oldPath = `${targetPath}.old`;
      await unlink(oldPath).catch(() => {});
      await rename(targetPath, oldPath);
      try {
        await rename(tmpPath, targetPath);
      } catch (err) {
        await rename(oldPath, targetPath).catch(() => {});
        throw err;
      }
    } else {
      await chmod(tmpPath, 0o755);
      await rename(tmpPath, targetPath);
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  // Run database migrations using the newly installed binary if --data-dir was given.
  let migrated = false;
  if (dataDir && !explicitTarget) {
    const mig = spawnSync(targetPath, ["migrate", "--data-dir", resolve(dataDir)], { stdio: "inherit" });
    if (mig.status !== 0) {
      throw new Error(`Updated binary to ${latest.version}, but running database migrations failed (exit ${mig.status ?? 1}).`);
    }
    migrated = true;
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          target: "binary",
          path: targetPath,
          fromVersion: SUMI_VERSION,
          toVersion: latest.version,
          migrated,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(`Updated ${targetPath} from Sumi ${SUMI_VERSION} to ${latest.version} (SHA-256 verified).`);
  if (!migrated) {
    console.log("Restart your running 'sumi serve' process (or run 'sumi migrate --data-dir <dir>') to apply any pending database migrations.");
  }
}

export async function cmdUpdate(
  sub: string | undefined,
  flags: Flags,
  fetchImpl: typeof fetch = fetch,
  options: { publicKeySpkiB64?: string } = {}
): Promise<void> {
  const wantsWorker =
    sub === "worker" ||
    Boolean(flags.worker) ||
    Boolean(flags["worker-name"]) ||
    Boolean(flags["account-id"]) ||
    Boolean(flags["cf-token"]) ||
    Boolean(flags.site);

  if (wantsWorker && sub !== "binary" && !flags.binary) {
    await updateCloudflareWorker(flags, fetchImpl, options);
    return;
  }
  await updateSelfHostedBinary(flags, fetchImpl, options);
}
