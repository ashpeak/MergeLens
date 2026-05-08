import type {
  DashboardAnalysisDetailDto,
  DashboardAnalysisListItemDto,
  DashboardAnalysisSummaryDto,
  DashboardAnalysisStatus,
  DashboardFileChangeDto,
  DashboardHomeDto,
  DashboardOverviewDto,
  DashboardPullRequestDto,
  DashboardRepositoryDto,
  DashboardReport,
  DashboardRiskFindingDto,
  DashboardRiskLevel,
  DashboardTestRecommendationDto
} from "@reviewforge/shared";

import { prisma } from "../db/prisma.js";
import { AnalysisStatus, RiskLevel } from "../generated/prisma/enums.js";
import { reviewForgeReportSchema } from "../ai/report-schema.js";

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
  const parsedReport = reviewForgeReportSchema.safeParse(reportCandidate);

  return parsedReport.success ? parsedReport.data : null;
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
    riskGroups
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
    db.analysisRun.groupBy({
      by: ["riskLevel"],
      where: analysisRunWhere(scope, {
        riskLevel: {
          not: null
        }
      }),
      _count: {
        _all: true
      }
    })
  ]);

  const riskCounts = createEmptyRiskCounts();

  for (const group of riskGroups) {
    if (group.riskLevel) {
      riskCounts[group.riskLevel as DashboardRiskLevel] = group._count._all;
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

function mapTestRecommendation(recommendation: {
  id: string;
  testPath: string;
  reason: string;
  confidence: string;
}): DashboardTestRecommendationDto {
  return {
    id: recommendation.id,
    testPath: recommendation.testPath,
    reason: recommendation.reason,
    confidence: recommendation.confidence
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
      testRecommendations: {
        orderBy: {
          createdAt: "asc"
        }
      }
    }
  });

  if (!analysis) {
    return null;
  }

  return {
    ...mapAnalysisListItem(analysis),
    baseSha: analysis.baseSha,
    report: parseDashboardReport(analysis.reportJson),
    reportJson: analysis.reportJson,
    errorMessage: analysis.errorMessage,
    startedAt: toIso(analysis.startedAt),
    failedAt: toIso(analysis.failedAt),
    fileChanges: analysis.fileChanges.map(mapFileChange),
    riskFindings: analysis.riskFindings.map(mapRiskFinding),
    testRecommendations: analysis.testRecommendations.map(mapTestRecommendation)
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
