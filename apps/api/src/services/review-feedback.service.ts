import { createHash, randomUUID } from "node:crypto";

import { prisma } from "../db/prisma.js";
import type { GitHubIssueCommentClient } from "../github/pr-comment.service.js";

export type ReviewFeedbackAction = "explain" | "ignore";
export type ReviewFeedbackCommand = { action: ReviewFeedbackAction; fingerprint: string };

const fingerprintPattern = /^[A-Za-z0-9_./:@-]{1,200}$/;
const feedbackIntentPattern = /^\s*\/mergelens\s+(?:explain|ignore)\b/i;

export function isReviewFeedbackCommandIntent(body: string | null | undefined) {
  return !!body && feedbackIntentPattern.test(body);
}

/** Exact command grammar. Ignore extra lines, modifiers, or prompt-like text. */
export function parseReviewFeedbackCommand(body: string | null | undefined): ReviewFeedbackCommand | null {
  const match = body?.match(/^\s*\/mergelens\s+(explain|ignore)\s+([^\s]+)\s*$/i);
  if (!match || !fingerprintPattern.test(match[2] ?? "")) return null;
  return { action: match[1]!.toLowerCase() as ReviewFeedbackAction, fingerprint: match[2]! };
}

export type PersistedReviewFinding = {
  title: string;
  description: string;
  impact: string;
  path: string;
  line: number;
  recommendation: string;
};

type StoredReply = {
  id: string;
  deliveryId: string;
  githubInstallationId: bigint;
  owner: string;
  repo: string;
  pullRequestNumber: number;
  replyBody: string;
  status: string;
  attempts: number;
  retryAfter: Date;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  githubReplyId: string | null;
};

