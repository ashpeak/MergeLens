import type { Prisma } from "../generated/prisma/client.js";
import { z } from "zod";

import { prisma } from "../db/prisma.js";
import { createInstallationAccessToken } from "../github/github-app-auth.js";
import { GitHubRestIssueCommentClient } from "../github/pr-comment.service.js";
import {
  githubIssueCommentWebhookPayloadSchema,
  githubPullRequestWebhookPayloadSchema,
  isSupportedPullRequestAction,
  type GitHubIssueCommentWebhookPayload,
  type GitHubPullRequestWebhookPayload
} from "../github/webhook.types.js";
import type { PrAnalysisQueueWriter } from "../queues/analysis.queue.js";
import {
  dispatchAnalysisOutboxIntent,
  persistAnalysisOutboxIntent,
  type AnalysisOutboxStore
} from "./analysis-outbox.service.js";
import {
  dispatchReviewFeedbackReply,
  isReviewFeedbackCommandIntent,
  parseReviewFeedbackCommand,
  registerReviewFeedbackCommand,
  type FeedbackReplyClient,
  type ReviewFeedbackStore
} from "./review-feedback.service.js";

export type WebhookProcessingResult =
  | {
      status: "duplicate";
      deliveryId: string;
    }
  | {
      status: "ignored";
      reason: string;
    }
  | {
      status: "enqueued";
      deliveryId: string;
      repositoryId: string;
      pullRequestId: string;
    }
  | {
      status: "pending";
      deliveryId: string;
      repositoryId: string;
      pullRequestId: string;
    }
  | {
      status: "processed";
      deliveryId: string;
      action: string;
    }
  | {
      status: "feedback_pending";
      deliveryId: string;
      action: "explain" | "ignore";
    };

export type GitHubWebhookPersistence = Pick<
  typeof prisma,
  "webhookEvent" | "installation" | "repository" | "pullRequest" | "$transaction"
> & AnalysisOutboxStore;

export type GitHubWebhookServiceDependencies = {
  db?: GitHubWebhookPersistence;
  queue?: PrAnalysisQueueWriter;
  verifyCommentPermission?: GitHubCommentPermissionVerifier;
  createFeedbackCommentClient?: (installationId: number) => Promise<FeedbackReplyClient>;
};

export type GitHubCommentPermissionVerifier = (input: {
  installationId: number;
  owner: string;
  repo: string;
  username: string;
}) => Promise<boolean>;

/** Require repository write access before a comment can spend review quota or request a fix. */
export async function verifyGitHubCommentWritePermission(
  input: Parameters<GitHubCommentPermissionVerifier>[0],
  options: {
    getInstallationToken?: (installationId: number) => Promise<string>;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<boolean> {
  const token = options.getInstallationToken
    ? await options.getInstallationToken(input.installationId)
    : (await createInstallationAccessToken({ installationId: input.installationId })).token;
  const response = await (options.fetchImpl ?? fetch)(
    `https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/collaborators/${encodeURIComponent(input.username)}/permission`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "MergeLens",
        "x-github-api-version": "2022-11-28"
      },
      signal: AbortSignal.timeout(5_000)
    }
  );

  if (!response.ok) {
    return false;
  }

  const body = (await response.json()) as { permission?: unknown };
  return body.permission === "write" || body.permission === "maintain" || body.permission === "admin";
}

function parseGitHubDate(value: string | null | undefined) {
  return value ? new Date(value) : null;
}

function payloadForJsonColumn(payload: unknown) {
  return payload as unknown as Prisma.InputJsonValue;
}

export function isMergeLensReviewCommand(body: string | null | undefined) {
  return parseMergeLensCommand(body) !== undefined;
}

