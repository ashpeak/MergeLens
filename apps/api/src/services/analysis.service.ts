import {
  generateReviewForgeReport,
  type AiReportGenerationResult
} from "../ai/llm-client.js";
import {
  buildReportGenerationInput,
  type ReportGenerationInput
} from "../ai/prompt-builder.js";
import type { AstReviewContext } from "../analysis/ast-review-context.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
import {
  Prisma,
  type AnalysisRun,
  type PullRequest,
  type Repository
} from "../generated/prisma/client.js";
import {
  AnalysisStatus,
  FileChangeStatus,
  type RiskLevel
} from "../generated/prisma/enums.js";
import type {
  PostOrUpdateReviewForgeCommentResult,
  ReviewForgePrCommentInput
} from "../github/pr-comment.service.js";
import { prisma } from "../db/prisma.js";
import type {
  ParsedFileChange,
  ParsedFileChangeStatus
} from "../diff/diff-parser.js";
import type { PrAnalysisJobPayload } from "../queues/analysis.types.js";
import {
  scoreRisk,
  type RiskAssessment,
  type RiskFinding as ScoredRiskFinding
} from "../risk/risk-engine.js";

export type AnalysisPersistence = {
  repository: {
    findUnique(args: {
      where: { id: string };
    }): Promise<Repository | null>;
  };
  pullRequest: {
    findUnique(args: {
      where: { repositoryId_number: { repositoryId: string; number: number } };
    }): Promise<PullRequest | null>;
  };
  analysisRun: {
    findUnique(args: {
      where: { pullRequestId_headSha: { pullRequestId: string; headSha: string } };
    }): Promise<AnalysisRun | null>;
    upsert(args: {
      where: { pullRequestId_headSha: { pullRequestId: string; headSha: string } };
      create: Prisma.AnalysisRunCreateInput;
      update: Prisma.AnalysisRunUpdateInput;
    }): Promise<AnalysisRun>;
    update(args: {
      where: { id: string };
      data: Prisma.AnalysisRunUpdateInput;
    }): Promise<AnalysisRun>;
  };
  fileChange?: {
    deleteMany(args: {
      where: { analysisRunId: string };
    }): Promise<unknown>;
    createMany(args: {
      data: Prisma.FileChangeCreateManyInput[];
    }): Promise<unknown>;
  };
  riskFinding?: {
    deleteMany(args: {
      where: { analysisRunId: string };
    }): Promise<unknown>;
    createMany(args: {
      data: Prisma.RiskFindingCreateManyInput[];
    }): Promise<unknown>;
  };
};

export type AnalysisExecutionContext = {
  payload: PrAnalysisJobPayload;
  repository: Repository;
  pullRequest: PullRequest;
  analysisRun: AnalysisRun;
};

export type CompletedAnalysisResult = {
  status: "completed";
  fileChanges?: ParsedFileChange[];
  risk?: RiskAssessment;
  suggestedTests?: string[];
  riskScore?: number;
  riskLevel?: RiskLevel;
  reportJson?: Prisma.InputJsonValue;
  githubCommentId?: string;
  astReviewContext?: AstReviewContext;
  evidenceFindings?: EvidenceFinding[];
};

export type SkippedAnalysisResult = {
  status: "skipped";
  reason: string;
  fileChanges?: ParsedFileChange[];
  reportJson?: Prisma.InputJsonValue;
};

export type AnalysisExecutionResult =
  | CompletedAnalysisResult
  | SkippedAnalysisResult;

export type AnalysisExecutor = (
  context: AnalysisExecutionContext
) => Promise<AnalysisExecutionResult>;

export type AiReportGenerator = (
  input: ReportGenerationInput
) => Promise<AiReportGenerationResult>;

export type GitHubPrCommentPoster = (
  input: ReviewForgePrCommentInput & {
    owner: string;
    repo: string;
  }
) => Promise<PostOrUpdateReviewForgeCommentResult>;

export type ProcessPrAnalysisJobOptions = {
  payload: PrAnalysisJobPayload;
  db?: AnalysisPersistence;
  executor?: AnalysisExecutor;
  reportGenerator?: AiReportGenerator;
  commentPoster?: GitHubPrCommentPoster;
};

export type ProcessPrAnalysisJobResult =
  | {
      status: "already_completed";
      analysisRunId: string;
    }
  | {
      status: "completed";
      analysisRunId: string;
    }
  | {
      status: "comment_failed";
      analysisRunId: string;
      reason: string;
    }
  | {
      status: "skipped";
      analysisRunId: string;
      reason: string;
    };

const analysisPipelineNotImplementedReason =
  "PR analysis pipeline modules are not implemented yet.";

