import { randomUUID } from "node:crypto";

import { prisma } from "../db/prisma.js";
import { createPrAnalysisJobId, enqueuePrAnalysisJob, type PrAnalysisQueueWriter } from "../queues/analysis.queue.js";
import type { PrAnalysisJobPayload } from "../queues/analysis.types.js";

const leaseMs = 60_000;
const maxRetryMs = 5 * 60_000;
const defaultEnqueueTimeoutMs = 5_000;

export type AnalysisOutboxRecord = {
  id: string;
  deliveryId: string;
  jobId: string;
  payload: unknown;
  status: string;
  attempts: number;
  nextAttemptAt: Date;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
};

export type AnalysisOutboxStore = {
  analysisEnqueueIntent: {
    create(args: { data: { deliveryId: string; jobId: string; payload: PrAnalysisJobPayload } }): Promise<unknown>;
    findUnique(args: { where: { deliveryId: string } }): Promise<AnalysisOutboxRecord | null>;
    findMany(args: { where: Record<string, unknown>; orderBy: { createdAt: "asc" }; take: number }): Promise<AnalysisOutboxRecord[]>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
};

const defaultDb = prisma as unknown as AnalysisOutboxStore;

export function buildAnalysisOutboxIntent(payload: PrAnalysisJobPayload) {
  return { deliveryId: payload.deliveryId, jobId: createPrAnalysisJobId(payload), payload };
}

export async function persistAnalysisOutboxIntent(tx: AnalysisOutboxStore, payload: PrAnalysisJobPayload) {
  return tx.analysisEnqueueIntent.create({ data: buildAnalysisOutboxIntent(payload) });
}

function due(now: Date) {
  return {
    status: "pending",
    nextAttemptAt: { lte: now },
    OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }]
  };
}

/**
 * Compare-and-set lease: only one dispatcher can own an intent during its lease.
 * We persist only deterministic job IDs, not network error messages or credentials.
 */
export async function dispatchAnalysisOutboxIntent(input: {
  deliveryId: string;
  db?: AnalysisOutboxStore;
  queue?: PrAnalysisQueueWriter;
  now?: Date;
  enqueueTimeoutMs?: number;
}): Promise<"enqueued" | "pending" | "missing"> {
  const db = input.db ?? defaultDb;
  const record = await db.analysisEnqueueIntent.findUnique({ where: { deliveryId: input.deliveryId } });
  if (!record) return "missing";
  if (record.status === "enqueued") return "enqueued";
  const now = input.now ?? new Date();
  const leaseToken = randomUUID();
  const claimed = await db.analysisEnqueueIntent.updateMany({
    where: { id: record.id, ...due(now) },
    data: { leaseToken, leaseExpiresAt: new Date(now.getTime() + leaseMs) }
  });
  if (!claimed.count) return "pending";

  try {
    const payload = record.payload as PrAnalysisJobPayload;
    // The payload/job-id binding must never change between transaction and replay.
    if (createPrAnalysisJobId(payload) !== record.jobId || payload.deliveryId !== record.deliveryId) {
      throw new Error("invalid persisted outbox intent");
    }
    // BullMQ may wait indefinitely for Redis reconnect. The persistent intent
    // makes it safe to bound the HTTP attempt and let background recovery retry.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        enqueuePrAnalysisJob(payload, input.queue),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Redis enqueue timed out")),
            Math.max(1, input.enqueueTimeoutMs ?? defaultEnqueueTimeoutMs)
          );
        })
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    const acknowledged = await db.analysisEnqueueIntent.updateMany({
      where: { id: record.id, leaseToken, status: "pending" },
      data: { status: "enqueued", enqueuedAt: new Date(), leaseToken: null, leaseExpiresAt: null }
    });
    return acknowledged.count ? "enqueued" : "pending";
  } catch {
    const attempts = record.attempts + 1;
    const delayMs = Math.min(maxRetryMs, 5_000 * 2 ** Math.min(attempts - 1, 6));
    // Start retry backoff after the failed Redis attempt finishes. Using the
    // pre-enqueue claim time could make a timed-out attempt instantly eligible
    // again and create overlapping in-flight Redis commands.
    const failedAt = input.now ?? new Date();
    await db.analysisEnqueueIntent.updateMany({
      where: { id: record.id, leaseToken, status: "pending" },
      data: {
        attempts: { increment: 1 },
        nextAttemptAt: new Date(failedAt.getTime() + delayMs),
        leaseToken: null,
        leaseExpiresAt: null
      }
    });
    return "pending";
  }
}

/** Bounded recovery sweep. Call periodically from API/worker startup, even without webhooks. */
export async function recoverAnalysisOutbox(input: {
  db?: AnalysisOutboxStore;
  queue?: PrAnalysisQueueWriter;
  now?: Date;
  batchSize?: number;
  enqueueTimeoutMs?: number;
} = {}) {
  const db = input.db ?? defaultDb;
  const now = input.now ?? new Date();
  const candidates = await db.analysisEnqueueIntent.findMany({
    where: due(now),
    orderBy: { createdAt: "asc" },
    take: Math.min(Math.max(input.batchSize ?? 25, 1), 100)
  });
  let enqueued = 0;
  let pending = 0;
  let failed = 0;
  for (const candidate of candidates) {
    try {
      const status = await dispatchAnalysisOutboxIntent({
        deliveryId: candidate.deliveryId, db, queue: input.queue,
        now: input.now,
        enqueueTimeoutMs: input.enqueueTimeoutMs
      });
      if (status === "enqueued") enqueued++;
      if (status === "pending") pending++;
    } catch {
      // A transient DB failure on one row must not starve all later intents.
      // The row stays eligible for a later pass; do not expose error details.
      failed++;
    }
  }
  return { inspected: candidates.length, enqueued, pending, failed };
}
