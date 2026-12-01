import { Prisma } from "../generated/prisma/client.js";
import { AnalysisStatus, type RiskLevel } from "../generated/prisma/enums.js";
import { validateMergeLensReport } from "../ai/report-schema.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
import { prisma } from "../db/prisma.js";
import { createInstallationAccessToken } from "../github/github-app-auth.js";
import {
  createGitHubPrCommentPoster
} from "./pr-analysis.executor.js";
import type { GitHubPrCommentPoster } from "./analysis.service.js";
import { withPrAnalysisAdvisoryLock } from "./pr-analysis-lock.service.js";

const minimumRetryAgeMs = 5 * 60_000;
const staleRunningAgeMs = 15 * 60_000;
const maximumRecoveryAttempts = 5;
const maximumBackoffMs = 6 * 60 * 60_000;

type StoredReviewFinding = Pick<EvidenceFinding,
  "code" | "severity" | "category" | "title" | "description" | "impact" |
  "path" | "line" | "evidence" | "recommendation" | "suggestedPatch" |
  "agentPrompt" | "fingerprint" | "confidence" | "source">;

export type RecoverableAnalysis = {
  id: string;
  status: AnalysisStatus;
  headSha: string;
  riskScore: number | null;
  riskLevel: RiskLevel | null;
  reportJson: unknown;
  updatedAt: Date;
  reviewFindings: StoredReviewFinding[];
  pullRequest: {
    number: number;
    headSha: string;
    state: string;
    repository: {
      id: string;
      owner: string;
      name: string;
      isActive: boolean;
      installation: { githubInstallationId: bigint };
    };
  };
};

const recoveryRelations = {
  reviewFindings: true,
  pullRequest: {
    include: { repository: { include: { installation: true } } }
  }
} as const;

export type PublicationRecoveryPersistence = {
  analysisRun: {
    findMany(args: {
      where: Record<string, unknown>;
      orderBy: { updatedAt: "asc" };
      take: number;
      include: typeof recoveryRelations;
    }): Promise<RecoverableAnalysis[]>;
    findUnique(args: {
      where: { id: string };
      include: typeof recoveryRelations;
    }): Promise<RecoverableAnalysis | null>;
    updateMany(args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }): Promise<{ count: number }>;
  };
  reviewFindingDismissal: {
    findMany(args: {
      where: { repositoryId: string; pullRequestNumber: number };
      select: { fingerprint: true };
    }): Promise<Array<{ fingerprint: string }>>;
  };
};

type PublicationPosterFactory =
  (installationId: number, token: string) => Promise<GitHubPrCommentPoster>;
type PublicationLock = <T>(args: {
  repositoryId: string;
  pullRequestNumber: number;
  run: () => Promise<T>;
}) => Promise<T>;

export type PublicationRecoveryDependencies = {
  db?: PublicationRecoveryPersistence;
  now?: () => Date;
  getInstallationToken?: (installationId: number) => Promise<string>;
  createPoster?: PublicationPosterFactory;
  withLock?: PublicationLock;
};

const defaultDb = prisma as unknown as PublicationRecoveryPersistence;

function metadata(reportJson: unknown): {
  record: Record<string, unknown> | null;
  attempts: number;
  nextAttemptAt: number;
} {
  if (!reportJson || typeof reportJson !== "object" ||
      Array.isArray(reportJson)) {
    return { record: null, attempts: 0, nextAttemptAt: 0 };
  }
  const record = reportJson as Record<string, unknown>;
  const recovery = record.publicationRecovery;
  if (!recovery || typeof recovery !== "object" || Array.isArray(recovery)) {
    return { record, attempts: 0, nextAttemptAt: 0 };
  }
  const value = recovery as Record<string, unknown>;
  return {
    record,
    attempts: Number.isSafeInteger(value.attempts) && Number(value.attempts) >= 0
      ? Number(value.attempts) : 0,
    nextAttemptAt: typeof value.nextAttemptAt === "string"
      ? Date.parse(value.nextAttemptAt) || 0 : 0
  };
}

