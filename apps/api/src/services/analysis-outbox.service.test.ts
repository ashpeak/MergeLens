import { describe, expect, it, vi } from "vitest";

import {
  buildAnalysisOutboxIntent,
  dispatchAnalysisOutboxIntent,
  persistAnalysisOutboxIntent,
  recoverAnalysisOutbox,
  type AnalysisOutboxRecord,
  type AnalysisOutboxStore
} from "./analysis-outbox.service.js";
import type { PrAnalysisJobPayload } from "../queues/analysis.types.js";

const payload: PrAnalysisJobPayload = {
  installationId: 123456,
  repositoryId: "repo-uuid",
  owner: "acme",
  repo: "checkout",
  pullRequestNumber: 42,
  headSha: "test-head-sha",
  deliveryId: "delivery-123"
};
const startedAt = new Date("2026-10-25T16:00:00.000Z");

function createStore() {
  const records = new Map<string, AnalysisOutboxRecord>();
  let failAcknowledgeOnce = false;
  const create = vi.fn(async ({ data }: { data: ReturnType<typeof buildAnalysisOutboxIntent> }) => {
    if (records.has(data.deliveryId)) throw new Error("unique constraint");
    const row: AnalysisOutboxRecord = {
      id: `intent-${data.deliveryId}`,
      ...data,
      status: "pending",
      attempts: 0,
      nextAttemptAt: startedAt,
      leaseToken: null,
      leaseExpiresAt: null
    };
    records.set(data.deliveryId, row);
    return row;
  });
  const findUnique = vi.fn(async ({ where }: { where: { deliveryId: string } }) => {
    const row = records.get(where.deliveryId);
    return row ? { ...row } : null;
  });
  const findMany = vi.fn(async ({ where, take }: { where: Record<string, unknown>; take: number }) => {
    const now = (where.nextAttemptAt as { lte: Date }).lte;
    return [...records.values()].filter((row) => row.status === "pending" &&
      row.nextAttemptAt <= now && (!row.leaseExpiresAt || row.leaseExpiresAt < now))
      .slice(0, take).map((row) => ({ ...row }));
  });
  const updateMany = vi.fn(async ({ where, data }: {
    where: Record<string, unknown>; data: Record<string, unknown>;
  }) => {
    const row = [...records.values()].find((value) => value.id === where.id);
    if (!row || row.status !== where.status) return { count: 0 };
    if (where.leaseToken && where.leaseToken !== row.leaseToken) return { count: 0 };
    const now = (where.nextAttemptAt as { lte: Date } | undefined)?.lte;
    if (now && row.nextAttemptAt > now) return { count: 0 };
    if (where.OR && row.leaseExpiresAt &&
      !(row.leaseExpiresAt < ((where.OR as Array<{ leaseExpiresAt?: { lt?: Date } }>)[1]?.leaseExpiresAt?.lt ?? startedAt))) {
      return { count: 0 };
    }
    // Simulate a process dying after Redis accepted the job, before DB acknowledgment.
    if (data.status === "enqueued" && failAcknowledgeOnce) {
      failAcknowledgeOnce = false;
      throw new Error("DB unavailable during acknowledgement");
    }
    const updates = { ...data };
    const increment = data.attempts as { increment: number } | undefined;
    if (increment) updates.attempts = row.attempts + increment.increment;
    Object.assign(row, updates);
    return { count: 1 };
  });
  return {
    db: { analysisEnqueueIntent: { create, findUnique, findMany, updateMany } } as AnalysisOutboxStore,
    records,
    create,
    findUnique,
    findMany,
    updateMany,
    simulateLostAck: () => { failAcknowledgeOnce = true; }
  };
}

