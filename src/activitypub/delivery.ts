import type { InboxRequestReport } from "@fedify/fedify";
import type { Database } from "../ports/index.js";
import type { FollowingRecord } from "../following/db.js";

type Stage = "queued" | "sending" | "retry" | "failed" | "sent" | "expired" | "unmatched"
  | "origin" | "signature" | "signer" | "policy" | "invalid" | "inboundFailed" | "inboundQueued" | "inboundIgnored";
interface DeliveryAttempt {
  activity_id: string;
  stage: Stage;
  recorded_at: string;
  retry_at: string | null;
}

// Diagnostics must never cause a second delivery. Keep only the latest event
// per stage for this follow, without signed payloads, keys or response bodies.
export async function recordDelivery(db: Database, id: string | undefined, stage: Stage,
  status?: number, retryAt?: string, actor?: string) {
  if (!id?.includes("#follow-")) return;
  try {
    await db.execute(
      `INSERT OR REPLACE INTO follow_delivery (follow_id, activity_id, stage, recorded_at, http_status, retry_at)
       SELECT id, activity_id, ?, ?, ?, ? FROM following
        WHERE kind = 'activitypub' AND status = 'pending' AND activity_id IS NOT NULL
          AND (activity_id = ? OR target_id = ?)`,
      [stage, new Date().toISOString(), status ?? null, retryAt ?? null, id, actor ?? null]
    );
  } catch {
    // Best effort only. Never fail the job or the inbound response.
  }
}

// The parsed JSON is available even when signature checks prevent dispatch.
// Treat it as untrusted. Correlate only by the exact current Follow ID and
// never store incoming fields or change the relationship from this observer.
export async function recordInboxResponse(db: Database, report: InboxRequestReport) {
  const { payload, outcome, authentication, activity } = report;
  if (payload.status !== "parsed") return;
  const message = payload.value;
  if (!message || typeof message !== "object" || !("type" in message)
    || (message.type !== "Accept" && message.type !== "Reject") || !("object" in message)) return;
  const object = message.object;
  const id = object && typeof object === "object" && "id" in object ? object.id : object;
  if (typeof id !== "string" || id.length > 2048 || !id.includes("#follow-")) return;

  let stage: Stage;
  if (outcome.type === "exception" || outcome.disposition === "failed") {
    stage = "inboundFailed";
  } else if (authentication.status === "rejected") {
    switch (authentication.reason.type) {
      case "actorKeyMismatch": stage = "signer"; break;
      case "verificationFailed":
        // Fedify uses verificationFailed for both signature and origin checks.
        stage = activity?.id && activity.actorId && activity.id.origin !== activity.actorId.origin
          && report.attempts.some(a => a.status === "verified" && a.subject.pointer === "")
          ? "origin" : "signature";
        break;
      default: stage = "policy";
    }
  } else if (outcome.disposition === "rejected") {
    stage = "invalid";
  } else if (outcome.disposition === "enqueued") {
    stage = "inboundQueued";
  } else if (outcome.disposition === "duplicate" || outcome.disposition === "unhandled") {
    stage = "inboundIgnored";
  } else return;
  await recordDelivery(db, id, stage, outcome.type === "response" ? outcome.status : undefined);
}

// Only outbound events describe our delivery. An unverified incoming
// response must not change the status or delay a retry.
export async function latestFollowAttempts(db: Database) {
  const rows = await db.query<DeliveryAttempt>(
    `SELECT d.activity_id, d.stage, d.recorded_at, d.retry_at
       FROM follow_delivery d JOIN following f ON f.id = d.follow_id AND f.activity_id = d.activity_id
      WHERE f.status = 'pending' AND d.stage IN ('queued', 'sending', 'retry', 'failed', 'sent', 'expired')
      ORDER BY d.recorded_at, d.rowid`
  );
  return new Map(rows.map(row => [row.activity_id, row]));
}

const manualRetryDelay = 24 * 60 * 60 * 1000;

export function followDeliveryState(item: FollowingRecord, attempts: Map<string, DeliveryAttempt>, now = Date.now()) {
  if (item.kind !== "activitypub" || item.status !== "pending") return null;
  const latest = attempts.get(item.activityId ?? "");
  const failed = latest?.stage === "failed" || latest?.stage === "expired";
  const since = Date.parse(latest?.recorded_at ?? item.updatedAt);
  const retryScheduled = latest?.stage === "retry" && latest.retry_at && Date.parse(latest.retry_at) > now;
  return { failed, canRetry: failed || (!retryScheduled && now - since >= manualRetryDelay) };
}
