import type {
  DashboardAnalysisDetailDto,
  DashboardAnalysisListItemDto,
  DashboardAnalysisSummaryDto,
  DashboardAnalysisStatus,
  DashboardFileChangeDto,
  DashboardHomeDto,
  DashboardOverviewDto,
  DashboardPullRequestDto,
  DashboardReviewCoverageDto,
  DashboardRepositoryDto,
  DashboardReport,
  DashboardReviewFindingDto,
  DashboardResolvedFindingDto,
  DashboardRiskFindingDto,
  DashboardRiskLevel,
  DashboardTestRecommendationDto
} from "@mergelens/shared";

import { prisma } from "../db/prisma.js";
import { AnalysisStatus, RiskLevel } from "../generated/prisma/enums.js";
import { mergeLensReportSchema } from "../ai/report-schema.js";

export type DashboardPersistence = Pick<
  typeof prisma,
  "analysisRun" | "pullRequest" | "repository"
>;

export type DashboardScope = {
  userId?: string;
};

function repositoryWhere(scope: DashboardScope = {}) {
  return scope.userId
    ? {
        installation: {
          userId: scope.userId
        }
      }
    : undefined;
}

function pullRequestWhere(
  scope: DashboardScope = {},
  extra: Record<string, unknown> = {}
) {
  return {
    ...extra,
    ...(scope.userId
      ? {
          repository: {
            installation: {
              userId: scope.userId
            }
          }
        }
      : {})
  };
}

function analysisRunWhere(
  scope: DashboardScope = {},
  extra: Record<string, unknown> = {}
) {
  return {
    ...extra,
    ...(scope.userId
      ? {
          pullRequest: {
            repository: {
              installation: {
                userId: scope.userId
              }
            }
          }
        }
      : {})
  };
}

function toIso(value: Date | string | null | undefined) {
  if (!value) {
    return null;
  }

  return value instanceof Date ? value.toISOString() : value;
}

function toStringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function parseDashboardReport(reportJson: unknown): DashboardReport | null {
  if (!reportJson || typeof reportJson !== "object") {
    return null;
  }

  const reportCandidate =
    "report" in reportJson
      ? (reportJson as { report?: unknown }).report
      : reportJson;
  const parsedReport = mergeLensReportSchema.safeParse(reportCandidate);

  return parsedReport.success ? parsedReport.data : null;
}

function parseReviewCoverage(reportJson: unknown): DashboardReviewCoverageDto | null {
  if (!reportJson || typeof reportJson !== "object" ||
      !("reviewCoverage" in reportJson)) return null;
  const value = reportJson.reviewCoverage;
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const numericFields = [
    "selectedFiles", "filesWithPatch", "filesWithoutPatch",
    "modelDiffSnippets", "specialistPassesCompleted"
  ] as const;
  if (numericFields.some((field) =>
    typeof record[field] !== "number" ||
    !Number.isSafeInteger(record[field]) ||
    (record[field] as number) < 0
  )) return null;
  if (typeof record.aiFallback !== "boolean" ||
      typeof record.partial !== "boolean") return null;
  return {
    selectedFiles: record.selectedFiles as number,
    filesWithPatch: record.filesWithPatch as number,
    filesWithoutPatch: record.filesWithoutPatch as number,
    modelDiffSnippets: record.modelDiffSnippets as number,
    specialistPassesCompleted: record.specialistPassesCompleted as number,
    aiFallback: record.aiFallback,
    partial: record.partial
  };
}

function mapAnalysisSummary(analysis: {
  id: string;
  status: string;
  headSha: string;
  riskScore: number | null;
  riskLevel: string | null;
  githubCommentId: string | null;
  completedAt: Date | string | null;
  createdAt: Date | string;
}): DashboardAnalysisSummaryDto {
  return {
    id: analysis.id,
    status: analysis.status as DashboardAnalysisStatus,
    headSha: analysis.headSha,
    riskScore: analysis.riskScore,
    riskLevel: analysis.riskLevel as DashboardRiskLevel | null,
    githubCommentId: analysis.githubCommentId,
    completedAt: toIso(analysis.completedAt),
    createdAt: toIso(analysis.createdAt) ?? ""
  };
}

