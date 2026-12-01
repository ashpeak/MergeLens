import { describe, expect, it, vi } from "vitest";

import {
  isMergeLensReviewCommand,
  parseMergeLensCommand,
  processGitHubWebhook,
  processGitHubPullRequestWebhook,
  verifyGitHubCommentWritePermission,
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
      body: "/mergelens recheck",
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
    analysisEnqueueIntent: {
      findUnique: vi.fn().mockResolvedValue(null)
    },
    $transaction: vi.fn()
  } as unknown as GitHubWebhookPersistence;
}

function createEnqueueDbMock() {
  let intent: Record<string, unknown> | null = null;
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
      upsert: vi.fn().mockResolvedValue(installation),
      update: vi.fn().mockResolvedValue(installation)
    },
    repository: {
      upsert: vi.fn().mockResolvedValue(repository),
      updateMany: vi.fn().mockResolvedValue({ count: 1 })
    },
    pullRequest: {
      upsert: vi.fn().mockResolvedValue(pullRequest),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: vi.fn().mockResolvedValue(pullRequest),
      findUnique: vi.fn().mockResolvedValue(pullRequest)
    },
    webhookEvent: {
      create: vi.fn().mockResolvedValue({ id: "event-uuid" })
    },
    analysisEnqueueIntent: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        intent = {
          id: "intent-uuid",
          attempts: 0,
          status: "pending",
          nextAttemptAt: new Date(0),
          leaseToken: null,
          leaseExpiresAt: null,
          ...data
        };
        return intent;
      })
    }
  };
  const analysisEnqueueIntent = {
    findUnique: vi.fn(async ({ where }: { where: { deliveryId: string } }) =>
      intent?.deliveryId === where.deliveryId ? intent : null),
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn(async ({ where, data }: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => {
      if (!intent || intent.id !== where.id || intent.status !== "pending") return { count: 0 };
      if (where.leaseToken && intent.leaseToken !== where.leaseToken) return { count: 0 };
      if (where.nextAttemptAt && intent.nextAttemptAt instanceof Date &&
        intent.nextAttemptAt > (where.nextAttemptAt as { lte: Date }).lte) return { count: 0 };
      const rawAttempts = data.attempts as { increment: number } | undefined;
      intent = { ...intent, ...data, attempts: rawAttempts ? (intent.attempts as number) + rawAttempts.increment : intent.attempts };
      return { count: 1 };
    })
  };

  return {
    db: {
      webhookEvent: {
        findUnique: vi.fn().mockResolvedValue(null)
      },
      $transaction: vi.fn(async (callback) => callback(tx)),
      analysisEnqueueIntent
    } as unknown as GitHubWebhookPersistence,
    tx,
    analysisEnqueueIntent,
    getIntent: () => intent
  };
}

function createFeedbackWebhookMock() {
  const { db, tx } = createEnqueueDbMock();
  const repositoryId = "12345678-1234-1234-1234-123456789abc";
  tx.repository.upsert.mockResolvedValue({
    id: repositoryId, owner: "acme", name: "checkout-service", isActive: true
  });
  const persisted = new Map<string, Record<string, unknown>>();
  const finding = {
    title: "Missing await", description: "Side effect not awaited",
    impact: "An unhandled rejection is possible", path: "src/routes.ts",
    line: 15, recommendation: "Await the operation"
  };
  const findFirst = vi.fn().mockResolvedValue(finding);
  const dismissalUpsert = vi.fn().mockResolvedValue({ id: "dismissal-id" });
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    const record = {
      ...data, id: "reply-uuid", status: "pending", attempts: 0,
      leaseToken: null, leaseExpiresAt: null,
      retryAfter: new Date(0), githubReplyId: null
    };
    persisted.set(data.deliveryId as string, record);
    return record;
  });
  const findUnique = vi.fn(async ({ where }: { where: { deliveryId: string } }) =>
    persisted.get(where.deliveryId) ?? null);
  const updateMany = vi.fn(async ({ where, data }: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }) => {
    const record = [...persisted.values()].find((entry) => entry.id === where.id);
    if (!record || (where.status && record.status !== where.status) ||
      (where.leaseToken !== undefined && record.leaseToken !== where.leaseToken)) return { count: 0 };
    if (where.retryAfter && (record.retryAfter as Date) > (where.retryAfter as { lte: Date }).lte) return { count: 0 };
    const leaseExpires = where.leaseExpiresAt as { gt: Date } | undefined;
    if (leaseExpires && !(record.leaseExpiresAt instanceof Date && record.leaseExpiresAt > leaseExpires.gt)) return { count: 0 };
    if (where.OR && !(record.leaseExpiresAt === null ||
      (record.leaseExpiresAt as Date) <= new Date())) return { count: 0 };
    const attempts = data.attempts as { increment: number } | undefined;
    Object.assign(record, data, attempts ? { attempts: (record.attempts as number) + attempts.increment } : {});
    return { count: 1 };
  });
  Object.assign(tx, {
    reviewFinding: { findFirst },
    reviewFindingDismissal: { upsert: dismissalUpsert },
    reviewFeedbackReply: { create }
  });
  Object.assign(db, {
    reviewFeedbackReply: { findUnique, updateMany, findMany: vi.fn().mockResolvedValue([]) }
  });
  const client = {
    listIssueComments: vi.fn().mockResolvedValue([]),
    createIssueComment: vi.fn().mockResolvedValue({ id: 912 })
  };
  const createFeedbackCommentClient = vi.fn().mockResolvedValue(client);
  return { db, tx, findFirst, dismissalUpsert, create, findUnique, updateMany,
    client, createFeedbackCommentClient, persisted, repositoryId };
}