export function parseMergeLensCommand(
  body: string | null | undefined
): "review" | "autofix" | undefined {
  const normalizedBody = body?.trim().toLowerCase();

  // Only a standalone, single-line command may start a paid analysis or
  // autofix. Never execute a command quoted in code, conversation, or prose.
  // Indentation of four spaces (or any tab) can denote a Markdown code block.
  const leadingWhitespace = body?.match(/^[ \t]*/)?.[0] ?? "";
  if (!normalizedBody || /[\r\n\u2028\u2029]/.test(body ?? "") ||
      leadingWhitespace.includes("\t") || leadingWhitespace.length >= 4) {
    return undefined;
  }

  const slashCommand = normalizedBody.match(
    /^\/mergelens(?:[ \t]+([a-z-]+))?$/
  );
  if (slashCommand) {
    const verb = slashCommand[1];
    if (verb === undefined || [
      "review", "recheck", "rerun", "retry", "analyze", "analyse", "again"
    ].includes(verb)) {
      return "review";
    }
    return ["autofix", "auto-fix", "fix"].includes(verb)
      ? "autofix" : undefined;
  }

  // Retain human-authored legacy mentions, but ONLY when the bot is addressed
  // at the start and the remaining text is a recognized fixed phrase.
  const mention = normalizedBody.match(/^@mergelens(?:\[bot\])?[ \t]+(.+)$/);
  if (mention) {
    const request = mention[1]!.trim().replace(/[ \t]+/g, " ");
    if ([
      "review", "please review", "recheck", "please recheck",
      "rerun", "please rerun", "analyze", "please analyze",
      "analyse", "please analyse"
    ].includes(request)) {
      return "review";
    }
    if ([
      "fix", "please fix", "fix the findings", "please fix the findings",
      "autofix", "please autofix", "auto-fix", "please auto-fix"
    ].includes(request)) {
      return "autofix";
    }
  }
  return undefined;
}

async function findDuplicateDelivery(
  db: GitHubWebhookPersistence,
  deliveryId: string
) {
  return db.webhookEvent.findUnique({
    where: {
      githubDeliveryId: deliveryId
    },
    select: {
      id: true
    }
  });
}

function hasPrismaErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === code;
}

/**
 * Concurrent GitHub retries can pass the initial duplicate lookup together.
 * The unique delivery constraint determines which transaction wins. The loser
 * must replay that committed intent, never create a second event or outbox row.
 * Only treat P2002 as a duplicate if this exact delivery actually exists.
 */
async function commitWebhookDelivery<T>(input: {
  db: GitHubWebhookPersistence;
  queue?: PrAnalysisQueueWriter;
  deliveryId: string;
  transaction: () => Promise<T>;
}): Promise<{ duplicate: false; value: T } | { duplicate: true }> {
  for (let retry = 0; retry < 3; retry++) {
    try {
      return { duplicate: false, value: await input.transaction() };
    } catch (error) {
      if (hasPrismaErrorCode(error, "P2002")) {
        const existing = await findDuplicateDelivery(input.db, input.deliveryId);
        if (existing) {
          await dispatchAnalysisOutboxIntent({
            deliveryId: input.deliveryId, db: input.db, queue: input.queue
          });
          return { duplicate: true };
        }
      }
      // Prisma reports write conflicts and deadlocks as P2034. Retry the
      // entire transaction; never reuse partial work from a rolled-back tx.
      if (hasPrismaErrorCode(error, "P2034") && retry < 2) continue;
      throw error;
    }
  }
  throw new Error("Webhook database transaction retry limit exceeded");
}