function canAttempt(row: RecoverableAnalysis, now: Date) {
  if (row.status !== AnalysisStatus.COMMENT_FAILED &&
      row.status !== AnalysisStatus.RUNNING) return false;
  const { attempts, nextAttemptAt, record } = metadata(row.reportJson);
  if (!record || !record.report || attempts >= maximumRecoveryAttempts ||
      (nextAttemptAt > now.getTime())) return false;
  const age = row.status === AnalysisStatus.RUNNING
    ? staleRunningAgeMs : minimumRetryAgeMs;
  return row.updatedAt.getTime() <= now.getTime() - age;
}

function reviewEvidence(row: RecoverableAnalysis, dismissed: Set<string>):
  EvidenceFinding[] {
  return row.reviewFindings
    .filter((finding) => !dismissed.has(finding.fingerprint))
    .map((finding) => ({
      ...finding,
      suggestedPatch: finding.suggestedPatch ?? undefined,
      source: finding.source ?? "deterministic"
    }));
}

/**
 * Publication-only recovery. Never calls an AI provider or modifies source.
 * The existing PR-level PostgreSQL lock serializes this with normal reviews.
 * An already-published remote marker is reconciled by the normal poster.
 */
export async function recoverOneFailedPublication(
  analysisRunId: string,
  dependencies: PublicationRecoveryDependencies = {}
): Promise<"recovered" | "deferred" | "skipped" | "failed"> {
  const db = dependencies.db ?? defaultDb;
  const now = dependencies.now ?? (() => new Date());
  const row = await db.analysisRun.findUnique({
    where: { id: analysisRunId },
    include: recoveryRelations
  });
  if (!row || !canAttempt(row, now())) return "deferred";

  const withLock = dependencies.withLock ?? withPrAnalysisAdvisoryLock;
  const repo = row.pullRequest.repository;
  return withLock({
    repositoryId: repo.id,
    pullRequestNumber: row.pullRequest.number,
    run: async () => {
      // An ordinary queue delivery could have completed while we waited.
      const current = await db.analysisRun.findUnique({
        where: { id: analysisRunId },
        include: recoveryRelations
      });
      if (!current || !canAttempt(current, now())) return "deferred";
      const currentRepo = current.pullRequest.repository;
      if (!currentRepo.isActive || current.pullRequest.state !== "open" ||
          current.pullRequest.headSha !== current.headSha) {
        await db.analysisRun.updateMany({
          where: { id: current.id, status: current.status, updatedAt: current.updatedAt },
          data: {
            status: AnalysisStatus.SKIPPED,
            errorMessage: "publication_recovery_pr_inactive_or_superseded"
          }
        });
        return "skipped";
      }

      const previous = metadata(current.reportJson);
      if (!previous.record || !current.riskLevel ||
          !Number.isFinite(current.riskScore) ||
          current.riskScore === null) return "deferred";
      // Schema validation is necessary because old reports can predate the
      // current version; do not publish malformed persisted AI text.
      let report;
      try {
        report = validateMergeLensReport(previous.record.report);
      } catch {
        return "deferred";
      }

      const attempts = previous.attempts + 1;
      const delay = Math.min(maximumBackoffMs,
        minimumRetryAgeMs * (2 ** Math.min(attempts, 6)));
      const claimedAt = now();
      const updated = await db.analysisRun.updateMany({
        where: { id: current.id, status: current.status, updatedAt: current.updatedAt },
        data: {
          reportJson: {
            ...previous.record,
            publicationRecovery: {
              attempts,
              nextAttemptAt: new Date(claimedAt.getTime() + delay).toISOString()
            }
          } satisfies Prisma.InputJsonObject
        }
      });
      if (updated.count !== 1) return "deferred";

      const installationId = Number(currentRepo.installation.githubInstallationId);
      if (!Number.isSafeInteger(installationId) || installationId <= 0) {
        return "failed";
      }
      try {
        const getToken = dependencies.getInstallationToken ??
          (async (id: number) =>
            (await createInstallationAccessToken({ installationId: id })).token);
        const token = await getToken(installationId);
        const poster = await (dependencies.createPoster ??
          ((id, key) => createGitHubPrCommentPoster(id, key)))(installationId, token);
        const dismissals = await db.reviewFindingDismissal.findMany({
          where: {
            repositoryId: currentRepo.id,
            pullRequestNumber: current.pullRequest.number
          },
          select: { fingerprint: true }
        });
        const findings = reviewEvidence(
          current, new Set(dismissals.map((entry) => entry.fingerprint))
        );
        const result = await poster({
          owner: currentRepo.owner,
          repo: currentRepo.name,
          repositoryId: currentRepo.id,
          pullRequestNumber: current.pullRequest.number,
          headSha: current.headSha,
          riskScore: current.riskScore,
          riskLevel: current.riskLevel,
          report,
          evidenceFindings: findings,
          inlineEvidenceFindings: findings,
          // A distinct identity permits a recovery after BullMQ has exhausted
          // its original delivery's finite retry budget.
          deliveryId: "publication-recovery:" + current.id + ":" + attempts
        });
        const completed = await db.analysisRun.updateMany({
          where: { id: current.id, status: current.status },
          data: {
            status: AnalysisStatus.COMPLETED,
            githubCommentId: result.commentId,
            errorMessage: null,
            failedAt: null
          }
        });
        return completed.count === 1 ? "recovered" : "deferred";
      } catch {
        await db.analysisRun.updateMany({
          where: { id: current.id, status: current.status },
          data: {
            status: AnalysisStatus.COMMENT_FAILED,
            errorMessage: "publication_recovery_failed",
            failedAt: now()
          }
        });
        return "failed";
      }
    }
  });
}

