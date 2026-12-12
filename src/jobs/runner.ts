import type { Database, SumiRuntime } from "../ports/index.js";
import { ensureMigrated } from "../db/migrations.js";
import { getSiteSettings } from "../db/site.js";
import { ensurePdsRelayAnnouncedOnce } from "../pds/repo.js";
import { pruneExpiredAuthState } from "../db/auth.js";
import { nextScheduledPostTime, publishDueScheduledPosts, type PostRecord } from "../db/posts.js";
import { claimJob, fetchDueJobs, markJobCompleted, markJobFailed, nextPendingJobTime, type JobRecord } from "../db/jobs.js";
import { sweepAbandonedMedia } from "../media/cleanup.js";
import { proactivelyRefreshGitHubTokenIfDue } from "../github/client.js";
import { runAutoUpdateGitHubThemes } from "../github/themes.js";
import { proactivelyRefreshGoogleDriveTokenIfDue } from "../backups/gdrive.js";
import { sweepRestoreStaging } from "../backups/portable.js";
import { runScheduledBackupsIfDue } from "../backups/engine.js";
import { proactivelyRefreshBufferTokenIfDue } from "../syndication/credentials.js";
import { runScheduledRepliesSyncIfDue } from "../syndication/replies-sync.js";
import { runScheduledUpdateCheckIfDue } from "../updates/engine.js";

export type JobHandler = (job: JobRecord, runtime: SumiRuntime) => Promise<void>;
/**
 * `firstPublish` is false when an already published post is edited. Federation
 * sends edits as updates, but nothing should be announced afresh because of one.
 */
export interface PostPublishChange {
  firstPublish: boolean;
}

export type PostPublishedHook = (post: PostRecord, runtime: SumiRuntime, change: PostPublishChange) => Promise<void>;
export type PostDeletedHook = (post: PostRecord, runtime: SumiRuntime) => Promise<void>;

const handlers = new Map<string, JobHandler>();
const publishedHooks: PostPublishedHook[] = [];
const deletedHooks: PostDeletedHook[] = [];

export function registerJobHandler(type: string, handler: JobHandler): void {
  handlers.set(type, handler);
}

export function registerPostPublishedHook(hook: PostPublishedHook): void {
  if (!publishedHooks.includes(hook)) {
    publishedHooks.push(hook);
  }
}

export function registerPostDeletedHook(hook: PostDeletedHook): void {
  if (!deletedHooks.includes(hook)) {
    deletedHooks.push(hook);
  }
}

export async function triggerPostPublishedHooks(
  post: PostRecord,
  runtime: SumiRuntime,
  change: PostPublishChange
): Promise<void> {
  for (const hook of publishedHooks) {
    try {
      await hook(post, runtime, change);
    } catch {
      // Hooks enqueue work or handle their own errors; never fail a publish response.
    }
  }
}

export async function triggerPostDeletedHooks(post: PostRecord, runtime: SumiRuntime): Promise<void> {
  for (const hook of deletedHooks) {
    try {
      await hook(post, runtime);
    } catch {
      // Hooks enqueue work or handle their own errors; never fail a delete response.
    }
  }
}

export interface CronRunSummary {
  publishedScheduledPosts: number;
  processedJobs: number;
  failedJobs: number;
  prunedMedia: number;
  githubTokenRefreshed?: boolean;
  googleDriveTokenRefreshed?: boolean;
  bufferTokenRefreshed?: boolean;
  githubThemesUpdated?: number;
  backupsRun?: Array<{ provider: string; status: string }>;
  repliesSync?: { ran: boolean; checkedPosts: number; syncedReplies: number; prunedReplies: number };
  updateCheck?: { checked: boolean; updated: boolean; latestVersion?: string };
}

export async function scheduleNextAlarm(runtime: SumiRuntime): Promise<void> {
  const [nextJob, nextPost] = await Promise.all([
    nextPendingJobTime(runtime.db),
    nextScheduledPostTime(runtime.db),
  ]);
  const candidates = [nextJob, nextPost].filter((v): v is number => v !== null);
  if (candidates.length === 0) return;
  const earliest = Math.min(...candidates);
  await runtime.alarms.schedule(earliest);
}

const scheduledTaskLocks = new WeakMap<Database, Promise<CronRunSummary>>();

