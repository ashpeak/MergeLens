import { describe, expect, it, vi } from "vitest";

import {
  createRedisConnectionOptions,
  createPrAnalysisJobId,
  defaultPrAnalysisJobOptions,
  enqueuePrAnalysisJob,
  startAnalysisOutboxRecovery
} from "./analysis.queue.js";
import {
  PR_ANALYSIS_JOB_NAME,
  type PrAnalysisJobPayload
} from "./analysis.types.js";

const payload = {
  installationId: 123456,
  repositoryId: "repo_uuid",
  owner: "acme",
  repo: "checkout-service",
  pullRequestNumber: 42,
  headSha: "abc123",
  baseSha: "def456",
  deliveryId: "github-delivery-id"
} satisfies PrAnalysisJobPayload;

describe("analysis queue", () => {
  it("stops recovery cleanly when an injected database sweep fails", async () => {
    const findMany = vi.fn().mockRejectedValue(new Error("database offline"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const controller = startAnalysisOutboxRecovery({
      db: { analysisEnqueueIntent: { findMany } } as never,
      queue: { add: vi.fn() },
      intervalMs: 60_000
    });
    try {
      await expect(controller.runNow()).rejects.toThrow("database offline");
      await expect(controller.stop()).resolves.toBeUndefined();
      expect(findMany).toHaveBeenCalled();
    } finally {
      await controller.stop();
      warn.mockRestore();
    }
  });
  it("retains TLS transport for rediss:// managed Redis instances", () => {
    const connection = createRedisConnectionOptions("rediss://redis.example.org/2");
    expect(connection).toMatchObject({ host: "redis.example.org", port: 6380, db: 2,
      tls: { servername: "redis.example.org", rejectUnauthorized: true } });
    expect(createRedisConnectionOptions("redis://redis.example.org:6379/0")).not.toHaveProperty("tls");
  });
  it("fails closed on malformed database indexes, query strings and ACL usernames without passwords", () => {
    for (const uri of [
      "redis://127.0.0.1:6379/not-a-database",
      "redis://127.0.0.1:6379/0?tls=false",
      "redis://127.0.0.1:6379/0#fragment",
      "redis://username@127.0.0.1:6379"
    ]) {
      expect(() => createRedisConnectionOptions(uri)).toThrow(/REDIS_URL/);
    }
    expect(createRedisConnectionOptions("redis://127.0.0.1:6379/9").db).toBe(9);
  });
  it("builds deterministic job IDs from repository, PR number, and head SHA", () => {
    expect(createPrAnalysisJobId(payload)).toBe("repo_uuid|42|abc123");
  });

  it("includes delivery ID in forced job IDs so command reruns are not deduplicated", () => {
    expect(createPrAnalysisJobId({ ...payload, force: true })).toBe(
      "repo_uuid|42|abc123|force|github-delivery-id"
    );
  });

  it("uses retry defaults from the queue design", () => {
    expect(defaultPrAnalysisJobOptions).toEqual(
      expect.objectContaining({
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 5000
        },
        removeOnComplete: { count: 200 },
        removeOnFail: false
      })
    );
  });

  it("enqueues a PR analysis job with deduplication options", async () => {
    const job = { id: "repo_uuid|42|abc123" };
    const queue = {
      add: vi.fn().mockResolvedValue(job)
    };

    await expect(enqueuePrAnalysisJob(payload, queue)).resolves.toBe(job);

    expect(queue.add).toHaveBeenCalledWith(PR_ANALYSIS_JOB_NAME, payload, {
      ...defaultPrAnalysisJobOptions,
      jobId: "repo_uuid|42|abc123"
    });
  });
});