/** Minimal DB interface supports tests without regenerating Prisma or touching live DB. */
export type ReviewFeedbackStore = {
  reviewFinding: {
    findFirst(args: { where: Record<string, unknown>; orderBy: { createdAt: "desc" }; select: Record<string, boolean> }): Promise<PersistedReviewFinding | null>;
  };
  reviewFindingDismissal: {
    upsert(args: {
      where: { repositoryId_pullRequestNumber_fingerprint: {
        repositoryId: string; pullRequestNumber: number; fingerprint: string
      } };
      create: { repositoryId: string; pullRequestNumber: number; fingerprint: string; dismissedBy: string; sourceCommentId: string };
      update: Record<string, never>;
    }): Promise<unknown>;
  };
  reviewFeedbackReply: {
    create(args: { data: {
      deliveryId: string; repositoryId: string; githubInstallationId: bigint;
      owner: string; repo: string; pullRequestNumber: number;
      kind: ReviewFeedbackAction; fingerprint: string; replyBody: string;
    } }): Promise<unknown>;
    findUnique(args: { where: { deliveryId: string } }): Promise<StoredReply | null>;
    findMany(args: {
      where: Record<string, unknown>;
      orderBy: { createdAt: "asc" };
      take: number;
    }): Promise<StoredReply[]>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
};

const defaultDb = prisma as unknown as ReviewFeedbackStore;

export type RegisterReviewFeedbackInput = {
  deliveryId: string;
  repositoryId: string;
  githubInstallationId: number;
  owner: string;
  repo: string;
  pullRequestNumber: number;
  sourceCommentId: string;
  requestedBy: string;
  command: ReviewFeedbackCommand;
};

function validateRegistration(input: RegisterReviewFeedbackInput) {
  if (!/^[0-9a-f-]{36}$/i.test(input.repositoryId) ||
    !Number.isSafeInteger(input.githubInstallationId) || input.githubInstallationId < 1 ||
    !Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1 ||
    !/^[0-9]+$/.test(input.sourceCommentId) ||
    !/^[A-Za-z0-9-]{1,100}$/.test(input.requestedBy) ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(input.owner) ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(input.repo) ||
    !fingerprintPattern.test(input.command.fingerprint) ||
    !["explain", "ignore"].includes(input.command.action) ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(input.deliveryId)) {
    throw new Error("Invalid MergeLens feedback command identity");
  }
}

export function createReviewFeedbackMarker(deliveryId: string) {
  return `<!-- mergelens:feedback:${createHash("sha256").update(deliveryId).digest("hex")} -->`;
}

function scrubText(value: string, maxLength: number) {
  // Explanations must NEVER echo the raw source evidence or agentPrompt:
  // those fields can contain credentials from scanned code. These additional
  // redactions guard descriptive strings that accidentally contain secrets.
  return (value ?? "")
    .replace(/(?:github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16})/gi, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{36,}\b/g, "[redacted]")
    .replace(/\b(?:token|secret|password|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+/gi, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>`]/g, "")
    .replace(/@/g, "(at)")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength) || "Not available";
}

export function renderReviewFeedbackReply(input: {
  deliveryId: string;
  action: ReviewFeedbackAction;
  finding: PersistedReviewFinding | null;
}): string {
  const marker = createReviewFeedbackMarker(input.deliveryId);
  if (!input.finding) {
    return `${marker}\n**MergeLens:** I couldn't find that finding in the recorded review history of this pull request. No dismissal was applied.`;
  }

  const finding = input.finding;
  const title = scrubText(finding.title, 100);
  const position = /^[A-Za-z0-9_./-]{1,160}$/.test(finding.path) &&
    Number.isInteger(finding.line) && finding.line > 0
    ? `${finding.path}:${finding.line}` : "PR review diff (file path withheld)";

  if (input.action === "ignore") {
    return `${marker}\n**MergeLens finding dismissed:** ${title}\n\nThis finding will be ignored for this repository and pull request on future analyses. Location: ${position}.`;
  }

  return `${marker}\n**MergeLens explanation: ${title}**\n\n` +
    `**Evidence location:** ${position} (raw source omitted to avoid exposing secrets)\n\n` +
    `**Why flagged:** ${scrubText(finding.description, 350)}\n\n` +
    `**Potential impact:** ${scrubText(finding.impact, 300)}\n\n` +
    `**Suggested fix:** ${scrubText(finding.recommendation, 350)}\n\n` +
    `_This explanation uses stored review findings only; no code was executed or sent to an AI model._`;
}

/** Call inside the same webhook event DB transaction, after permissions checked. */
export async function registerReviewFeedbackCommand(
  tx: ReviewFeedbackStore,
  input: RegisterReviewFeedbackInput
) {
  validateRegistration(input);
  const { repositoryId, pullRequestNumber, command } = input;
  const finding = await tx.reviewFinding.findFirst({
    where: {
      fingerprint: command.fingerprint,
      analysisRun: {
        pullRequest: { repositoryId, number: pullRequestNumber },
        status: "COMPLETED"
      }
    },
    orderBy: { createdAt: "desc" },
    select: {
      title: true, description: true, impact: true, path: true,
      line: true, recommendation: true
    }
  });
  if (command.action === "ignore" && finding) {
    await tx.reviewFindingDismissal.upsert({
      where: { repositoryId_pullRequestNumber_fingerprint: {
        repositoryId, pullRequestNumber, fingerprint: command.fingerprint
      } },
      create: {
        repositoryId, pullRequestNumber, fingerprint: command.fingerprint,
        dismissedBy: input.requestedBy,
        sourceCommentId: input.sourceCommentId
      },
      // First dismissal wins; retries do not alter the attribution.
      update: {}
    });
  }
  await tx.reviewFeedbackReply.create({ data: {
    deliveryId: input.deliveryId, repositoryId,
    githubInstallationId: BigInt(input.githubInstallationId),
    owner: input.owner, repo: input.repo,
    pullRequestNumber, kind: command.action,
    fingerprint: command.fingerprint,
    replyBody: renderReviewFeedbackReply({
      deliveryId: input.deliveryId, action: command.action, finding
    })
  } });
  return { findingFound: finding !== null, dismissed: command.action === "ignore" && !!finding };
}

export type FeedbackReplyClient = Pick<GitHubIssueCommentClient, "listIssueComments" | "createIssueComment">;

export type FeedbackReplyResult = "replied" | "pending" | "missing";

function due(now: Date) {
  return {
    status: "pending",
    retryAfter: { lte: now },
    OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }]
  };
}

