import { describe, expect, it, vi } from "vitest";

import {
  isReviewForgeReviewCommand,
  processGitHubWebhook,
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

function createIssueCommentPayload(overrides: Record<string, unknown> = {}) {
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
      body: "/reviewforge recheck",
      user: {
        login: "developer",
        type: "User"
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
      upsert: vi.fn().mockResolvedValue(pullRequest),
      findUnique: vi.fn().mockResolvedValue(pullRequest)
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
  it("detects supported ReviewForge PR comment commands", () => {
    expect(isReviewForgeReviewCommand("/reviewforge")).toBe(true);
    expect(isReviewForgeReviewCommand("/reviewforge review")).toBe(true);
    expect(isReviewForgeReviewCommand("@reviewforge[bot] please review")).toBe(
      true
    );
    expect(isReviewForgeReviewCommand("@alice please review")).toBe(false);
    expect(isReviewForgeReviewCommand("/reviewforge ignore")).toBe(false);
    expect(isReviewForgeReviewCommand("Looks good")).toBe(false);
  });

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

  it("falls back to repository owner when GitHub omits installation account details", async () => {
    const { db, tx } = createEnqueueDbMock();

    await processGitHubPullRequestWebhook({
      deliveryId: "delivery-1",
      eventName: "pull_request",
      payload: createPullRequestPayload({
        installation: {
          id: 123456
        },
        repository: {
          id: 987654,
          name: "galgobot",
          full_name: "ashpeak/galgobot",
          default_branch: "main",
          owner: {
            login: "ashpeak"
          }
        }
      }),
      db,
      queue: {
        add: vi.fn().mockResolvedValue({ id: "job-id" })
      }
    });

    expect(tx.installation.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          accountLogin: "ashpeak",
          accountType: undefined
        }),
        create: expect.objectContaining({
          accountLogin: "ashpeak",
          accountType: undefined
        })
      })
    );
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
      add: vi.fn().mockResolvedValue({ id: "repository-uuid|42|head-sha" })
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
        jobId: "repository-uuid|42|head-sha"
      })
    );
  });

  it("enqueues forced reanalysis for supported PR comment commands", async () => {
    const { db, tx } = createEnqueueDbMock();
    const queue = {
      add: vi
        .fn()
        .mockResolvedValue({ id: "repository-uuid|42|head-sha|force|delivery-2" })
    };

    const result = await processGitHubWebhook({
      deliveryId: "delivery-2",
      eventName: "issue_comment",
      payload: createIssueCommentPayload(),
      db,
      queue
    });

    expect(result).toEqual({
      status: "enqueued",
      deliveryId: "delivery-2",
      repositoryId: "repository-uuid",
      pullRequestId: "pull-request-uuid"
    });
    expect(tx.pullRequest.findUnique).toHaveBeenCalledWith({
      where: {
        repositoryId_number: {
          repositoryId: "repository-uuid",
          number: 42
        }
      }
    });
    expect(tx.webhookEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          githubDeliveryId: "delivery-2",
          githubEvent: "issue_comment",
          action: "created",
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
        deliveryId: "delivery-2",
        force: true,
        requestedBy: "developer",
        requestedByCommentId: "555"
      }),
      expect.objectContaining({
        jobId: "repository-uuid|42|head-sha|force|delivery-2"
      })
    );
  });

  it("ignores PR comments that do not contain a ReviewForge command", async () => {
    const { db } = createEnqueueDbMock();
    const queue = {
      add: vi.fn()
    };

    const result = await processGitHubWebhook({
      deliveryId: "delivery-2",
      eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: {
          id: 555,
          body: "@alice please review",
          user: {
            login: "developer",
            type: "User"
          }
        }
      }),
      db,
      queue
    });

    expect(result).toEqual({
      status: "ignored",
      reason: "not_reviewforge_command"
    });
    expect(queue.add).not.toHaveBeenCalled();
  });
});