describe("durable analysis enqueue outbox", () => {
  it("stores the immutable GitHub delivery and deterministic analysis job ID", async () => {
    const { db, create } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    expect(create).toHaveBeenCalledWith({
      data: { deliveryId: payload.deliveryId, jobId: "repo-uuid|42|test-head-sha", payload }
    });
  });

  it("records Redis downtime for later replay without losing the job intent", async () => {
    const { db, records } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    const queue = { add: vi.fn().mockRejectedValue(new Error("Redis unavailable")) };
    const result = await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue, now: startedAt
    });
    expect(result).toBe("pending");
    expect(records.get(payload.deliveryId)).toMatchObject({
      status: "pending", attempts: 1, leaseToken: null, leaseExpiresAt: null
    });
    expect(records.get(payload.deliveryId)?.nextAttemptAt.getTime()).toBe(startedAt.getTime() + 5_000);
    const newQueue = { add: vi.fn().mockResolvedValue({ id: "job" }) };
    const replay = await recoverAnalysisOutbox({
      db, queue: newQueue, now: new Date(startedAt.getTime() + 5_001)
    });
    expect(replay).toEqual({ inspected: 1, enqueued: 1, pending: 0, failed: 0 });
    expect(newQueue.add).toHaveBeenCalledOnce();
    expect(records.get(payload.deliveryId)?.status).toBe("enqueued");
  });

  it("times out indefinitely pending Redis calls and retains durable retry state", async () => {
    const { db, records } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    const queue = { add: vi.fn(() => new Promise<never>(() => {})) };
    const result = await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue,
      now: startedAt, enqueueTimeoutMs: 5
    });
    expect(result).toBe("pending");
    expect(records.get(payload.deliveryId)).toMatchObject({ status: "pending", attempts: 1 });
  });

  it("starts retry backoff after enqueue times out, not when the lease was claimed", async () => {
    const { db, records } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    const claimedAt = Date.now();
    const queue = { add: vi.fn(() => new Promise<never>(() => {})) };
    await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue, enqueueTimeoutMs: 25
    });
    const finishedAt = Date.now();
    const nextAttempt = records.get(payload.deliveryId)?.nextAttemptAt.getTime();
    expect(nextAttempt).toBeDefined();
    expect(nextAttempt!).toBeGreaterThanOrEqual(finishedAt + 4_900);
    expect(finishedAt - claimedAt).toBeGreaterThanOrEqual(20);
  });

  it("retries with the same job ID after a timed-out Redis add eventually resolves", async () => {
    const { db, records } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    let settleLateAdd!: (value: { id: string }) => void;
    const lateAdd = new Promise<{ id: string }>((resolve) => { settleLateAdd = resolve; });
    const queue = { add: vi.fn()
      .mockImplementationOnce(() => lateAdd)
      .mockResolvedValueOnce({ id: "existing" }) };

    expect(await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue, now: startedAt, enqueueTimeoutMs: 5
    })).toBe("pending");
    settleLateAdd({ id: "existing" });
    await lateAdd;
    expect(await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue,
      now: new Date(startedAt.getTime() + 5_001)
    })).toBe("enqueued");
    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(queue.add.mock.calls[0]?.[2]?.jobId).toBe(queue.add.mock.calls[1]?.[2]?.jobId);
    expect(records.get(payload.deliveryId)?.status).toBe("enqueued");
  });

  it("does not let duplicate dispatchers enqueue the same claimed intent concurrently", async () => {
    const { db, records } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    let unblock!: () => void;
    const enqueueBarrier = new Promise<void>((resolve) => { unblock = resolve; });
    const queue = { add: vi.fn(async () => { await enqueueBarrier; return { id: "job" }; }) };
    const first = dispatchAnalysisOutboxIntent({ deliveryId: payload.deliveryId, db, queue, now: startedAt });
    // Allow CAS lease claim and Redis send to begin before the other dispatcher races.
    await vi.waitFor(() => expect(queue.add).toHaveBeenCalledOnce());
    const second = await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue, now: startedAt
    });
    expect(second).toBe("pending");
    unblock();
    expect(await first).toBe("enqueued");
    expect(queue.add).toHaveBeenCalledOnce();
    expect(records.get(payload.deliveryId)?.status).toBe("enqueued");
  });

  it("replays the same jobId when Redis accepted the job but DB acknowledgment failed", async () => {
    const { db, records, simulateLostAck } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    simulateLostAck();
    const queue = { add: vi.fn().mockResolvedValue({ id: "job" }) };
    const first = await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue, now: startedAt
    });
    expect(first).toBe("pending");
    expect(records.get(payload.deliveryId)?.attempts).toBe(1);
    const second = await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue,
      now: new Date(startedAt.getTime() + 5_001)
    });
    expect(second).toBe("enqueued");
    expect(queue.add).toHaveBeenCalledTimes(2);
    const calls = queue.add.mock.calls;
    expect(calls[0]?.[2]?.jobId).toBe("repo-uuid|42|test-head-sha");
    expect(calls[1]?.[2]?.jobId).toBe(calls[0]?.[2]?.jobId);
  });

  it("reclaims orphaned leases only once the lease has expired", async () => {
    const { db, records } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    const record = records.get(payload.deliveryId)!;
    record.leaseToken = "abandoned-lease";
    record.leaseExpiresAt = new Date(startedAt.getTime() + 60_000);
    const queue = { add: vi.fn().mockResolvedValue({ id: "job" }) };
    expect(await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue, now: new Date(startedAt.getTime() + 10_000)
    })).toBe("pending");
    expect(queue.add).not.toHaveBeenCalled();
    expect(await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue, now: new Date(startedAt.getTime() + 60_001)
    })).toBe("enqueued");
  });

  it("fences an expired dispatcher from acknowledging over a newer lease", async () => {
    const { db, records } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    let releaseFirst!: () => void;
    const firstAddGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const queue = { add: vi.fn()
      .mockImplementationOnce(async () => { await firstAddGate; return { id: "same-job" }; })
      .mockResolvedValueOnce({ id: "same-job" }) };

    const first = dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue, now: startedAt
    });
    await vi.waitFor(() => expect(queue.add).toHaveBeenCalledOnce());
    const reclaimed = await dispatchAnalysisOutboxIntent({
      deliveryId: payload.deliveryId, db, queue,
      now: new Date(startedAt.getTime() + 60_001)
    });
    expect(reclaimed).toBe("enqueued");
    releaseFirst();
    expect(await first).toBe("pending");
    expect(records.get(payload.deliveryId)?.status).toBe("enqueued");
    expect(queue.add.mock.calls[0]?.[2]?.jobId).toBe(queue.add.mock.calls[1]?.[2]?.jobId);
  });

  it("does not resend already acknowledged events on GitHub webhook replay", async () => {
    const { db } = createStore();
    await persistAnalysisOutboxIntent(db, payload);
    const queue = { add: vi.fn().mockResolvedValue({ id: "job" }) };
    expect(await dispatchAnalysisOutboxIntent({ deliveryId: payload.deliveryId, db, queue, now: startedAt }))
      .toBe("enqueued");
    expect(await dispatchAnalysisOutboxIntent({ deliveryId: payload.deliveryId, db, queue, now: startedAt }))
      .toBe("enqueued");
    expect(queue.add).toHaveBeenCalledOnce();
  });

  it("continues sweeping other intents when a single database claim fails", async () => {
    const { db, updateMany } = createStore();
    const secondPayload = {
      ...payload,
      deliveryId: "delivery-456",
      force: true
    };
    await persistAnalysisOutboxIntent(db, payload);
    await persistAnalysisOutboxIntent(db, secondPayload);
    updateMany.mockRejectedValueOnce(new Error("transient DB claim failure"));
    const queue = { add: vi.fn().mockResolvedValue({ id: "queued" }) };

    const result = await recoverAnalysisOutbox({ db, queue, now: startedAt });

    expect(result).toEqual({ inspected: 2, enqueued: 1, pending: 0, failed: 1 });
    expect(queue.add).toHaveBeenCalledOnce();
    expect(queue.add.mock.calls[0]?.[1]).toMatchObject({ deliveryId: "delivery-456" });
  });
});