function mapAnalysisListItem(analysis: {
  id: string;
  status: string;
  headSha: string;
  riskScore: number | null;
  riskLevel: string | null;
  githubCommentId: string | null;
  completedAt: Date | string | null;
  createdAt: Date | string;
  pullRequest: {
    id: string;
    number: number;
    title: string;
    authorLogin: string;
    repository: {
      fullName: string;
    };
  };
}): DashboardAnalysisListItemDto {
  return {
    ...mapAnalysisSummary(analysis),
    repositoryFullName: analysis.pullRequest.repository.fullName,
    pullRequestId: analysis.pullRequest.id,
    pullRequestNumber: analysis.pullRequest.number,
    pullRequestTitle: analysis.pullRequest.title,
    authorLogin: analysis.pullRequest.authorLogin
  };
}

function latestAnalysisFromPullRequests(
  pullRequests: Array<{
    analysisRuns: Array<{
      id: string;
      status: string;
      headSha: string;
      riskScore: number | null;
      riskLevel: string | null;
      githubCommentId: string | null;
      completedAt: Date | string | null;
      createdAt: Date | string;
    }>;
  }>
) {
  return (
    pullRequests
      .flatMap((pullRequest) => pullRequest.analysisRuns)
      .sort(
        (left, right) =>
          new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()
      )[0] ?? null
  );
}

function createEmptyRiskCounts(): Record<DashboardRiskLevel, number> {
  return {
    LOW: 0,
    MEDIUM: 0,
    HIGH: 0,
    CRITICAL: 0
  };
}

export async function getDashboardOverview(
  db: DashboardPersistence = prisma,
  scope: DashboardScope = {}
): Promise<DashboardOverviewDto> {
  const [
    repositoryCount,
    openPullRequestCount,
    analysisCount,
    completedAnalysisCount,
    failedAnalysisCount,
    latestCompletedPerPr
  ] = await Promise.all([
    db.repository.count({
      where: repositoryWhere(scope)
    }),
    db.pullRequest.count({
      where: pullRequestWhere(scope, {
        state: "open"
      })
    }),
    db.analysisRun.count({
      where: analysisRunWhere(scope)
    }),
    db.analysisRun.count({
      where: analysisRunWhere(scope, {
        status: AnalysisStatus.COMPLETED
      })
    }),
    db.analysisRun.count({
      where: analysisRunWhere(scope, {
        status: {
          in: [AnalysisStatus.FAILED, AnalysisStatus.COMMENT_FAILED]
        }
      })
    }),
    // A PR with many historical reviews must count only once in the current
    // risk distribution, not once for every old commit and manual rerun.
    db.analysisRun.findMany({
      where: analysisRunWhere(scope, {
        status: AnalysisStatus.COMPLETED,
        riskLevel: { not: null }
      }),
      distinct: ["pullRequestId"],
      orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
      select: { riskLevel: true }
    })
  ]);

  const riskCounts = createEmptyRiskCounts();

  for (const analysis of latestCompletedPerPr) {
    if (analysis.riskLevel && analysis.riskLevel in riskCounts) {
      riskCounts[analysis.riskLevel as DashboardRiskLevel] += 1;
    }
  }

  return {
    repositoryCount,
    openPullRequestCount,
    analysisCount,
    completedAnalysisCount,
    failedAnalysisCount,
    riskCounts
  };
}

export async function listDashboardRepositories(
  db: DashboardPersistence = prisma,
  scope: DashboardScope = {}
): Promise<DashboardRepositoryDto[]> {
  const repositories = await db.repository.findMany({
    where: repositoryWhere(scope),
    orderBy: {
      updatedAt: "desc"
    },
    take: 50,
    include: {
      _count: {
        select: {
          pullRequests: true
        }
      },
      pullRequests: {
        orderBy: {
          updatedAt: "desc"
        },
        take: 5,
        include: {
          analysisRuns: {
            orderBy: {
              createdAt: "desc"
            },
            take: 1
          }
        }
      }
    }
  });

  return repositories.map((repository) => {
    const latestAnalysis = latestAnalysisFromPullRequests(
      repository.pullRequests
    );

    return {
      id: repository.id,
      githubRepositoryId: repository.githubRepositoryId.toString(),
      owner: repository.owner,
      name: repository.name,
      fullName: repository.fullName,
      defaultBranch: repository.defaultBranch,
      isActive: repository.isActive,
      pullRequestCount: repository._count.pullRequests,
      latestAnalysis: latestAnalysis ? mapAnalysisSummary(latestAnalysis) : null,
      updatedAt: toIso(repository.updatedAt) ?? ""
    };
  });
}