export async function recoverFailedGitHubPublications(
  dependencies: PublicationRecoveryDependencies & { batchSize?: number } = {}
) {
  const db = dependencies.db ?? defaultDb;
  const now = dependencies.now ?? (() => new Date());
  const candidates = await db.analysisRun.findMany({
    where: {
      status: { in: [AnalysisStatus.COMMENT_FAILED, AnalysisStatus.RUNNING] },
      reportJson: { not: Prisma.DbNull },
      updatedAt: { lte: new Date(now().getTime() - minimumRetryAgeMs) }
    },
    orderBy: { updatedAt: "asc" },
    take: Math.max(1, Math.min(dependencies.batchSize ?? 10, 50)),
    include: recoveryRelations
  });
  let recovered = 0;
  let deferred = 0;
  let failed = 0;
  let skipped = 0;
  for (const candidate of candidates) {
    if (!canAttempt(candidate, now())) {
      deferred++;
      continue;
    }
    try {
      const result = await recoverOneFailedPublication(candidate.id, dependencies);
      if (result === "recovered") recovered++;
      if (result === "deferred") deferred++;
      if (result === "failed") failed++;
      if (result === "skipped") skipped++;
    } catch {
      // No raw DB/GitHub/model error or source code can enter the logs.
      failed++;
    }
  }
  return { inspected: candidates.length, recovered, deferred, failed, skipped };
}

/**
 * Starts only when the worker explicitly calls it. A failed sweep is retried
 * on the next interval; overlapping sweeps are coalesced in this process and
 * the PostgreSQL advisory lock protects other processes.
 */
export function startGitHubPublicationRecovery(input: {
  recover?: () => Promise<unknown>;
  intervalMs?: number;
  onError?: () => void;
} = {}) {
  const recover = input.recover ?? (() => recoverFailedGitHubPublications());
  const intervalMs = Math.max(30_000, Math.min(input.intervalMs ?? 120_000, 600_000));
  let running: Promise<void> | undefined;
  let stopped = false;

  const runNow = () => {
    if (stopped) return Promise.resolve();
    if (running) return running;
    running = Promise.resolve().then(async () => {
      await recover();
    }).finally(() => {
      running = undefined;
    });
    return running;
  };

  const timer = setInterval(() => {
    void runNow().catch(() => {
      input.onError?.();
      console.warn("MergeLens publication recovery will retry (details redacted).");
    });
  }, intervalMs);
  timer.unref?.();
  void runNow().catch(() => {
    input.onError?.();
    console.warn("Initial MergeLens publication recovery failed (details redacted).");
  });

  return {
    runNow,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running?.catch(() => undefined);
    }
  };
}