export async function runScheduledTasks(
  runtime: SumiRuntime,
  nowIso = new Date().toISOString()
): Promise<CronRunSummary> {
  const existing = scheduledTaskLocks.get(runtime.db);
  if (existing) {
    return existing;
  }

  const run = runScheduledTasksInternal(runtime, nowIso);
  scheduledTaskLocks.set(runtime.db, run);
  try {
    return await run;
  } finally {
    if (scheduledTaskLocks.get(runtime.db) === run) {
      scheduledTaskLocks.delete(runtime.db);
    }
  }
}

async function runScheduledTasksInternal(
  runtime: SumiRuntime,
  nowIso: string
): Promise<CronRunSummary> {
  await ensureMigrated(runtime.db);

  try {
    await pruneExpiredAuthState(runtime.db, nowIso);
  } catch {
    // Non-fatal cleanup error
  }

  const publishedPosts = await publishDueScheduledPosts(runtime.db, nowIso);
  for (const post of publishedPosts) {
    await triggerPostPublishedHooks(post, runtime, { firstPublish: true });
  }

  try {
    const fallbackOrigin = runtime.config.siteUrl ?? "https://example.test";
    const site = await getSiteSettings(runtime.db, fallbackOrigin);
    await ensurePdsRelayAnnouncedOnce(runtime, site, fallbackOrigin);
  } catch {
    // Non-fatal: keep scheduled ticks resilient
  }

  const dueJobs = await fetchDueJobs(runtime.db, 20, nowIso);

  let processedJobs = 0;
  let failedJobs = 0;

  for (const job of dueJobs) {
    const claimed = await claimJob(runtime.db, job.id, nowIso);
    if (!claimed) continue;

    const handler = handlers.get(job.type);
    if (!handler) {
      await markJobFailed(runtime.db, job, `No handler registered for job type '${job.type}'.`);
      failedJobs += 1;
      continue;
    }

    try {
      await handler(job, runtime);
      await markJobCompleted(runtime.db, job.id);
      processedJobs += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await markJobFailed(runtime.db, job, message);
      failedJobs += 1;
    }
  }

  await sweepRestoreStaging(runtime).catch(() => {});
  const prunedMedia = await sweepAbandonedMedia(runtime, nowIso);

  let githubTokenRefreshed = false;
  try {
    githubTokenRefreshed = await proactivelyRefreshGitHubTokenIfDue(runtime, nowIso);
  } catch {
    // Keep scheduled ticks resilient even if GitHub is unreachable or token was revoked.
  }

  let googleDriveTokenRefreshed = false;
  try {
    googleDriveTokenRefreshed = await proactivelyRefreshGoogleDriveTokenIfDue(runtime, nowIso);
  } catch {
    // Keep scheduled ticks resilient.
  }

  let bufferTokenRefreshed = false;
  try {
    bufferTokenRefreshed = await proactivelyRefreshBufferTokenIfDue(runtime, nowIso);
  } catch {
    // Keep scheduled ticks resilient.
  }

  let githubThemesUpdated = 0;
  try {
    githubThemesUpdated = await runAutoUpdateGitHubThemes(runtime, nowIso);
  } catch {
    // Per-theme errors are recorded on each theme row.
  }

  let backupsRun: Array<{ provider: string; status: string }> = [];
  try {
    backupsRun = await runScheduledBackupsIfDue(runtime, nowIso);
  } catch {
    // Per-target errors are recorded on each backup target row.
  }

  let repliesSync: { ran: boolean; checkedPosts: number; syncedReplies: number; prunedReplies: number } = {
    ran: false,
    checkedPosts: 0,
    syncedReplies: 0,
    prunedReplies: 0,
  };
  try {
    repliesSync = await runScheduledRepliesSyncIfDue(runtime, nowIso);
  } catch {
    // Upstream network issues must never fail scheduled tasks.
  }

  let updateCheck: { checked: boolean; updated: boolean; latestVersion?: string } = {
    checked: false,
    updated: false,
  };
  try {
    updateCheck = await runScheduledUpdateCheckIfDue(runtime, nowIso);
  } catch {
    // Update errors are recorded in sumi:self_update_config without failing cron.
  }

  await scheduleNextAlarm(runtime);

  return {
    publishedScheduledPosts: publishedPosts.length,
    processedJobs,
    failedJobs,
    prunedMedia,
    githubTokenRefreshed,
    googleDriveTokenRefreshed,
    bufferTokenRefreshed,
    githubThemesUpdated,
    backupsRun,
    repliesSync,
    updateCheck,
  };
}