async function upsertInstallationAndRepository(
  tx: Prisma.TransactionClient,
  payload: Pick<
    GitHubPullRequestWebhookPayload | GitHubIssueCommentWebhookPayload,
    "installation" | "repository"
  >
) {
  const repositoryOwner = payload.repository.owner.login;
  const accountLogin = payload.installation.account?.login ?? repositoryOwner;
  const accountType = payload.installation.account?.type;

  const installation = await tx.installation.upsert({
    where: {
      githubInstallationId: BigInt(payload.installation.id)
    },
    update: {
      accountLogin,
      accountType
    },
    create: {
      githubInstallationId: BigInt(payload.installation.id),
      accountLogin,
      accountType
    }
  });

  const repository = await tx.repository.upsert({
    where: {
      githubRepositoryId: BigInt(payload.repository.id)
    },
    update: {
      installationId: installation.id,
      owner: repositoryOwner,
      name: payload.repository.name,
      fullName: payload.repository.full_name,
      defaultBranch: payload.repository.default_branch
      // Only an explicit repository_added/installation.created event may
      // reactivate removed/suspended repository membership.
    },
    create: {
      githubRepositoryId: BigInt(payload.repository.id),
      installationId: installation.id,
      owner: repositoryOwner,
      name: payload.repository.name,
      fullName: payload.repository.full_name,
      defaultBranch: payload.repository.default_branch,
      isActive: true
    }
  });

  return {
    installation,
    repository
  };
}

const installationRepositorySchema = z.object({
  id: z.number().int().positive().safe(),
  name: z.string().min(1).max(100),
  full_name: z.string().min(3).max(255),
  default_branch: z.string().nullable().optional()
}).refine((repo) => repo.full_name.split("/").length === 2 &&
  repo.full_name.endsWith(`/${repo.name}`), "Malformed GitHub repository name");

const lifecyclePayloadSchema = z.object({
  action: z.enum(["created", "deleted", "suspend", "unsuspend", "added", "removed"]),
  installation: z.object({
    id: z.number().int().positive().safe(),
    account: z.object({
      login: z.string().optional(),
      type: z.string().optional()
    }).optional()
  }),
  repositories: z.array(installationRepositorySchema).max(1000).optional(),
  repositories_added: z.array(installationRepositorySchema).max(1000).optional(),
  repositories_removed: z.array(installationRepositorySchema).max(1000).optional()
});

async function processInstallationLifecycleWebhook(input: {
  deliveryId: string;
  eventName: "installation" | "installation_repositories";
  payload: unknown;
} & GitHubWebhookServiceDependencies): Promise<WebhookProcessingResult> {
  const { deliveryId, eventName, db = prisma as unknown as GitHubWebhookPersistence, queue } = input;
  const parsed = lifecyclePayloadSchema.safeParse(input.payload);
  if (!parsed.success ||
      (eventName === "installation" && !["created", "deleted", "suspend", "unsuspend"].includes(parsed.data.action)) ||
      (eventName === "installation_repositories" && !["added", "removed"].includes(parsed.data.action))) {
    return { status: "ignored", reason: "invalid_lifecycle_payload" };
  }
  const data = parsed.data;
  if (await findDuplicateDelivery(db, deliveryId)) {
    return { status: "duplicate", deliveryId };
  }

  const committed = await commitWebhookDelivery({
    db, queue, deliveryId,
    transaction: () => db.$transaction(async (tx) => {
      const installation = await tx.installation.upsert({
        where: { githubInstallationId: BigInt(data.installation.id) },
        update: {
          ...(data.installation.account?.login ? { accountLogin: data.installation.account.login } : {}),
          ...(data.installation.account?.type ? { accountType: data.installation.account.type } : {})
        },
        create: {
          githubInstallationId: BigInt(data.installation.id),
          accountLogin: data.installation.account?.login,
          accountType: data.installation.account?.type
        }
      });
      if (data.action === "suspend" || data.action === "deleted") {
        await tx.repository.updateMany({
          where: { installationId: installation.id },
          data: { isActive: false }
        });
        // Stop any accepted-but-not-yet-dispatched analysis for this install.
        // Already-running Redis jobs still require a worker-side eligibility
        // check; this transaction cannot retract a running GitHub operation.
        await (tx as unknown as AnalysisOutboxStore).analysisEnqueueIntent.updateMany({
          where: {
            status: "pending",
            event: { repository: { installationId: installation.id } }
          },
          data: { status: "cancelled", leaseToken: null, leaseExpiresAt: null }
        });
        if (data.action === "deleted") {
          // Detach authorization without destructively deleting history,
          // analysis runs, BYOK credentials, or audit records.
          await tx.installation.update({
            where: { id: installation.id },
            data: { userId: null, accountType: null }
          });
        }
      } else if (data.action === "removed") {
        if (data.repositories_removed?.length) {
          const removedIds = data.repositories_removed.map((repo) => BigInt(repo.id));
          await tx.repository.updateMany({
            where: {
              installationId: installation.id,
              githubRepositoryId: { in: removedIds }
            },
            data: { isActive: false }
          });
          await (tx as unknown as AnalysisOutboxStore).analysisEnqueueIntent.updateMany({
            where: {
              status: "pending",
              event: {
                repository: {
                  installationId: installation.id,
                  githubRepositoryId: { in: removedIds }
                }
              }
            },
            data: { status: "cancelled", leaseToken: null, leaseExpiresAt: null }
          });
        }
      } else {
        // Unsuspend with no explicit repository list intentionally remains
        // inactive; GitHub can omit membership data in lifecycle events.
        const listed = data.action === "added"
          ? data.repositories_added ?? []
          : data.repositories ?? [];
        for (const repository of listed) {
          await tx.repository.upsert({
            where: { githubRepositoryId: BigInt(repository.id) },
            update: {
              installationId: installation.id,
              owner: repository.full_name.split("/")[0]!,
              name: repository.name,
              fullName: repository.full_name,
              defaultBranch: repository.default_branch,
              isActive: true
            },
            create: {
              githubRepositoryId: BigInt(repository.id),
              installationId: installation.id,
              owner: repository.full_name.split("/")[0]!,
              name: repository.name,
              fullName: repository.full_name,
              defaultBranch: repository.default_branch,
              isActive: true
            }
          });
        }
      }
      await tx.webhookEvent.create({
        data: {
          githubDeliveryId: deliveryId,
          githubEvent: eventName,
          action: data.action,
          payload: payloadForJsonColumn(data),
          processedAt: new Date()
        }
      });
    })
  });
  return committed.duplicate
    ? { status: "duplicate", deliveryId }
    : { status: "processed", deliveryId, action: data.action };
}

