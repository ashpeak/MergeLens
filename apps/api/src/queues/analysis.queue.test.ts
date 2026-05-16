import { describe, expect, it, vi } from "vitest";

import {
  createPrAnalysisJobId,
  defaultPrAnalysisJobOptions,
  enqueuePrAnalysisJob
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
