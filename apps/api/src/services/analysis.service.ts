import {
  generateMergeLensReport,
  type AiReportGenerationResult
} from "../ai/llm-client.js";
import {
  buildReportGenerationInput,
  type ReportGenerationInput
} from "../ai/prompt-builder.js";
import type { AstReviewContext } from "../analysis/ast-review-context.js";
import {
  applyReviewInstructionsToFindings,
  type MergeLensReviewConfig
} from "../analysis/review-config.js";
import { verifyAiCandidateFindings } from "../analysis/ai-candidate-verifier.js";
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
  PostOrUpdateMergeLensCommentResult,
  MergeLensAutofixResult,
  MergeLensPrCommentInput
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
  reviewFinding?: {
    deleteMany(args: {
      where: { analysisRunId: string };
    }): Promise<unknown>;
    createMany(args: {
      data: Prisma.ReviewFindingCreateManyInput[];
    }): Promise<unknown>;
    findMany?(args: {
      where: Prisma.ReviewFindingWhereInput;
      select?: Prisma.ReviewFindingSelect;
    }): Promise<Array<Pick<EvidenceFinding, "fingerprint">>>;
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
  reviewConfig?: MergeLensReviewConfig;
  evidenceFindings?: EvidenceFinding[];
  autofixResult?: MergeLensAutofixResult;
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
  input: MergeLensPrCommentInput & {
    owner: string;
    repo: string;
    /** Stable for one webhook delivery; distinct manual rechecks get distinct claims. */
    deliveryId?: string;
  }
) => Promise<PostOrUpdateMergeLensCommentResult>;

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

function toReviewFindingCreateManyInput(
  analysisRunId: string,
  finding: EvidenceFinding
): Prisma.ReviewFindingCreateManyInput {
  return {
    analysisRunId,
    code: finding.code,
    severity: finding.severity,
    category: finding.category,
    title: finding.title,
    description: finding.description,
    impact: finding.impact,
    path: finding.path,
    line: finding.line,
    evidence: finding.evidence,
    recommendation: finding.recommendation,
    suggestedPatch: finding.suggestedPatch,
    agentPrompt: finding.agentPrompt,
    fingerprint: finding.fingerprint,
    confidence: finding.confidence,
    source: finding.source ?? "deterministic"
  };
}

async function replaceReviewFindings(
  db: AnalysisPersistence,
  analysisRunId: string,
  findings: EvidenceFinding[] | undefined
) {
  if (findings === undefined) {
    return;
  }

  if (!db.reviewFinding) {
    return;
  }

  await db.reviewFinding.deleteMany({
    where: {
      analysisRunId
    }
  });

  if (findings.length === 0) {
    return;
  }

  await db.reviewFinding.createMany({
    data: findings.map((finding) =>
      toReviewFindingCreateManyInput(analysisRunId, finding)
    )
  });
}

async function getPreviousReviewFindingFingerprints(input: {
  db: AnalysisPersistence;
  analysisRunId: string;
  pullRequestId: string;
}) {
  if (!input.db.reviewFinding?.findMany) {
    return new Set<string>();
  }

  const previousFindings = await input.db.reviewFinding.findMany({
    where: {
      analysisRun: {
        pullRequestId: input.pullRequestId,
        // Findings persisted during a failed or unpublished run must not
        // suppress future inline comments that were never posted.
        status: AnalysisStatus.COMPLETED,
        githubCommentId: { not: null },
        id: {
          not: input.analysisRunId
        }
      }
    },
    select: {
      fingerprint: true
    }
  });

  return new Set(previousFindings.map((finding) => finding.fingerprint));
}

function filterNewEvidenceFindings(
  evidenceFindings: EvidenceFinding[] | undefined,
  previousFingerprints: Set<string>
) {
  if (!evidenceFindings) {
    return undefined;
  }

  return evidenceFindings.filter(
    (finding) => !previousFingerprints.has(finding.fingerprint)
  );
}