export async function listDashboardPullRequests(
  db: DashboardPersistence = prisma,
  scope: DashboardScope = {}
): Promise<DashboardPullRequestDto[]> {
  const pullRequests = await db.pullRequest.findMany({
    where: pullRequestWhere(scope),
    orderBy: {
      updatedAt: "desc"
    },
    take: 50,
    include: {
      repository: true,
      analysisRuns: {
        orderBy: {
          createdAt: "desc"
        },
        take: 1
      }
    }
  });

  return pullRequests.map((pullRequest) => ({
    id: pullRequest.id,
    repositoryId: pullRequest.repositoryId,
    repositoryFullName: pullRequest.repository.fullName,
    number: pullRequest.number,
    title: pullRequest.title,
    authorLogin: pullRequest.authorLogin,
    baseBranch: pullRequest.baseBranch,
    headBranch: pullRequest.headBranch,
    headSha: pullRequest.headSha,
    state: pullRequest.state,
    isDraft: pullRequest.isDraft,
    latestAnalysis: pullRequest.analysisRuns[0]
      ? mapAnalysisSummary(pullRequest.analysisRuns[0])
      : null,
    updatedAt: toIso(pullRequest.updatedAt) ?? ""
  }));
}

export async function listDashboardAnalyses(
  db: DashboardPersistence = prisma,
  scope: DashboardScope = {}
): Promise<DashboardAnalysisListItemDto[]> {
  const analyses = await db.analysisRun.findMany({
    where: analysisRunWhere(scope),
    orderBy: {
      createdAt: "desc"
    },
    take: 25,
    include: {
      pullRequest: {
        include: {
          repository: true
        }
      }
    }
  });

  return analyses.map(mapAnalysisListItem);
}

function mapFileChange(fileChange: {
  id: string;
  path: string;
  previousPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  totalChanges: number;
  isTestFile: boolean;
  isConfigFile: boolean;
  isMigrationFile: boolean;
  isDependencyFile: boolean;
  riskTags: unknown;
}): DashboardFileChangeDto {
  return {
    id: fileChange.id,
    path: fileChange.path,
    previousPath: fileChange.previousPath,
    status: fileChange.status,
    additions: fileChange.additions,
    deletions: fileChange.deletions,
    totalChanges: fileChange.totalChanges,
    isTestFile: fileChange.isTestFile,
    isConfigFile: fileChange.isConfigFile,
    isMigrationFile: fileChange.isMigrationFile,
    isDependencyFile: fileChange.isDependencyFile,
    riskTags: toStringArray(fileChange.riskTags)
  };
}

function mapRiskFinding(finding: {
  id: string;
  code: string;
  severity: string;
  message: string;
  metadata: unknown;
}): DashboardRiskFindingDto {
  return {
    id: finding.id,
    code: finding.code,
    severity: finding.severity,
    message: finding.message,
    metadata: finding.metadata
  };
}

function mapReviewFinding(finding: {
  id: string;
  code: string;
  severity: string;
  category: string;
  title: string;
  description: string;
  impact: string;
  path: string;
  line: number;
  evidence: string;
  recommendation: string;
  suggestedPatch: string | null;
  agentPrompt: string;
  fingerprint: string;
  confidence: number;
  source: string;
}): DashboardReviewFindingDto {
  return {
    id: finding.id,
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
    source: finding.source
  };
}