async function processPullRequestWebhook({
  deliveryId,
  eventName,
  payload,
  db = prisma as unknown as GitHubWebhookPersistence,
  queue
}: {
  deliveryId: string;
  eventName: string;
  payload: unknown;
} & GitHubWebhookServiceDependencies): Promise<WebhookProcessingResult> {
  if (eventName !== "pull_request") {
    return {
      status: "ignored",
      reason: "unsupported_event"
    };
  }

  const parsedPayload =
    githubPullRequestWebhookPayloadSchema.safeParse(payload);

  if (!parsedPayload.success) {
    return {
      status: "ignored",
      reason: "invalid_payload"
    };
  }

  const githubPayload = parsedPayload.data;

  if (!isSupportedPullRequestAction(githubPayload.action)) {
    return {
      status: "ignored",
      reason: "unsupported_action"
    };
  }

  const existingDelivery = await findDuplicateDelivery(db, deliveryId);

  if (existingDelivery) {
    await dispatchAnalysisOutboxIntent({ deliveryId, db, queue });
    return {
      status: "duplicate",
      deliveryId
    };
  }

  const pullRequest = githubPayload.pull_request;
  const incomingUpdatedAt = new Date(pullRequest.updated_at);

  const committed = await commitWebhookDelivery({ db, queue, deliveryId, transaction: () => db.$transaction(async (tx) => {
    const { repository } = await upsertInstallationAndRepository(
      tx,
      githubPayload
    );

    const pullRequestValues = {
      title: pullRequest.title,
      body: pullRequest.body,
      authorLogin: pullRequest.user.login,
      baseBranch: pullRequest.base.ref,
      headBranch: pullRequest.head.ref,
      baseSha: pullRequest.base.sha,
      headSha: pullRequest.head.sha,
      state: pullRequest.state,
      isDraft: pullRequest.draft ?? false,
      openedAt: parseGitHubDate(pullRequest.created_at),
      closedAt: parseGitHubDate(pullRequest.closed_at),
      mergedAt: parseGitHubDate(pullRequest.merged_at),
      githubUpdatedAt: incomingUpdatedAt
    };
    const existingOrCreated = await tx.pullRequest.upsert({
      where: {
        repositoryId_number: {
          repositoryId: repository.id,
          number: pullRequest.number
        }
      },
      // Ensure the row exists without overwriting a newer delivery.
      update: {},
      create: {
        repositoryId: repository.id,
        number: pullRequest.number,
        ...pullRequestValues
      }
    });
    const updated = await tx.pullRequest.updateMany({
      where: {
        id: existingOrCreated.id,
        OR: [
          { githubUpdatedAt: null },
          { githubUpdatedAt: { lt: incomingUpdatedAt } },
          // Timestamps can tie: never replace a different head or state
          // using only an equal-timestamp event.
          {
            githubUpdatedAt: incomingUpdatedAt,
            headSha: pullRequest.head.sha,
            baseSha: pullRequest.base.sha ?? null,
            state: pullRequest.state
          }
        ]
      },
      data: pullRequestValues
    });
    const stale = updated.count === 0;
    const storedPullRequest = stale
      ? existingOrCreated
      : await tx.pullRequest.findUniqueOrThrow({ where: { id: existingOrCreated.id } });

    await tx.webhookEvent.create({
      data: {
        githubDeliveryId: deliveryId,
        githubEvent: eventName,
        action: githubPayload.action,
        repositoryId: repository.id,
        pullRequestId: storedPullRequest.id,
        payload: payloadForJsonColumn(githubPayload),
        processedAt: new Date()
      }
    });

    if (!stale && repository.isActive !== false) await persistAnalysisOutboxIntent(tx as unknown as AnalysisOutboxStore, {
      installationId: githubPayload.installation.id,
      repositoryId: repository.id,
      owner: repository.owner,
      repo: repository.name,
      pullRequestNumber: storedPullRequest.number,
      headSha: storedPullRequest.headSha,
      baseSha: storedPullRequest.baseSha ?? undefined,
      deliveryId
    });

    return {
      repository,
      pullRequest: storedPullRequest,
      stale
    };
  }) });

  if (committed.duplicate) return { status: "duplicate", deliveryId };
  const result = committed.value;

  if (result.stale) {
    return { status: "ignored", reason: "stale_pull_request_event" };
  }

  if (result.repository.isActive === false) {
    return { status: "ignored", reason: "repository_inactive" };
  }

  const dispatchStatus = await dispatchAnalysisOutboxIntent({ deliveryId, db, queue });

  return {
    status: dispatchStatus === "enqueued" ? "enqueued" : "pending",
    deliveryId,
    repositoryId: result.repository.id,
    pullRequestId: result.pullRequest.id
  };
}

