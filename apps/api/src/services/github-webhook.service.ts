import type { Prisma } from "../generated/prisma/client.js";

import { prisma } from "../db/prisma.js";
import {
  githubIssueCommentWebhookPayloadSchema,
  githubPullRequestWebhookPayloadSchema,
  isSupportedPullRequestAction,
  type GitHubIssueCommentWebhookPayload,
  type GitHubPullRequestWebhookPayload
} from "../github/webhook.types.js";
import {
  enqueuePrAnalysisJob,
  type PrAnalysisQueueWriter
} from "../queues/analysis.queue.js";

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
    };

export type GitHubWebhookPersistence = Pick<
  typeof prisma,
  "webhookEvent" | "installation" | "repository" | "pullRequest" | "$transaction"
>;

export type GitHubWebhookServiceDependencies = {
  db?: GitHubWebhookPersistence;
  queue?: PrAnalysisQueueWriter;
};

function parseGitHubDate(value: string | null | undefined) {
  return value ? new Date(value) : null;
}

function payloadForJsonColumn(payload: unknown) {
  return payload as unknown as Prisma.InputJsonValue;
}

export function isReviewForgeReviewCommand(body: string | null | undefined) {
  const normalizedBody = body?.trim().toLowerCase();

  if (!normalizedBody) {
    return false;
  }

  const hasReviewIntent =
    /\b(review|recheck|rerun|retry|analy[sz]e|again)\b/.test(normalizedBody);
  const slashCommandMatch = normalizedBody.match(
    /(?:^|\s)\/reviewforge(?:\s+([^\r\n]+))?/
  );

  if (slashCommandMatch) {
    return slashCommandMatch[1] === undefined || hasReviewIntent;
  }

  const mentionsReviewForgeBot =
    /(?:^|\s)@[\w-]*reviewforge[\w-]*(?:\[bot\])?/.test(normalizedBody);

  return mentionsReviewForgeBot && hasReviewIntent;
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

async function upsertInstallationAndRepository(
  tx: Prisma.TransactionClient,
  payload: Pick<
    GitHubPullRequestWebhookPayload | GitHubIssueCommentWebhookPayload,
    "installation" | "repository"
  >
) {
  const repositoryOwner = payload.repository.owner.login;

  const installation = await tx.installation.upsert({
    where: {
      githubInstallationId: BigInt(payload.installation.id)
    },
    update: {
      accountLogin: payload.installation.account?.login,
      accountType: payload.installation.account?.type
    },
    create: {
      githubInstallationId: BigInt(payload.installation.id),
      accountLogin: payload.installation.account?.login,
      accountType: payload.installation.account?.type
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
      defaultBranch: payload.repository.default_branch,
      isActive: true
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

async function processPullRequestWebhook({
  deliveryId,
  eventName,
  payload,
  db = prisma,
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
    return {
      status: "duplicate",
      deliveryId
    };
  }

  const pullRequest = githubPayload.pull_request;

  const result = await db.$transaction(async (tx) => {
    const { repository } = await upsertInstallationAndRepository(
      tx,
      githubPayload
    );

    const storedPullRequest = await tx.pullRequest.upsert({
      where: {
        repositoryId_number: {
          repositoryId: repository.id,
          number: pullRequest.number
        }
      },
      update: {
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
        githubUpdatedAt: parseGitHubDate(pullRequest.updated_at)
      },
      create: {
        repositoryId: repository.id,
        number: pullRequest.number,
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
        githubUpdatedAt: parseGitHubDate(pullRequest.updated_at)
      }
    });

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

    return {
      repository,
      pullRequest: storedPullRequest
    };
  });

  await enqueuePrAnalysisJob(
    {
      installationId: githubPayload.installation.id,
      repositoryId: result.repository.id,
      owner: result.repository.owner,
      repo: result.repository.name,
      pullRequestNumber: result.pullRequest.number,
      headSha: result.pullRequest.headSha,
      baseSha: result.pullRequest.baseSha ?? undefined,
      deliveryId
    },
    queue
  );

  return {
    status: "enqueued",
    deliveryId,
    repositoryId: result.repository.id,
    pullRequestId: result.pullRequest.id
  };
}

async function processIssueCommentWebhook({
  deliveryId,
  eventName,
  payload,
  db = prisma,
  queue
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

  if (!isReviewForgeReviewCommand(githubPayload.comment.body)) {
    return {
      status: "ignored",
      reason: "not_reviewforge_command"
    };
  }

  const existingDelivery = await findDuplicateDelivery(db, deliveryId);

  if (existingDelivery) {
    return {
      status: "duplicate",
      deliveryId
    };
  }

  const result = await db.$transaction(async (tx) => {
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

    return {
      repository,
      pullRequest: storedPullRequest
    };
  });

  if (!result.pullRequest) {
    return {
      status: "ignored",
      reason: "pull_request_not_tracked"
    };
  }

  await enqueuePrAnalysisJob(
    {
      installationId: githubPayload.installation.id,
      repositoryId: result.repository.id,
      owner: result.repository.owner,
      repo: result.repository.name,
      pullRequestNumber: result.pullRequest.number,
      headSha: result.pullRequest.headSha,
      baseSha: result.pullRequest.baseSha ?? undefined,
      deliveryId,
      force: true,
      requestedBy: githubPayload.comment.user?.login,
      requestedByCommentId: String(githubPayload.comment.id)
    },
    queue
  );

  return {
    status: "enqueued",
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
