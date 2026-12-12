import type { MessageQueue, MessageQueueEnqueueOptions } from "@fedify/fedify";
import type { AlarmScheduler, Database } from "../ports/index.js";
import { enqueueJob } from "../db/jobs.js";

export const ACTIVITYPUB_TASK_JOB = "activitypub:task";

function delayToMs(delay?: MessageQueueEnqueueOptions["delay"]): number {
  if (!delay) return 0;
  try {
    if (typeof delay.total === "function") {
      return Math.max(0, Math.round(delay.total({ unit: "millisecond" })));
    }
  } catch {
    // fallback
  }
  const days = delay.days ?? 0;
  const hours = delay.hours ?? 0;
  const minutes = delay.minutes ?? 0;
  const seconds = delay.seconds ?? 0;
  const ms = delay.milliseconds ?? 0;
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

export class SqliteAlarmQueue implements MessageQueue {
  readonly nativeRetrial = false;

  constructor(
    private readonly db: Database,
    private readonly alarms: AlarmScheduler
  ) {}

  async enqueue(message: unknown, options?: MessageQueueEnqueueOptions): Promise<void> {
    const delayMs = delayToMs(options?.delay);
    const runAt = new Date(Date.now() + delayMs).toISOString();
    await enqueueJob(
      this.db,
      ACTIVITYPUB_TASK_JOB,
      { message },
      { runAt, maxAttempts: 5, alarms: this.alarms }
    );
  }

  async listen(): Promise<void> {
    // Tasks are processed via Sumi's shared job runner (DO Alarms / local timer) calling federation.processQueuedTask().
  }
}