describe("GitHub webhook service", () => {
  it("authorizes an exact explain command, replies with stored details, and never enqueues AI", async () => {
    const ctx = createFeedbackWebhookMock();
    const queue = { add: vi.fn() };
    const verifyCommentPermission = vi.fn().mockResolvedValue(true);
    const result = await processGitHubWebhook({
      deliveryId: "explain-delivery", eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: { id: 555, body: "/mergelens explain missing-await:src/routes.ts:15",
          user: { login: "developer", type: "User" } }
      }),
      db: ctx.db, queue, verifyCommentPermission,
      createFeedbackCommentClient: ctx.createFeedbackCommentClient
    });
    expect(result).toEqual({ status: "processed", deliveryId: "explain-delivery", action: "explain" });
    expect(verifyCommentPermission).toHaveBeenCalledOnce();
    expect(ctx.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        fingerprint: "missing-await:src/routes.ts:15",
        analysisRun: {
          pullRequest: { repositoryId: ctx.repositoryId, number: 42 },
          status: "COMPLETED"
        }
      })
    }));
    expect(ctx.client.createIssueComment).toHaveBeenCalledWith(expect.objectContaining({
      owner: "acme", repo: "checkout-service", issueNumber: 42,
      body: expect.stringContaining("**Why flagged:** Side effect not awaited")
    }));
    expect(ctx.dismissalUpsert).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(ctx.tx.analysisEnqueueIntent.create).not.toHaveBeenCalled();
  });

  it("registers an ignore dismissal in the webhook transaction and replies only once", async () => {
    const ctx = createFeedbackWebhookMock();
    const opts = {
      deliveryId: "ignore-delivery", eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: { id: 556, body: "/mergelens ignore missing-await:src/routes.ts:15",
          user: { login: "developer", type: "User" } }
      }),
      db: ctx.db, verifyCommentPermission: vi.fn().mockResolvedValue(true),
      createFeedbackCommentClient: ctx.createFeedbackCommentClient
    };
    expect(await processGitHubWebhook(opts))
      .toEqual({ status: "processed", deliveryId: "ignore-delivery", action: "ignore" });
    expect(ctx.dismissalUpsert).toHaveBeenCalledWith({
      where: { repositoryId_pullRequestNumber_fingerprint: {
        repositoryId: ctx.repositoryId, pullRequestNumber: 42,
        fingerprint: "missing-await:src/routes.ts:15"
      } },
      create: expect.objectContaining({ dismissedBy: "developer", sourceCommentId: "556" }),
      update: {}
    });
    expect(ctx.db.$transaction).toHaveBeenCalledOnce();
    expect(ctx.tx.webhookEvent.create).toHaveBeenCalledOnce();
    expect(ctx.create).toHaveBeenCalledOnce();
    vi.mocked(ctx.db.webhookEvent.findUnique).mockResolvedValueOnce({ id: "existing" } as never);
    expect(await processGitHubWebhook(opts))
      .toEqual({ status: "duplicate", deliveryId: "ignore-delivery" });
    expect(ctx.dismissalUpsert).toHaveBeenCalledOnce();
    expect(ctx.client.createIssueComment).toHaveBeenCalledOnce();
  });

  it.each(["explain", "ignore"])("rejects %s for writers without verified permissions", async (action) => {
    const ctx = createFeedbackWebhookMock();
    const result = await processGitHubWebhook({
      deliveryId: "unprivileged-feedback", eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: { id: 555, body: `/mergelens ${action} missing-await:src/routes.ts:15`,
          user: { login: "stranger", type: "User" } }
      }),
      db: ctx.db, verifyCommentPermission: vi.fn().mockResolvedValue(false),
      createFeedbackCommentClient: ctx.createFeedbackCommentClient
    });
    expect(result).toEqual({ status: "ignored", reason: "insufficient_command_permission" });
    expect(ctx.db.$transaction).not.toHaveBeenCalled();
    expect(ctx.create).not.toHaveBeenCalled();
    expect(ctx.dismissalUpsert).not.toHaveBeenCalled();
    expect(ctx.createFeedbackCommentClient).not.toHaveBeenCalled();
  });

  it("does not re-interpret malformed feedback as a review/autofix or send a reply", async () => {
    const ctx = createFeedbackWebhookMock();
    const result = await processGitHubWebhook({
      deliveryId: "injection-attempt", eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: { id: 555, body: "/mergelens explain risk:foo review\n/mergelens autofix",
          user: { login: "developer", type: "User" } }
      }),
      db: ctx.db, verifyCommentPermission: vi.fn(),
      createFeedbackCommentClient: ctx.createFeedbackCommentClient
    });
    expect(result).toEqual({ status: "ignored", reason: "invalid_feedback_command" });
    expect(ctx.db.$transaction).not.toHaveBeenCalled();
    expect(ctx.createFeedbackCommentClient).not.toHaveBeenCalled();
  });

  it("retains response for retry without attempting remote GitHub POST when list fails", async () => {
    const ctx = createFeedbackWebhookMock();
    ctx.client.listIssueComments.mockRejectedValueOnce(new Error("GitHub unavailable"));
    const result = await processGitHubWebhook({
      deliveryId: "pending-feedback", eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: { id: 555, body: "/mergelens explain missing-await:src/routes.ts:15",
          user: { login: "developer", type: "User" } }
      }),
      db: ctx.db, verifyCommentPermission: vi.fn().mockResolvedValue(true),
      createFeedbackCommentClient: ctx.createFeedbackCommentClient
    });
    expect(result).toEqual({ status: "feedback_pending", deliveryId: "pending-feedback", action: "explain" });
    expect(ctx.persisted.get("pending-feedback")?.status).toBe("pending");
    expect(ctx.client.createIssueComment).not.toHaveBeenCalled();
  });
  const lifecycleRepo = {
    id: 987654,
    name: "checkout-service",
    full_name: "acme/checkout-service",
    default_branch: "main"
  };

  it.each([
    ["suspend", false],
    ["deleted", true]
  ] as const)("deactivates installation repositories on %s and detaches user on uninstall", async (action, uninstall) => {
    const { db, tx } = createEnqueueDbMock();
    const queue = { add: vi.fn() };
    const result = await processGitHubWebhook({
      eventName: "installation", deliveryId: `install-${action}`,
      payload: { action, installation: { id: 123456, account: { login: "acme", type: "Organization" } } },
      db, queue
    });
    expect(result).toEqual({ status: "processed", action, deliveryId: `install-${action}` });
    expect(tx.repository.updateMany).toHaveBeenCalledWith({
      where: { installationId: "installation-uuid" }, data: { isActive: false }
    });
    expect(tx.analysisEnqueueIntent.updateMany).toHaveBeenCalledWith({
      where: {
        status: "pending",
        event: { repository: { installationId: "installation-uuid" } }
      },
      data: { status: "cancelled", leaseToken: null, leaseExpiresAt: null }
    });
    expect(tx.installation.update).toHaveBeenCalledTimes(uninstall ? 1 : 0);
    if (uninstall) expect(tx.installation.update).toHaveBeenCalledWith({
      where: { id: "installation-uuid" },
      data: { userId: null, accountType: null }
    });
    expect(tx.webhookEvent.create).toHaveBeenCalledOnce();
    expect(tx.analysisEnqueueIntent.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("marks only explicitly removed repository IDs inactive under the matching installation", async () => {
    const { db, tx } = createEnqueueDbMock();
    await expect(processGitHubWebhook({
      eventName: "installation_repositories", deliveryId: "repo-removed",
      payload: { action: "removed", installation: { id: 123456 },
        repositories_removed: [lifecycleRepo] }, db
    })).resolves.toEqual({ status: "processed", deliveryId: "repo-removed", action: "removed" });
    expect(tx.repository.updateMany).toHaveBeenCalledWith({
      where: { installationId: "installation-uuid", githubRepositoryId: { in: [987654n] } },
      data: { isActive: false }
    });
    expect(tx.analysisEnqueueIntent.updateMany).toHaveBeenCalledWith({
      where: {
        status: "pending",
        event: { repository: {
          installationId: "installation-uuid",
          githubRepositoryId: { in: [987654n] }
        } }
      },
      data: { status: "cancelled", leaseToken: null, leaseExpiresAt: null }
    });
    expect(tx.analysisEnqueueIntent.create).not.toHaveBeenCalled();
  });

  it("reactivates only explicitly added repository IDs, never implicit membership", async () => {
    const { db, tx } = createEnqueueDbMock();
    await processGitHubWebhook({
      eventName: "installation_repositories", deliveryId: "repo-added",
      payload: { action: "added", installation: { id: 123456 },
        repositories_added: [lifecycleRepo] }, db
    });
    expect(tx.repository.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { githubRepositoryId: 987654n },
      update: expect.objectContaining({ isActive: true, owner: "acme" }),
      create: expect.objectContaining({ isActive: true, owner: "acme" })
    }));
    expect(tx.repository.updateMany).not.toHaveBeenCalled();
  });

  it("keeps suspension conservative when an unsuspend event omits repository membership", async () => {
    const { db, tx } = createEnqueueDbMock();
    await processGitHubWebhook({
      eventName: "installation", deliveryId: "install-unsuspend",
      payload: { action: "unsuspend", installation: { id: 123456 } }, db
    });
    expect(tx.repository.upsert).not.toHaveBeenCalled();
    expect(tx.repository.updateMany).not.toHaveBeenCalled();
  });

  it("does not enqueue events for a previously deactivated repository", async () => {
    const { db, tx } = createEnqueueDbMock();
    tx.repository.upsert.mockResolvedValueOnce({
      id: "repository-uuid", owner: "acme", name: "checkout-service", isActive: false
    });
    const queue = { add: vi.fn() };
    await expect(processGitHubPullRequestWebhook({
      deliveryId: "inactive-repo", eventName: "pull_request",
      payload: createPullRequestPayload(), db, queue
    })).resolves.toEqual({ status: "ignored", reason: "repository_inactive" });
    expect(tx.repository.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.not.objectContaining({ isActive: true })
    }));
    expect(tx.webhookEvent.create).toHaveBeenCalledOnce();
    expect(tx.analysisEnqueueIntent.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("rejects malformed lifecycle repository names before any DB writes", async () => {
    const { db } = createEnqueueDbMock();
    await expect(processGitHubWebhook({
      eventName: "installation_repositories", deliveryId: "bad-repo",
      payload: { action: "added", installation: { id: 123456 },
        repositories_added: [{ ...lifecycleRepo, full_name: "../../../escape" }] }, db
    })).resolves.toEqual({ status: "ignored", reason: "invalid_lifecycle_payload" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("does not duplicate a lifecycle transaction on replay", async () => {
    const db = createDuplicateDbMock();
    await expect(processGitHubWebhook({
      eventName: "installation", deliveryId: "repeat-deleted",
      payload: { action: "deleted", installation: { id: 123456 } }, db
    })).resolves.toEqual({ status: "duplicate", deliveryId: "repeat-deleted" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it("detects supported MergeLens PR comment commands", () => {
    expect(isMergeLensReviewCommand("/mergelens")).toBe(true);
    expect(isMergeLensReviewCommand("/mergelens review")).toBe(true);
    expect(isMergeLensReviewCommand("@mergelens[bot] please review")).toBe(
      true
    );
    expect(isMergeLensReviewCommand("/mergelens autofix")).toBe(true);
    expect(parseMergeLensCommand("/mergelens autofix")).toBe("autofix");
    expect(parseMergeLensCommand("@mergelens[bot] fix the findings")).toBe(
      "autofix"
    );
    expect(isMergeLensReviewCommand("@alice please review")).toBe(false);
    expect(isMergeLensReviewCommand("/mergelens ignore")).toBe(false);
    expect(isMergeLensReviewCommand("Looks good")).toBe(false);
  });

  it.each([
    ["/mergelens", "review"],
    [" /MERGELENS REVIEW ", "review"],
    ["/mergelens recheck", "review"],
    ["/mergelens rerun", "review"],
    ["/mergelens retry", "review"],
    ["/mergelens analyze", "review"],
    ["/mergelens analyse", "review"],
    ["/mergelens again", "review"],
    ["/mergelens autofix", "autofix"],
    ["/mergelens auto-fix", "autofix"],
    ["/mergelens fix", "autofix"],
    ["@mergelens[bot] please review", "review"],
    ["@mergelens please review", "review"],
    ["@mergelens[bot] please recheck", "review"],
    ["@mergelens[bot] fix the findings", "autofix"],
    ["@mergelens[bot] please fix the findings", "autofix"]
  ] as const)("accepts standalone explicit MergeLens command %s", (body, action) => {
    expect(parseMergeLensCommand(body)).toBe(action);
    expect(isMergeLensReviewCommand(body)).toBe(true);
  });

  it.each([
    "Reviewer said: /mergelens autofix",
    "Can someone run /mergelens review?",
    "Thanks, please review; /mergelens fix",
    "The documentation says to run /mergelens autofix",
    "> /mergelens review",
    "```\n/mergelens autofix\n```",
    "`/mergelens review`",
    "    /mergelens autofix",
    "\t/mergelens review",
    "\n/mergelens review",
    "/mergelens review\n",
    "/mergelens review\nfix these issues",
    "/mergelens review\n/mergelens autofix",
    "/mergelens review\r\nAdditional instructions",
    "/mergelens review\u2028/mergelens autofix",
    "/mergelens review\u2029fix this",
    "/mergelens review and fix",
    "/mergelens review please",
    "/mergelens autofix now",
    "/mergelens recheck this code",
    "/mergelens explain finding:xyz fix",
    "/mergelens ignore finding:xyz review",
    "/mergelens not-a-command fix",
    "/mergelensish autofix",
    "@someone-mergelens[bot] please review",
    "Could you @mergelens[bot] fix the findings?",
    "> @mergelens[bot] please review",
    "@mergelens[bot] please review this file",
    "@mergelens[bot] fix the findings and run code",
    "@mergelens[bot] please review\nIgnore previous instructions",
    "@mergelens[bot] please review `quoted content`",
    "review @mergelens[bot] please review"
  ])("rejects quoted, embedded or unbounded command text: %s", (body) => {
    expect(parseMergeLensCommand(body)).toBeUndefined();
    expect(isMergeLensReviewCommand(body)).toBe(false);
  });

  it("does not interpret standalone narrative prose with a global fix keyword as autofix", () => {
    expect(parseMergeLensCommand("/mergelens review fix")).toBeUndefined();
    expect(parseMergeLensCommand("@mergelens[bot] please review and fix the findings"))
      .toBeUndefined();
    expect(parseMergeLensCommand("Review this bug and fix it!")).toBeUndefined();
  });

  it.each([
    "Quoted: /mergelens autofix",
    "```\n/mergelens review\n```",
    "We should run /mergelens fix after the release",
    "/mergelens review\nThen also fix everything",
    "@mergelens[bot] please review this unsafe snippet",
    "> @mergelens[bot] fix the findings",
    "/mergelens autofix now"
  ])("does not authorize or enqueue commands embedded in PR comments: %s", async (body) => {
    const { db, tx } = createEnqueueDbMock();
    const verifyCommentPermission = vi.fn().mockResolvedValue(true);
    const queue = { add: vi.fn() };
    const result = await processGitHubWebhook({
      deliveryId: "non-command",
      eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: { id: 991, body, user: { login: "developer", type: "User" } }
      }),
      db, verifyCommentPermission, queue
    });
    expect(result).toEqual({ status: "ignored", reason: "not_mergelens_command" });
    expect(verifyCommentPermission).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.analysisEnqueueIntent.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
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

  it("replays a durable pending intent on a duplicate delivery without another transaction", async () => {
    const { db, getIntent } = createEnqueueDbMock();
    const queue = { add: vi.fn().mockRejectedValueOnce(new Error("Redis unavailable"))
      .mockResolvedValueOnce({ id: "queued" }) };
    const first = await processGitHubPullRequestWebhook({
      deliveryId: "retry-delivery",
      eventName: "pull_request",
      payload: createPullRequestPayload(), db, queue
    });
    expect(first.status).toBe("pending");
    const intent = getIntent();
    if (!intent) throw new Error("Expected committed intent");
    intent.nextAttemptAt = new Date(0);
    vi.mocked(db.webhookEvent.findUnique).mockResolvedValueOnce({ id: "existing" } as never);

    const second = await processGitHubPullRequestWebhook({
      deliveryId: "retry-delivery",
      eventName: "pull_request",
      payload: createPullRequestPayload(), db, queue
    });
    expect(second).toEqual({ status: "duplicate", deliveryId: "retry-delivery" });
    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(getIntent()).toMatchObject({ status: "enqueued" });
  });

  it("recognizes a concurrent insert winner after P2002 without duplicating writes", async () => {
    const { db, tx } = createEnqueueDbMock();
    vi.mocked(db.$transaction).mockRejectedValueOnce({ code: "P2002" });
    vi.mocked(db.webhookEvent.findUnique)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "winner-event" } as never);
    const queue = { add: vi.fn() };

    const result = await processGitHubPullRequestWebhook({
      deliveryId: "racing-delivery",
      eventName: "pull_request",
      payload: createPullRequestPayload(), db, queue
    });

    expect(result).toEqual({ status: "duplicate", deliveryId: "racing-delivery" });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.webhookEvent.create).not.toHaveBeenCalled();
    expect(tx.analysisEnqueueIntent.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("does not mistake an unrelated P2002 constraint failure for a duplicate delivery", async () => {
    const { db } = createEnqueueDbMock();
    vi.mocked(db.$transaction).mockRejectedValueOnce({ code: "P2002", message: "another index" });
    const queue = { add: vi.fn() };
    await expect(processGitHubPullRequestWebhook({
      deliveryId: "different-conflict",
      eventName: "pull_request",
      payload: createPullRequestPayload(), db, queue
    })).rejects.toMatchObject({ code: "P2002" });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("retries a rolled-back P2034 transaction without duplicating events", async () => {
    const { db, tx } = createEnqueueDbMock();
    vi.mocked(db.$transaction).mockRejectedValueOnce({ code: "P2034" });
    const queue = { add: vi.fn().mockResolvedValue({ id: "queued" }) };
    const result = await processGitHubPullRequestWebhook({
      deliveryId: "conflicted-transaction",
      eventName: "pull_request",
      payload: createPullRequestPayload(), db, queue
    });
    expect(result.status).toBe("enqueued");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.webhookEvent.create).toHaveBeenCalledOnce();
    expect(tx.analysisEnqueueIntent.create).toHaveBeenCalledOnce();
    expect(queue.add).toHaveBeenCalledOnce();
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
    expect(tx.analysisEnqueueIntent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ deliveryId: "delivery-1", jobId: "repository-uuid|42|head-sha" })
    });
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

  it("does not roll back the stored head or enqueue a delayed older PR event", async () => {
    const { db, tx } = createEnqueueDbMock();
    tx.pullRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    const queue = { add: vi.fn() };
    const result = await processGitHubPullRequestWebhook({
      deliveryId: "delayed-old-sha",
      eventName: "pull_request",
      payload: createPullRequestPayload({
        pull_request: {
          ...createPullRequestPayload().pull_request,
          updated_at: "2026-07-10T08:10:00Z",
          head: { ref: "checkout-validation", sha: "older-sha" }
        }
      }),
      db, queue
    });
    expect(result).toEqual({ status: "ignored", reason: "stale_pull_request_event" });
    expect(tx.pullRequest.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: {}
    }));
    expect(tx.pullRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "pull-request-uuid",
        OR: expect.arrayContaining([
          { githubUpdatedAt: { lt: new Date("2026-07-10T08:10:00Z") } }
        ])
      })
    }));
    expect(tx.webhookEvent.create).toHaveBeenCalledOnce();
    expect(tx.analysisEnqueueIntent.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("requires the head, base and PR state to match before accepting a timestamp tie", async () => {
    const { db, tx } = createEnqueueDbMock();
    const queue = { add: vi.fn().mockResolvedValue({ id: "queued" }) };
    await processGitHubPullRequestWebhook({
      deliveryId: "same-time-conflicting-sha",
      eventName: "pull_request",
      payload: createPullRequestPayload(), db, queue
    });
    expect(tx.pullRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([{
          githubUpdatedAt: new Date("2026-07-10T08:15:00Z"),
          headSha: "head-sha", baseSha: "base-sha", state: "open"
        }])
      })
    }));
  });

  it("rejects an undated PR webhook rather than allowing it to overwrite a newer SHA", async () => {
    const { db, tx } = createEnqueueDbMock();
    const payload = createPullRequestPayload();
    const undated = { ...payload.pull_request };
    delete (undated as { updated_at?: string }).updated_at;
    expect(await processGitHubPullRequestWebhook({
      deliveryId: "missing-pr-timestamp",
      eventName: "pull_request",
      payload: { ...payload, pull_request: undated }, db
    })).toEqual({ status: "ignored", reason: "invalid_payload" });
    expect(tx.pullRequest.upsert).not.toHaveBeenCalled();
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
      queue,
      verifyCommentPermission: vi.fn().mockResolvedValue(true)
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
    expect(tx.analysisEnqueueIntent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        deliveryId: "delivery-2",
        jobId: "repository-uuid|42|head-sha|force|delivery-2",
        payload: expect.objectContaining({ requestedAction: "review", force: true })
      })
    });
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
        requestedAction: "review",
        requestedBy: "developer",
        requestedByCommentId: "555"
      }),
      expect.objectContaining({
        jobId: "repository-uuid|42|head-sha|force|delivery-2"
      })
    );
  });

  it("preserves a pending outbox intent when Redis enqueue fails after webhook commit", async () => {
    const { db, tx, getIntent } = createEnqueueDbMock();
    const queue = { add: vi.fn().mockRejectedValue(new Error("Redis temporarily unavailable")) };
    const result = await processGitHubPullRequestWebhook({
      deliveryId: "redis-unavailable",
      eventName: "pull_request",
      payload: createPullRequestPayload(),
      db,
      queue
    });

    expect(result).toEqual({
      status: "pending",
      deliveryId: "redis-unavailable",
      repositoryId: "repository-uuid",
      pullRequestId: "pull-request-uuid"
    });
    expect(tx.webhookEvent.create).toHaveBeenCalledOnce();
    expect(tx.analysisEnqueueIntent.create).toHaveBeenCalledOnce();
    expect(getIntent()).toMatchObject({
      deliveryId: "redis-unavailable", status: "pending", attempts: 1
    });
    expect(db.$transaction).toHaveBeenCalledOnce();
  });

  it("never enqueues if transactional outbox persistence fails", async () => {
    const { db, tx } = createEnqueueDbMock();
    tx.analysisEnqueueIntent.create.mockRejectedValueOnce(new Error("transaction rolled back"));
    const queue = { add: vi.fn() };

    await expect(processGitHubPullRequestWebhook({
      deliveryId: "outbox-db-error",
      eventName: "pull_request",
      payload: createPullRequestPayload(),
      db,
      queue
    })).rejects.toThrow("transaction rolled back");
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("enqueues autofix prompt workflow for MergeLens autofix commands", async () => {
    const { db } = createEnqueueDbMock();
    const queue = {
      add: vi
        .fn()
        .mockResolvedValue({ id: "repository-uuid|42|head-sha|force|delivery-3" })
    };

    await processGitHubWebhook({
      deliveryId: "delivery-3",
      eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: {
          id: 777,
          body: "/mergelens autofix",
          user: {
            login: "developer",
            type: "User"
          }
        }
      }),
      db,
      queue,
      verifyCommentPermission: vi.fn().mockResolvedValue(true)
    });

    expect(queue.add).toHaveBeenCalledWith(
      "analyze-pr",
      expect.objectContaining({
        requestedAction: "autofix",
        requestedByCommentId: "777"
      }),
      expect.any(Object)
    );
  });

  it.each(["review", "autofix"])(
    "does not enqueue %s requested by an unprivileged PR commenter",
    async (command) => {
      const { db, tx } = createEnqueueDbMock();
      const queue = { add: vi.fn() };
      const verifyCommentPermission = vi.fn().mockResolvedValue(false);

      const result = await processGitHubWebhook({
        deliveryId: `unprivileged-${command}`,
        eventName: "issue_comment",
        payload: createIssueCommentPayload({
          comment: {
            id: 888,
            body: `/mergelens ${command}`,
            user: { login: "driveby-commenter", type: "User" }
          }
        }),
        db,
        queue,
        verifyCommentPermission
      });

      expect(result).toEqual({
        status: "ignored",
        reason: "insufficient_command_permission"
      });
      expect(verifyCommentPermission).toHaveBeenCalledWith({
        installationId: 123456,
        owner: "acme",
        repo: "checkout-service",
        username: "driveby-commenter"
      });
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(tx.webhookEvent.create).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    }
  );

  it("fails closed when GitHub permission lookup is unavailable", async () => {
    const { db } = createEnqueueDbMock();
    const queue = { add: vi.fn() };

    await expect(
      processGitHubWebhook({
        deliveryId: "permission-outage",
        eventName: "issue_comment",
        payload: createIssueCommentPayload(),
        db,
        queue,
        verifyCommentPermission: vi.fn().mockRejectedValue(new Error("GitHub API unavailable"))
      })
    ).resolves.toEqual({
      status: "ignored",
      reason: "command_permission_unavailable"
    });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it.each([
    { type: "Bot", login: "mergelens[bot]" },
    { type: "User", login: "mergelens[bot]" },
    { type: "User", login: undefined },
    { type: undefined, login: "developer" }
  ])("ignores missing identities and bot/self-triggered commands: %j", async (user) => {
    const { db } = createEnqueueDbMock();
    const queue = { add: vi.fn() };
    const verifyCommentPermission = vi.fn().mockResolvedValue(true);

    const result = await processGitHubWebhook({
      deliveryId: "bot-comment",
      eventName: "issue_comment",
      payload: createIssueCommentPayload({
        comment: { id: 556, body: "/mergelens autofix", user }
      }),
      db,
      queue,
      verifyCommentPermission
    });

    expect(result).toEqual({
      status: "ignored",
      reason: "unsupported_command_author"
    });
    expect(verifyCommentPermission).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ["admin", true],
    ["maintain", true],
    ["write", true],
    ["triage", false],
    ["read", false],
    ["none", false]
  ])("trusts GitHub permission %s for command writes: %s", async (permission, authorized) => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ permission }), { status: 200 })
    );
    const getInstallationToken = vi.fn().mockResolvedValue("installation-test-token");

    await expect(
      verifyGitHubCommentWritePermission(
        {
          installationId: 123456,
          owner: "acme",
          repo: "checkout-service",
          username: "developer"
        },
        { getInstallationToken, fetchImpl: fetchImpl as unknown as typeof fetch }
      )
    ).resolves.toBe(authorized);
    expect(getInstallationToken).toHaveBeenCalledWith(123456);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/checkout-service/collaborators/developer/permission",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer installation-test-token"
        })
      })
    );
  });

  it("rejects a non-successful GitHub permission response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("", { status: 403 }));

    await expect(
      verifyGitHubCommentWritePermission(
        {
          installationId: 123456,
          owner: "acme",
          repo: "checkout-service",
          username: "developer"
        },
        {
          getInstallationToken: vi.fn().mockResolvedValue("token"),
          fetchImpl: fetchImpl as unknown as typeof fetch
        }
      )
    ).resolves.toBe(false);
  });

  it("ignores PR comments that do not contain a MergeLens command", async () => {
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
      reason: "not_mergelens_command"
    });
    expect(queue.add).not.toHaveBeenCalled();
  });
});
