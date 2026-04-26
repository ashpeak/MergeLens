import { describe, expect, it, vi } from "vitest";

import {
  processGitHubPullRequestWebhook,
  type GitHubWebhookPersistence
} from "./github-webhook.service.js";

function createPullRequestPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: "opened",
    installation: {
      id: 123456,
      account: {
        login: "acme",
        type: "Organization"
      }
    },
    repository: {
      id: 987654,
      name: "checkout-service",
      full_name: "acme/checkout-service",
      default_branch: "main",
      owner: {
        login: "acme"
      }
    },
    pull_request: {
      number: 42,
      title: "Update checkout validation",
      body: "Adds payment validation rules",
      state: "open",
      draft: false,
      created_at: "2026-07-10T08:00:00Z",
      updated_at: "2026-07-10T08:15:00Z",
      closed_at: null,
      merged_at: null,
      user: {
        login: "developer"
      },
      base: {
        ref: "main",
        sha: "base-sha"
      },
      head: {
        ref: "checkout-validation",
        sha: "head-sha"
      }
    },
    ...overrides
  };
}

function createDuplicateDbMock() {
  return {
    webhookEvent: {
      findUnique: vi.fn().mockResolvedValue({ id: "existing-event-id" })
    },
    $transaction: vi.fn()
  } as unknown as GitHubWebhookPersistence;
}

function createEnqueueDbMock() {
  const installation = {
    id: "installation-uuid"
  };
  const repository = {
    id: "repository-uuid",
    owner: "acme",
    name: "checkout-service"
  };
  const pullRequest = {
    id: "pull-request-uuid",
    number: 42,
    headSha: "head-sha",
    baseSha: "base-sha"
  };

  const tx = {
    installation: {
      upsert: vi.fn().mockResolvedValue(installation)
    },
    repository: {
      upsert: vi.fn().mockResolvedValue(repository)
    },
    pullRequest: {
      upsert: vi.fn().mockResolvedValue(pullRequest)
    },
    webhookEvent: {
      create: vi.fn().mockResolvedValue({ id: "event-uuid" })
    }
  };

  return {
    db: {
      webhookEvent: {
        findUnique: vi.fn().mockResolvedValue(null)
      },
      $transaction: vi.fn(async (callback) => callback(tx))
    } as unknown as GitHubWebhookPersistence,
    tx
  };
}

describe("GitHub webhook service", () => {
  it("ignores unsupported GitHub events", async () => {
    const result = await processGitHubPullRequestWebhook({
      deliveryId: "delivery-1",
      eventName: "push",
      payload: createPullRequestPayload(),
      db: createDuplicateDbMock()
    });

    expect(result).toEqual({
      status: "ignored",
      reason: "unsupported_event"
    });
  });

  it("ignores unsupported pull request actions", async () => {
    const result = await processGitHubPullRequestWebhook({
      deliveryId: "delivery-1",
      eventName: "pull_request",
      payload: createPullRequestPayload({ action: "closed" }),
      db: createDuplicateDbMock()
    });

    expect(result).toEqual({
      status: "ignored",
      reason: "unsupported_action"
    });
  });

  it("treats repeated delivery IDs as duplicates", async () => {
    const db = createDuplicateDbMock();
    const queue = {
      add: vi.fn()
    };

    const result = await processGitHubPullRequestWebhook({
      deliveryId: "delivery-1",
      eventName: "pull_request",
      payload: createPullRequestPayload(),
      db,
      queue
    });

    expect(result).toEqual({
      status: "duplicate",
      deliveryId: "delivery-1"
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("persists PR metadata and enqueues analysis for supported PR events", async () => {
    const { db, tx } = createEnqueueDbMock();
    const queue = {
      add: vi.fn().mockResolvedValue({ id: "repository-uuid:42:head-sha" })
    };

    const result = await processGitHubPullRequestWebhook({
      deliveryId: "delivery-1",
      eventName: "pull_request",
      payload: createPullRequestPayload(),
      db,
      queue
    });

    expect(result).toEqual({
      status: "enqueued",
      deliveryId: "delivery-1",
      repositoryId: "repository-uuid",
      pullRequestId: "pull-request-uuid"
    });
    expect(tx.webhookEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          githubDeliveryId: "delivery-1",
          githubEvent: "pull_request",
          action: "opened",
          repositoryId: "repository-uuid",
          pullRequestId: "pull-request-uuid"
        })
      })
    );
    expect(queue.add).toHaveBeenCalledWith(
      "analyze-pr",
      expect.objectContaining({
        installationId: 123456,
        repositoryId: "repository-uuid",
        owner: "acme",
        repo: "checkout-service",
        pullRequestNumber: 42,
        headSha: "head-sha",
        baseSha: "base-sha",
        deliveryId: "delivery-1"
      }),
      expect.objectContaining({
        jobId: "repository-uuid:42:head-sha"
      })
    );
  });
});