export async function getDashboardAnalysisDetail(
  analysisId: string,
  db: DashboardPersistence = prisma,
  scope: DashboardScope = {}
): Promise<DashboardAnalysisDetailDto | null> {
  const analysis = await db.analysisRun.findFirst({
    where: {
      ...analysisRunWhere(scope),
      id: analysisId
    },
    include: {
      pullRequest: {
        include: {
          repository: true
        }
      },
      fileChanges: {
        orderBy: {
          totalChanges: "desc"
        },
        take: 100
      },
      riskFindings: {
        orderBy: {
          createdAt: "asc"
        }
      },
      reviewFindings: {
        orderBy: [
          {
            severity: "asc"
          },
          {
            path: "asc"
          },
          {
            line: "asc"
          }
        ]
      }
    }
  });

  if (!analysis) {
    return null;
  }

  const report = parseDashboardReport(analysis.reportJson);
  // Compare with the previous *completed* scan for the same authorized PR.
  // Fingerprints survive line movement. This is a dashboard inference, not
  // GitHub thread resolution or proof a vanished bug was truly fixed.
  const previousRuns = analysis.completedAt
    ? await db.analysisRun.findMany({
        where: {
          pullRequestId: analysis.pullRequest.id,
          id: { not: analysis.id },
          status: AnalysisStatus.COMPLETED,
          completedAt: { lt: analysis.completedAt }
        },
        orderBy: { completedAt: "desc" },
        take: 1,
        select: {
          id: true,
          reviewFindings: {
            select: {
              fingerprint: true,
              title: true,
              path: true,
              line: true,
              severity: true
            }
          }
        }
      })
    : [];
  const previousFindings = previousRuns[0]?.reviewFindings ?? [];
  const dismissedStore = db as typeof db & {
    reviewFindingDismissal?: {
      findMany(args: {
        where: { repositoryId: string; pullRequestNumber: number };
        select: { fingerprint: true };
      }): Promise<Array<{ fingerprint: string }>>;
    };
  };
  const dismissedFingerprints = new Set(
    (await dismissedStore.reviewFindingDismissal?.findMany({
      where: {
        repositoryId: analysis.pullRequest.repositoryId,
        pullRequestNumber: analysis.pullRequest.number
      },
      select: { fingerprint: true }
    }) ?? []).map((row) => row.fingerprint)
  );
  const previousFingerprints = new Set(previousFindings.map((finding) =>
    finding.fingerprint));
  const currentFingerprints = new Set(analysis.reviewFindings.map((finding) =>
    finding.fingerprint));
  const resolvedFindings: DashboardResolvedFindingDto[] = previousFindings
    .filter((finding) => !currentFingerprints.has(finding.fingerprint))
    .map((finding) => ({
      fingerprint: finding.fingerprint,
      title: finding.title,
      path: finding.path,
      lastKnownLine: finding.line,
      severity: finding.severity
    }));
  const reportObject = analysis.reportJson && typeof analysis.reportJson === "object"
    ? analysis.reportJson as Record<string, unknown>
    : null;
  // New runs store actual discovered test files separately from model text,
  // which may invent plausible but nonexistent filenames.
  const discoveredTestPaths = reportObject?.existingTestPaths;
  const testRecommendations: DashboardTestRecommendationDto[] =
    Array.isArray(discoveredTestPaths)
      ? discoveredTestPaths
          .filter((testPath): testPath is string =>
            typeof testPath === "string" && testPath.length > 0)
          .map((testPath, index) => ({
            id: "existing-test-" + index,
            testPath,
            reason: "File found in the reviewed checkout; relevance inferred from filename/path.",
            confidence: "existing file"
          }))
      : report?.suggestedTests.map((testPath, index) => ({
          id: "report-suggestion-" + index,
          testPath,
          reason: "Suggested by the review report; file existence is not verified.",
          confidence: "unverified"
        })) ?? [];

  return {
    ...mapAnalysisListItem(analysis),
    baseSha: analysis.baseSha,
    report,
    reportJson: analysis.reportJson,
    reviewCoverage: parseReviewCoverage(analysis.reportJson),
    errorMessage: analysis.errorMessage,
    startedAt: toIso(analysis.startedAt),
    failedAt: toIso(analysis.failedAt),
    fileChanges: analysis.fileChanges.map(mapFileChange),
    riskFindings: analysis.riskFindings.map(mapRiskFinding),
    reviewFindings: analysis.reviewFindings.map((finding) => ({
      ...mapReviewFinding(finding),
      lifecycle: dismissedFingerprints.has(finding.fingerprint)
        ? "dismissed" as const
        : previousFingerprints.has(finding.fingerprint)
          ? "existing" as const
          : "new" as const
    })),
    resolvedFindings,
    testRecommendations
  };
}

export async function getDashboardHome(
  db: DashboardPersistence = prisma,
  scope: DashboardScope = {}
): Promise<DashboardHomeDto> {
  const [overview, repositories, pullRequests, analyses] = await Promise.all([
    getDashboardOverview(db, scope),
    listDashboardRepositories(db, scope),
    listDashboardPullRequests(db, scope),
    listDashboardAnalyses(db, scope)
  ]);

  return {
    demo: false,
    overview,
    repositories,
    pullRequests,
    analyses
  };
}