function toFileChangeStatus(status: ParsedFileChangeStatus) {
  switch (status) {
    case "added":
      return FileChangeStatus.ADDED;
    case "removed":
      return FileChangeStatus.REMOVED;
    case "renamed":
      return FileChangeStatus.RENAMED;
    case "modified":
      return FileChangeStatus.MODIFIED;
  }
}

function toFileChangeCreateManyInput(
  analysisRunId: string,
  change: ParsedFileChange
): Prisma.FileChangeCreateManyInput {
  return {
    analysisRunId,
    path: change.path,
    previousPath: change.previousPath,
    status: toFileChangeStatus(change.status),
    additions: change.additions,
    deletions: change.deletions,
    totalChanges: change.totalChanges,
    patch: change.patch,
    isTestFile: change.isTestFile,
    isConfigFile: change.isConfigFile,
    isMigrationFile: change.isMigrationFile,
    isDependencyFile: change.isDependencyFile,
    riskTags: change.riskTags
  };
}

async function replaceFileChanges(
  db: AnalysisPersistence,
  analysisRunId: string,
  fileChanges: ParsedFileChange[] | undefined
) {
  if (fileChanges === undefined) {
    return;
  }

  if (!db.fileChange) {
    throw new Error("File change persistence is not available.");
  }

  await db.fileChange.deleteMany({
    where: {
      analysisRunId
    }
  });

  if (fileChanges.length === 0) {
    return;
  }

  await db.fileChange.createMany({
    data: fileChanges.map((change) =>
      toFileChangeCreateManyInput(analysisRunId, change)
    )
  });
}

function toRiskFindingCreateManyInput(
  analysisRunId: string,
  finding: ScoredRiskFinding
): Prisma.RiskFindingCreateManyInput {
  return {
    analysisRunId,
    code: finding.code,
    severity: finding.severity,
    message: finding.message,
    metadata: {
      ...finding.metadata,
      points: finding.points
    }
  };
}

async function replaceRiskFindings(
  db: AnalysisPersistence,
  analysisRunId: string,
  findings: ScoredRiskFinding[] | undefined
) {
  if (findings === undefined) {
    return;
  }

  if (!db.riskFinding) {
    throw new Error("Risk finding persistence is not available.");
  }

  await db.riskFinding.deleteMany({
    where: {
      analysisRunId
    }
  });

  if (findings.length === 0) {
    return;
  }

  await db.riskFinding.createMany({
    data: findings.map((finding) =>
      toRiskFindingCreateManyInput(analysisRunId, finding)
    )
  });
}

function buildAnalysisReportJson(
  risk: RiskAssessment,
  aiReport?: AiReportGenerationResult,
  astReviewContext?: AstReviewContext,
  evidenceFindings?: EvidenceFinding[]
): Prisma.InputJsonValue {
  return {
    risk: {
      score: risk.score,
      rawScore: risk.rawScore,
      level: risk.level,
      reasons: risk.reasons,
      metrics: risk.metrics
    },
    ...(aiReport
      ? {
          report: aiReport.report,
          ai: {
            provider: aiReport.provider,
            isFallback: aiReport.isFallback,
            ...(aiReport.specialistReviewPasses
              ? {
                  specialistReviewPasses:
                    aiReport.specialistReviewPasses as unknown as Prisma.InputJsonValue
                }
              : {}),
            ...(aiReport.errorMessage
              ? {
                  errorMessage: aiReport.errorMessage
                }
              : {})
          }
        }
      : {}),
    ...(astReviewContext
      ? {
          astReviewContext: astReviewContext as unknown as Prisma.InputJsonValue
        }
      : {}),
    ...(evidenceFindings
      ? {
          evidenceFindings: evidenceFindings as unknown as Prisma.InputJsonValue
        }
      : {})
  };
}

export async function defaultAnalysisExecutor(): Promise<SkippedAnalysisResult> {
  return {
    status: "skipped",
    reason: analysisPipelineNotImplementedReason,
    reportJson: {
      status: "skipped",
      reason: analysisPipelineNotImplementedReason
    }
  };
}