async function defaultFeedbackCommentClient(installationId: number): Promise<FeedbackReplyClient> {
  const { token } = await createInstallationAccessToken({ installationId });
  return new GitHubRestIssueCommentClient({ token });
}

async function tryDispatchFeedback(input: {
  deliveryId: string;
  installationId: number;
  db: GitHubWebhookPersistence;
  createClient: (installationId: number) => Promise<FeedbackReplyClient>;
}) {
  try {
    return await dispatchReviewFeedbackReply({
      db: input.db as unknown as ReviewFeedbackStore,
      deliveryId: input.deliveryId,
      client: await input.createClient(input.installationId)
    });
  } catch {
    // The reply remains durable and can be replayed; never claim it posted.
    return "pending" as const;
  }
}

async function processIssueCommentWebhook({
  deliveryId,
  eventName,
  payload,
  db = prisma as unknown as GitHubWebhookPersistence,
  queue,
  verifyCommentPermission = verifyGitHubCommentWritePermission,
  createFeedbackCommentClient = defaultFeedbackCommentClient
}: {
  deliveryId: string;
  eventName: string;
  payload: unknown;
} & GitHubWebhookServiceDependencies): Promise<WebhookProcessingResult> {
  const parsedPayload = githubIssueCommentWebhookPayloadSchema.safeParse(payload);

  if (!parsedPayload.success) {
    return {
      status: "ignored",
      reason: "invalid_payload"
    };
  }

  const githubPayload = parsedPayload.data;

  if (githubPayload.action !== "created") {
    return {
      status: "ignored",
      reason: "unsupported_action"
    };
  }

  if (!githubPayload.issue.pull_request) {
    return {
      status: "ignored",
      reason: "not_pull_request_comment"
    };
  }

  const feedbackIntent = isReviewFeedbackCommandIntent(githubPayload.comment.body);
  const feedbackCommand = feedbackIntent
    ? parseReviewFeedbackCommand(githubPayload.comment.body) : null;
  if (feedbackIntent && !feedbackCommand) {
    return { status: "ignored", reason: "invalid_feedback_command" };
  }
  const requestedAction = feedbackIntent ? undefined : parseMergeLensCommand(githubPayload.comment.body);

  if (!requestedAction && !feedbackCommand) {
    return {
      status: "ignored",
      reason: "not_mergelens_command"
    };
  }

  const commenter = githubPayload.comment.user;
  // GitHub App comments must never trigger a second review or an autofix.
  if (
    commenter?.type !== "User" ||
    !commenter.login ||
    /\[bot\]$/i.test(commenter.login)
  ) {
    return {
      status: "ignored",
      reason: "unsupported_command_author"
    };
  }

  const existingDelivery = await findDuplicateDelivery(db, deliveryId);

  if (existingDelivery) {
    if (feedbackCommand) {
      await tryDispatchFeedback({
        db, deliveryId, installationId: githubPayload.installation.id,
        createClient: createFeedbackCommentClient
      });
    } else {
      await dispatchAnalysisOutboxIntent({ deliveryId, db, queue });
    }
    return {
      status: "duplicate",
      deliveryId
    };
  }

  // The webhook HMAC authenticates GitHub, not the permissions of the commenter.
  // Verify authority with GitHub before writing any event, job or repository data.
  let isAuthorized = false;
  try {
    isAuthorized = await verifyCommentPermission({
      installationId: githubPayload.installation.id,
      owner: githubPayload.repository.owner.login,
      repo: githubPayload.repository.name,
      username: commenter.login
    });
  } catch {
    return {
      status: "ignored",
      reason: "command_permission_unavailable"
    };
  }

  if (!isAuthorized) {
    return {
      status: "ignored",
      reason: "insufficient_command_permission"
    };
  }

  if (feedbackCommand) {
    const registered = await commitWebhookDelivery({
      db, queue, deliveryId,
      transaction: () => db.$transaction(async (tx) => {
        const { repository } = await upsertInstallationAndRepository(tx, githubPayload);
        const storedPullRequest = await tx.pullRequest.findUnique({
          where: { repositoryId_number: {
            repositoryId: repository.id, number: githubPayload.issue.number
          } }
        });
        await tx.webhookEvent.create({ data: {
          githubDeliveryId: deliveryId,
          githubEvent: eventName,
          action: githubPayload.action,
          repositoryId: repository.id,
          pullRequestId: storedPullRequest?.id,
          payload: payloadForJsonColumn(githubPayload),
          processedAt: new Date()
        } });
        const active = repository.isActive !== false && !!storedPullRequest;
        if (active) {
          await registerReviewFeedbackCommand(tx as unknown as ReviewFeedbackStore, {
            deliveryId, repositoryId: repository.id,
            githubInstallationId: githubPayload.installation.id,
            owner: repository.owner, repo: repository.name,
            pullRequestNumber: githubPayload.issue.number,
            sourceCommentId: String(githubPayload.comment.id),
            requestedBy: commenter.login!,
            command: feedbackCommand
          });
        }
        return { active, inactive: repository.isActive === false };
      })
    });
    if (registered.duplicate) {
      await tryDispatchFeedback({
        db, deliveryId, installationId: githubPayload.installation.id,
        createClient: createFeedbackCommentClient
      });
      return { status: "duplicate", deliveryId };
    }
    if (!registered.value.active) {
      return { status: "ignored", reason: registered.value.inactive
        ? "repository_inactive" : "pull_request_not_tracked" };
    }
    const feedbackStatus = await tryDispatchFeedback({
      db, deliveryId, installationId: githubPayload.installation.id,
      createClient: createFeedbackCommentClient
    });
    return feedbackStatus === "replied"
      ? { status: "processed", deliveryId, action: feedbackCommand.action }
      : { status: "feedback_pending", deliveryId, action: feedbackCommand.action };
  }

  const committed = await commitWebhookDelivery({ db, queue, deliveryId, transaction: () => db.$transaction(async (tx) => {
    const { repository } = await upsertInstallationAndRepository(
      tx,
      githubPayload
    );
    const storedPullRequest = await tx.pullRequest.findUnique({
      where: {
        repositoryId_number: {
          repositoryId: repository.id,
          number: githubPayload.issue.number
        }
      }
    });

    await tx.webhookEvent.create({
      data: {
        githubDeliveryId: deliveryId,
        githubEvent: eventName,
        action: githubPayload.action,
        repositoryId: repository.id,
        pullRequestId: storedPullRequest?.id,
        payload: payloadForJsonColumn(githubPayload),
        processedAt: new Date()
      }
    });

    if (storedPullRequest && repository.isActive !== false) {
      await persistAnalysisOutboxIntent(tx as unknown as AnalysisOutboxStore, {
        installationId: githubPayload.installation.id,
        repositoryId: repository.id,
        owner: repository.owner,
        repo: repository.name,
        pullRequestNumber: storedPullRequest.number,
        headSha: storedPullRequest.headSha,
        baseSha: storedPullRequest.baseSha ?? undefined,
        deliveryId,
        force: true,
        requestedAction,
        requestedBy: commenter.login,
        requestedByCommentId: String(githubPayload.comment.id)
      });
    }

    return {
      repository,
      pullRequest: storedPullRequest
    };
  }) });

  if (committed.duplicate) return { status: "duplicate", deliveryId };
  const result = committed.value;

  if (result.repository.isActive === false) {
    return { status: "ignored", reason: "repository_inactive" };
  }

  if (!result.pullRequest) {
    return {
      status: "ignored",
      reason: "pull_request_not_tracked"
    };
  }

  const dispatchStatus = await dispatchAnalysisOutboxIntent({ deliveryId, db, queue });

  return {
    status: dispatchStatus === "enqueued" ? "enqueued" : "pending",
    deliveryId,
    repositoryId: result.repository.id,
    pullRequestId: result.pullRequest.id
  };
}

export async function processGitHubWebhook({
  eventName,
  ...input
}: {
  deliveryId: string;
  eventName: string;
  payload: unknown;
} & GitHubWebhookServiceDependencies): Promise<WebhookProcessingResult> {
  if (eventName === "pull_request") {
    return processPullRequestWebhook({
      ...input,
      eventName
    });
  }

  if (eventName === "issue_comment") {
    return processIssueCommentWebhook({
      ...input,
      eventName
    });
  }

  if (eventName === "installation" || eventName === "installation_repositories") {
    return processInstallationLifecycleWebhook({ ...input, eventName });
  }

  return {
    status: "ignored",
    reason: "unsupported_event"
  };
}

export async function processGitHubPullRequestWebhook(
  input: {
    deliveryId: string;
    eventName: string;
    payload: unknown;
  } & GitHubWebhookServiceDependencies
): Promise<WebhookProcessingResult> {
  return processGitHubWebhook(input);
}
