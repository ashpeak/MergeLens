import { describe, expect, it, vi } from "vitest";

import { buildApp } from "../app.js";
import { createGitHubWebhookSignature } from "../github/webhook-verifier.js";

function createPullRequestPayload() {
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
    }
  };
}

function createIssueCommentPayload() {
  return {
    action: "created",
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
    issue: {
      number: 42,
      pull_request: {
        url: "https://api.github.com/repos/acme/checkout-service/pulls/42"
      }
    },
    comment: {
      id: 555,
      body: "/mergelens recheck",
      user: {
        login: "developer",
        type: "User"
      }
    }
  };
}

function createDbMock() {
  let outboxIntent: Record<string, unknown> | null = null;
  const tx = {
    installation: {
      upsert: vi.fn().mockResolvedValue({ id: "installation-uuid" })
    },
    repository: {
      upsert: vi.fn().mockResolvedValue({
        id: "repository-uuid",
        owner: "acme",
        name: "checkout-service"
      })
    },
    pullRequest: {
      upsert: vi.fn().mockResolvedValue({
        id: "pull-request-uuid",
        number: 42,
        headSha: "head-sha",
        baseSha: "base-sha"
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        id: "pull-request-uuid", number: 42, headSha: "head-sha", baseSha: "base-sha"
      }),
      findUnique: vi.fn().mockResolvedValue({
        id: "pull-request-uuid",
        number: 42,
        headSha: "head-sha",
        baseSha: "base-sha"
      })
    },
    webhookEvent: {
      create: vi.fn().mockResolvedValue({ id: "event-uuid" })
    },
    analysisEnqueueIntent: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        outboxIntent = { id: "intent-uuid", status: "pending", attempts: 0, nextAttemptAt: new Date(0), ...data };
        return outboxIntent;
      })
    }
  };

  return {
    webhookEvent: {
      findUnique: vi.fn().mockResolvedValue(null)
    },
    analysisEnqueueIntent: {
      findUnique: vi.fn(async ({ where }: { where: { deliveryId: string } }) =>
        outboxIntent?.deliveryId === where.deliveryId ? outboxIntent : null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 })
    },
    $transaction: vi.fn(async (callback) => callback(tx))
  };
}

describe("GitHub webhook route", () => {
  it("verifies GitHub signatures and enqueues supported PR events", async () => {
    const payload = createPullRequestPayload();
    const rawBody = JSON.stringify(payload);
    const queue = {
      add: vi.fn().mockResolvedValue({ id: "repository-uuid|42|head-sha" })
    };
    const app = await buildApp({
      githubWebhook: {
        webhookSecret: "test-webhook-secret",
        db: createDbMock() as never,
        queue
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/github/webhooks",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": createGitHubWebhookSignature(
          rawBody,
          "test-webhook-secret"
        )
      },
      payload: rawBody
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({
      status: "enqueued",
      deliveryId: "delivery-1",
      repositoryId: "repository-uuid",
      pullRequestId: "pull-request-uuid"
    });
    expect(queue.add).toHaveBeenCalledOnce();

    await app.close();
  });

  it("rejects invalid signatures before processing payloads", async () => {
    const queue = {
      add: vi.fn()
    };
    const app = await buildApp({
      githubWebhook: {
        webhookSecret: "test-webhook-secret",
        db: createDbMock() as never,
        queue
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/github/webhooks",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": "sha256=invalid"
      },
      payload: JSON.stringify(createPullRequestPayload())
    });

    expect(response.statusCode).toBe(401);
    expect(queue.add).not.toHaveBeenCalled();

    await app.close();
  });

  it("verifies GitHub signatures and enqueues supported PR comment commands", async () => {
    const payload = createIssueCommentPayload();
    const rawBody = JSON.stringify(payload);
    const verifyCommentPermission = vi.fn().mockResolvedValue(true);
    const queue = {
      add: vi
        .fn()
        .mockResolvedValue({ id: "repository-uuid|42|head-sha|force|delivery-2" })
    };
    const app = await buildApp({
      githubWebhook: {
        webhookSecret: "test-webhook-secret",
        db: createDbMock() as never,
        queue,
        verifyCommentPermission
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/github/webhooks",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "delivery-2",
        "x-hub-signature-256": createGitHubWebhookSignature(
          rawBody,
          "test-webhook-secret"
        )
      },
      payload: rawBody
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({
      status: "enqueued",
      deliveryId: "delivery-2",
      repositoryId: "repository-uuid",
      pullRequestId: "pull-request-uuid"
    });
    expect(queue.add).toHaveBeenCalledWith(
      "analyze-pr",
      expect.objectContaining({
        force: true,
        requestedBy: "developer",
        requestedByCommentId: "555"
      }),
      expect.objectContaining({
        jobId: "repository-uuid|42|head-sha|force|delivery-2"
      })
    );

    await app.close();
  });
});