function buildAnalysisReportJson(
  risk: RiskAssessment,
  aiReport?: AiReportGenerationResult,
  astReviewContext?: AstReviewContext,
  evidenceFindings?: EvidenceFinding[],
  autofixResult?: MergeLensAutofixResult,
  existingTestPaths: string[] = [],
  reviewCoverage?: {
    selectedFiles: number;
    filesWithPatch: number;
    filesWithoutPatch: number;
    modelDiffSnippets: number;
    specialistPassesCompleted: number;
    aiFallback: boolean;
    partial: boolean;
  }
): Prisma.InputJsonValue {
  return {
    risk: {
      score: risk.score,
      rawScore: risk.rawScore,
      level: risk.level,
      reasons: risk.reasons,
      metrics: risk.metrics
    },
    ...(reviewCoverage ? { reviewCoverage } : {}),
    existingTestPaths,
    ...(aiReport
      ? {
          report: aiReport.report,
          ai: {
            provider: aiReport.provider,
            isFallback: aiReport.isFallback,
            ...(aiReport.candidateCritic ? {
              candidateCritic: aiReport.candidateCritic
            } : {}),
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
      : {}),
    ...(autofixResult
      ? {
          autofix: autofixResult as unknown as Prisma.InputJsonValue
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
  reportGenerator = generateMergeLensReport,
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

  // A delivery may have been queued before an uninstall, suspension or repo
  // removal. Never run a queued worker on an inactive or superseded PR.
  if (!repository.isActive || pullRequest.state !== "open" ||
      pullRequest.headSha !== payload.headSha) {
    const reason = !repository.isActive
      ? "repository_inactive_before_analysis"
      : "pull_request_not_current_before_analysis";
    await db.analysisRun.update({
      where: { id: analysisRun.id },
      data: {
        status: AnalysisStatus.SKIPPED,
        errorMessage: reason,
        completedAt: new Date()
      }
    });
    return { status: "skipped", analysisRunId: analysisRun.id, reason };
  }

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
      result.risk ??
      (result.fileChanges
        ? scoreRisk(result.fileChanges, {
            evidenceFindings: result.evidenceFindings
          })
        : undefined);
    const previousReviewFindingFingerprints =
      await getPreviousReviewFindingFingerprints({
        db,
        analysisRunId: analysisRun.id,
        pullRequestId: pullRequest.id
      });

    await replaceRiskFindings(db, analysisRun.id, riskAssessment?.findings);
    const reportInput =
      riskAssessment && result.fileChanges && !result.reportJson
        ? buildReportGenerationInput({
              repository,
              pullRequest,
              fileChanges: result.fileChanges,
              risk: riskAssessment,
              suggestedTests: result.suggestedTests,
              astReviewContext: result.astReviewContext,
              evidenceFindings: result.evidenceFindings
            })
        : undefined;
    const aiReport = reportInput ? await reportGenerator(reportInput) : undefined;

    // Specialist model candidates are suggestions, not findings, until
    // their file, hunk and quoted evidence match the exact changed line.
    const lineValidatedAiFindings = result.fileChanges
      ? verifyAiCandidateFindings({
          fileChanges: result.fileChanges,
          passes: aiReport?.specialistReviewPasses,
          deterministicFindings: result.evidenceFindings
        }).accepted
      : [];
    const rawEvidenceFindings = [
      ...(result.evidenceFindings ?? []),
      ...lineValidatedAiFindings
    ];
    const combinedEvidenceFindings = result.reviewConfig
      ? applyReviewInstructionsToFindings(rawEvidenceFindings, result.reviewConfig)
      : rawEvidenceFindings;
    // A maintainer's scoped dismissal suppresses future GitHub noise, but we
    // still persist the underlying evidence in analysis history for auditing.
    const dismissalStore = db as typeof db & {
      reviewFindingDismissal?: {
        findMany(args: {
          where: { repositoryId: string; pullRequestNumber: number };
          select: { fingerprint: true };
        }): Promise<Array<{ fingerprint: string }>>;
      };
    };
    const dismissedFingerprints = new Set(
      (await dismissalStore.reviewFindingDismissal?.findMany({
        where: {
          repositoryId: repository.id,
          pullRequestNumber: pullRequest.number
        },
        select: { fingerprint: true }
      }) ?? []).map((dismissal) => dismissal.fingerprint)
    );
    const publishableFindings = combinedEvidenceFindings.filter((finding) =>
      !dismissedFingerprints.has(finding.fingerprint)
    );
    const selectedFiles = result.fileChanges?.length ?? 0;
    const filesWithPatch = result.fileChanges?.filter(
      (change) => Boolean(change.patch)
    ).length ?? 0;
    const filesWithoutPatch = selectedFiles - filesWithPatch;
    const modelDiffSnippets = reportInput?.selectedDiffSnippets.length ?? 0;
    const specialistPassesCompleted = aiReport?.specialistReviewPasses?.length ?? 0;
    const reviewCoverage = {
      selectedFiles,
      filesWithPatch,
      filesWithoutPatch,
      modelDiffSnippets,
      specialistPassesCompleted,
      aiFallback: aiReport?.isFallback ?? true,
      partial: filesWithoutPatch > 0 ||
        modelDiffSnippets < selectedFiles ||
        (aiReport?.isFallback ?? true) ||
        specialistPassesCompleted < 3
    };
    await replaceReviewFindings(
      db,
      analysisRun.id,
      result.evidenceFindings || lineValidatedAiFindings.length > 0
        ? combinedEvidenceFindings
        : undefined
    );

    const updatedRun = await db.analysisRun.update({
      where: {
        id: analysisRun.id
      },
      data: {
        // A generated report isn't completed until publishing succeeds.
        // A crash before GitHub acknowledgement must remain retryable.
        status: commentPoster && riskAssessment && aiReport && !result.githubCommentId
          ? AnalysisStatus.RUNNING
          : AnalysisStatus.COMPLETED,
        riskScore: riskAssessment?.score ?? result.riskScore,
        riskLevel: riskAssessment?.level ?? result.riskLevel,
        reportJson:
          result.reportJson ??
          (riskAssessment
            ? buildAnalysisReportJson(
                riskAssessment,
                aiReport,
                result.astReviewContext,
                combinedEvidenceFindings,
                result.autofixResult,
                result.suggestedTests ?? [],
                reviewCoverage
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
      // A newer synchronize event may have arrived while this job generated
      // AI findings. Never publish an older analysis against the new PR head.
      const latestPullRequest = await db.pullRequest.findUnique({
        where: {
          repositoryId_number: {
            repositoryId: payload.repositoryId,
            number: payload.pullRequestNumber
          }
        }
      });
      const latestRepository = await db.repository.findUnique({
        where: { id: payload.repositoryId }
      });
      if (
        !latestRepository?.isActive ||
        !latestPullRequest ||
        latestPullRequest.headSha !== payload.headSha ||
        latestPullRequest.state !== "open"
      ) {
        await db.analysisRun.update({
          where: { id: updatedRun.id },
          data: {
            status: AnalysisStatus.SKIPPED,
            errorMessage: "pr_head_changed_before_publication"
          }
        });
        return {
          status: "skipped",
          analysisRunId: updatedRun.id,
          reason: "pr_head_changed_before_publication"
        };
      }
      try {
        const commentResult = await commentPoster({
          owner: repository.owner,
          repo: repository.name,
          deliveryId: payload.deliveryId,
          repositoryId: repository.id,
          pullRequestNumber: pullRequest.number,
          headSha: payload.headSha,
          riskScore: riskAssessment.score,
          riskLevel: riskAssessment.level,
          report: aiReport.report,
          evidenceFindings: publishableFindings,
          inlineEvidenceFindings: filterNewEvidenceFindings(
            publishableFindings,
            previousReviewFindingFingerprints
          ),
          autofixResult: result.autofixResult,
          requestedAction: payload.requestedAction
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
