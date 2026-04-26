import type { Prisma } from "../generated/prisma/client.js";

import { prisma } from "../db/prisma.js";
import {
  githubPullRequestWebhookPayloadSchema,
  isSupportedPullRequestAction,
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

function payloadForJsonColumn(payload: GitHubPullRequestWebhookPayload) {
  return payload as unknown as Prisma.InputJsonValue;
}

export async function processGitHubPullRequestWebhook({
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

  const existingDelivery = await db.webhookEvent.findUnique({
    where: {
      githubDeliveryId: deliveryId
    },
    select: {
      id: true
    }
  });

  if (existingDelivery) {
    return {
      status: "duplicate",
      deliveryId
    };
  }

  const repositoryOwner = githubPayload.repository.owner.login;
  const pullRequest = githubPayload.pull_request;

  const result = await db.$transaction(async (tx) => {
    const installation = await tx.installation.upsert({
      where: {
        githubInstallationId: BigInt(githubPayload.installation.id)
      },
      update: {
        accountLogin: githubPayload.installation.account?.login,
        accountType: githubPayload.installation.account?.type
      },
      create: {
        githubInstallationId: BigInt(githubPayload.installation.id),
        accountLogin: githubPayload.installation.account?.login,
        accountType: githubPayload.installation.account?.type
      }
    });

    const repository = await tx.repository.upsert({
      where: {
        githubRepositoryId: BigInt(githubPayload.repository.id)
      },
      update: {
        installationId: installation.id,
        owner: repositoryOwner,
        name: githubPayload.repository.name,
        fullName: githubPayload.repository.full_name,
        defaultBranch: githubPayload.repository.default_branch,
        isActive: true
      },
      create: {
        githubRepositoryId: BigInt(githubPayload.repository.id),
        installationId: installation.id,
        owner: repositoryOwner,
        name: githubPayload.repository.name,
        fullName: githubPayload.repository.full_name,
        defaultBranch: githubPayload.repository.default_branch,
        isActive: true
      }
    });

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