export async function processPrAnalysisJob({
  payload,
  db = prisma,
  executor = defaultAnalysisExecutor,
  reportGenerator = generateReviewForgeReport,
  commentPoster
}: ProcessPrAnalysisJobOptions): Promise<ProcessPrAnalysisJobResult> {
  const repository = await db.repository.findUnique({
    where: {
      id: payload.repositoryId
    }
  });

  if (!repository) {
    throw new Error(`Repository not found for analysis job: ${payload.repositoryId}`);
  }

  const pullRequest = await db.pullRequest.findUnique({
    where: {
      repositoryId_number: {
        repositoryId: payload.repositoryId,
        number: payload.pullRequestNumber
      }
    }
  });

  if (!pullRequest) {
    throw new Error(
      `Pull request not found for analysis job: ${payload.repositoryId}#${payload.pullRequestNumber}`
    );
  }

  const existingAnalysisRun = await db.analysisRun.findUnique({
    where: {
      pullRequestId_headSha: {
        pullRequestId: pullRequest.id,
        headSha: payload.headSha
      }
    }
  });

  if (existingAnalysisRun?.status === AnalysisStatus.COMPLETED && !payload.force) {
    return {
      status: "already_completed",
      analysisRunId: existingAnalysisRun.id
    };
  }

  const startedAt = new Date();
  const analysisRun = await db.analysisRun.upsert({
    where: {
      pullRequestId_headSha: {
        pullRequestId: pullRequest.id,
        headSha: payload.headSha
      }
    },
    create: {
      pullRequest: {
        connect: {
          id: pullRequest.id
        }
      },
      status: AnalysisStatus.RUNNING,
      headSha: payload.headSha,
      baseSha: payload.baseSha,
      startedAt
    },
    update: {
      status: AnalysisStatus.RUNNING,
      baseSha: payload.baseSha,
      riskScore: null,
      riskLevel: null,
      reportJson: Prisma.DbNull,
      githubCommentId: null,
      errorMessage: null,
      startedAt,
      completedAt: null,
      failedAt: null
    }
  });

  try {
    const result = await executor({
      payload,
      repository,
      pullRequest,
      analysisRun
    });

    await replaceFileChanges(db, analysisRun.id, result.fileChanges);

    if (result.status === "skipped") {
      const updatedRun = await db.analysisRun.update({
        where: {
          id: analysisRun.id
        },
        data: {
          status: AnalysisStatus.SKIPPED,
          reportJson: result.reportJson,
          errorMessage: result.reason,
          completedAt: new Date()
        }
      });

      return {
        status: "skipped",
        analysisRunId: updatedRun.id,
        reason: result.reason
      };
    }

    const riskAssessment =
      result.risk ?? (result.fileChanges ? scoreRisk(result.fileChanges) : undefined);

    await replaceRiskFindings(db, analysisRun.id, riskAssessment?.findings);

    const aiReport =
      riskAssessment && result.fileChanges && !result.reportJson
        ? await reportGenerator(
            buildReportGenerationInput({
              repository,
              pullRequest,
              fileChanges: result.fileChanges,
              risk: riskAssessment,
              suggestedTests: result.suggestedTests,
              astReviewContext: result.astReviewContext,
              evidenceFindings: result.evidenceFindings
            })
          )
        : undefined;

    const updatedRun = await db.analysisRun.update({
      where: {
        id: analysisRun.id
      },
      data: {
        status: AnalysisStatus.COMPLETED,
        riskScore: riskAssessment?.score ?? result.riskScore,
        riskLevel: riskAssessment?.level ?? result.riskLevel,
        reportJson:
          result.reportJson ??
          (riskAssessment
            ? buildAnalysisReportJson(
                riskAssessment,
                aiReport,
                result.astReviewContext,
                result.evidenceFindings
              )
            : undefined),
        githubCommentId: result.githubCommentId,
        completedAt: new Date(),
        errorMessage: null
      }
    });

    if (
      commentPoster &&
      riskAssessment &&
      aiReport &&
      !result.githubCommentId
    ) {
      try {
        const commentResult = await commentPoster({
          owner: repository.owner,
          repo: repository.name,
          repositoryId: repository.id,
          pullRequestNumber: pullRequest.number,
          headSha: payload.headSha,
          riskScore: riskAssessment.score,
          riskLevel: riskAssessment.level,
          report: aiReport.report,
          evidenceFindings: result.evidenceFindings
        });

        await db.analysisRun.update({
          where: {
            id: updatedRun.id
          },
          data: {
            status: AnalysisStatus.COMPLETED,
            githubCommentId: commentResult.commentId,
            errorMessage: null
          }
        });

        return {
          status: "completed",
          analysisRunId: updatedRun.id
        };
      } catch (error) {
        const errorMessage =
          error instanceof Error
            ? error.message
            : "Unknown GitHub PR comment posting error";

        await db.analysisRun.update({
          where: {
            id: updatedRun.id
          },
          data: {
            status: AnalysisStatus.COMMENT_FAILED,
            errorMessage
          }
        });

        return {
          status: "comment_failed",
          analysisRunId: updatedRun.id,
          reason: errorMessage
        };
      }
    }

    return {
      status: "completed",
      analysisRunId: updatedRun.id
    };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown PR analysis error";

    await db.analysisRun.update({
      where: {
        id: analysisRun.id
      },
      data: {
        status: AnalysisStatus.FAILED,
        errorMessage,
        failedAt: new Date()
      }
    });

    throw error;
  }
}