/**
 * CAS-fenced delivery of a registered response; always list bot-authored
 * comments for the exact PR before POST. No network inside transactions.
 */
export async function dispatchReviewFeedbackReply(input: {
  deliveryId: string;
  client: FeedbackReplyClient;
  db?: ReviewFeedbackStore;
  now?: Date;
}): Promise<FeedbackReplyResult> {
  const db = input.db ?? defaultDb;
  const record = await db.reviewFeedbackReply.findUnique({ where: { deliveryId: input.deliveryId } });
  if (!record) return "missing";
  if (record.status === "replied") return "replied";
  const now = input.now ?? new Date();
  const leaseToken = randomUUID();
  const claimed = await db.reviewFeedbackReply.updateMany({
    where: { id: record.id, ...due(now) },
    data: { leaseToken, leaseExpiresAt: new Date(now.getTime() + 60_000) }
  });
  if (claimed.count !== 1) return "pending";

  try {
    const comments = await input.client.listIssueComments({
      owner: record.owner, repo: record.repo,
      issueNumber: record.pullRequestNumber
    });
    const marker = createReviewFeedbackMarker(record.deliveryId);
    const existing = comments.find((comment) =>
      comment.user?.type === "Bot" &&
      /^mergelens(?:[-_][a-z0-9]+)*\[bot\]$/i.test(comment.user.login ?? "") &&
      comment.body?.startsWith(marker)
    );
    const posted = existing ?? await input.client.createIssueComment({
      owner: record.owner, repo: record.repo,
      issueNumber: record.pullRequestNumber,
      body: record.replyBody
    });
    if (!Number.isSafeInteger(posted.id) || posted.id < 1) {
      throw new Error("Invalid GitHub feedback reply identifier");
    }
    const committed = await db.reviewFeedbackReply.updateMany({
      where: { id: record.id, status: "pending", leaseToken,
        leaseExpiresAt: { gt: input.now ?? new Date() } },
      data: { status: "replied", githubReplyId: String(posted.id),
        leaseToken: null, leaseExpiresAt: null }
    });
    return committed.count === 1 ? "replied" : "pending";
  } catch {
    const attempts = record.attempts + 1;
    const failedAt = input.now ?? new Date();
    const delay = Math.min(300_000, 5_000 * 2 ** Math.min(attempts - 1, 6));
    await db.reviewFeedbackReply.updateMany({
      where: { id: record.id, status: "pending", leaseToken },
      data: { attempts: { increment: 1 }, retryAfter: new Date(failedAt.getTime() + delay),
        leaseToken: null, leaseExpiresAt: null }
    });
    return "pending";
  }
}

/** Recovery hook for prime to schedule; no worker/server started by this module. */
export async function recoverReviewFeedbackReplies(input: {
  createClient: (githubInstallationId: number) => Promise<FeedbackReplyClient>;
  db?: ReviewFeedbackStore;
  now?: Date;
  batchSize?: number;
}) {
  const db = input.db ?? defaultDb;
  const now = input.now ?? new Date();
  const take = Math.min(100, Math.max(1, input.batchSize ?? 25));
  const rows = await db.reviewFeedbackReply.findMany({
    where: due(now), orderBy: { createdAt: "asc" }, take
  });
  let replied = 0;
  let pending = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const client = await input.createClient(Number(row.githubInstallationId));
      const result = await dispatchReviewFeedbackReply({
        db, client, deliveryId: row.deliveryId, now: input.now
      });
      if (result === "replied") replied++;
      if (result === "pending") pending++;
    } catch {
      failed++;
    }
  }
  return { inspected: rows.length, replied, pending, failed };
}
