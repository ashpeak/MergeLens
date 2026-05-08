import { describe, expect, it, vi } from "vitest";

import { AnalysisStatus, RiskLevel } from "../generated/prisma/enums.js";
import {
  getDashboardAnalysisDetail,
  getDashboardHome,
  type DashboardPersistence
} from "./dashboard.service.js";

const now = new Date("2026-07-10T10:00:00.000Z");

function createAnalysis(overrides: Record<string, unknown> = {}) {
  return {
    id: "analysis-uuid",
    status: AnalysisStatus.COMPLETED,
    headSha: "head-sha",
    baseSha: "base-sha",
    riskScore: 72,
    riskLevel: RiskLevel.HIGH,
    reportJson: {
      report: {
        summary: "Payment API changed.",
        riskLevel: "High",
        mainRisks: ["Payment-related files were changed."],
        affectedModules: ["routes"],
        suggestedTests: ["payment.routes.test.ts"],
        reviewerChecklist: ["Review payment route behavior."],
        possibleBreakingChanges: ["Checkout payments may fail."],
        suggestedImprovements: ["Add regression tests."],
        finalRecommendation: "Review carefully before merge."
      }
    },
    githubCommentId: "12345",
    errorMessage: null,
    startedAt: now,
    completedAt: now,
    failedAt: null,
    createdAt: now,
    updatedAt: now,
    pullRequest: {
      id: "pull-request-uuid",
      number: 42,
      title: "Update checkout validation",
      authorLogin: "developer",
      repository: {
        fullName: "acme/checkout-service"
      }
    },
    fileChanges: [],
    riskFindings: [],
    testRecommendations: [],
    ...overrides
  };
}

function createDashboardDbMock() {
  const latestAnalysis = createAnalysis();

  return {
    repository: {
      count: vi.fn().mockResolvedValue(1),
      findMany: vi.fn().mockResolvedValue([
        {
          id: "repository-uuid",
          githubRepositoryId: BigInt(987654),
          owner: "acme",
          name: "checkout-service",
          fullName: "acme/checkout-service",
          defaultBranch: "main",
          isActive: true,
          updatedAt: now,
          _count: {
            pullRequests: 1
          },
          pullRequests: [
            {
              analysisRuns: [latestAnalysis]
            }
          ]
        }
      ])
    },
    pullRequest: {
      count: vi.fn().mockResolvedValue(1),
      findMany: vi.fn().mockResolvedValue([
        {
          id: "pull-request-uuid",
          repositoryId: "repository-uuid",
          repository: {
            fullName: "acme/checkout-service"
          },
          number: 42,
          title: "Update checkout validation",
          authorLogin: "developer",
          baseBranch: "main",
          headBranch: "checkout-validation",
          headSha: "head-sha",
          state: "open",
          isDraft: false,
          updatedAt: now,
          analysisRuns: [latestAnalysis]
        }
      ])
    },
    analysisRun: {
      count: vi
        .fn()
        .mockResolvedValueOnce(4)
        .mockResolvedValueOnce(3)
        .mockResolvedValueOnce(1),
      groupBy: vi.fn().mockResolvedValue([
        {
          riskLevel: RiskLevel.HIGH,
          _count: {
            _all: 2
          }
        }
      ]),
      findMany: vi.fn().mockResolvedValue([latestAnalysis]),
      findFirst: vi.fn().mockResolvedValue(
        createAnalysis({
          fileChanges: [
            {
              id: "file-change-uuid",
              path: "apps/api/src/routes/payment.routes.ts",
              previousPath: null,
              status: "MODIFIED",
              additions: 12,
              deletions: 4,
              totalChanges: 16,
              isTestFile: false,
              isConfigFile: false,
              isMigrationFile: false,
              isDependencyFile: false,
              riskTags: ["api-route", "payment"]
            }
          ],
          riskFindings: [
            {
              id: "risk-finding-uuid",
              code: "PAYMENT_CHANGED",
              severity: "HIGH",
              message: "Payment-related files were changed.",
              metadata: {
                points: 25
              }
            }
          ],
          testRecommendations: [
            {
              id: "test-recommendation-uuid",
              testPath: "payment.routes.test.ts",
              reason: "Payment route changed.",
              confidence: "HIGH"
            }
          ]
        })
      )
    }
  } as unknown as DashboardPersistence;
}

describe("dashboard service", () => {
  it("returns dashboard home DTOs without raw Prisma-only values", async () => {
    const db = createDashboardDbMock();

    const home = await getDashboardHome(db);

    expect(home).toMatchObject({
      demo: false,
      overview: {
        repositoryCount: 1,
        openPullRequestCount: 1,
        analysisCount: 4,
        completedAnalysisCount: 3,
        failedAnalysisCount: 1,
        riskCounts: {
          LOW: 0,
          MEDIUM: 0,
          HIGH: 2,
          CRITICAL: 0
        }
      },
      repositories: [
        {
          githubRepositoryId: "987654",
          fullName: "acme/checkout-service",
          latestAnalysis: {
            id: "analysis-uuid",
            riskLevel: "HIGH",
            completedAt: "2026-07-10T10:00:00.000Z"
          }
        }
      ],
      pullRequests: [
        {
          number: 42,
          title: "Update checkout validation",
          latestAnalysis: {
            riskScore: 72
          }
        }
      ],
      analyses: [
        {
          repositoryFullName: "acme/checkout-service",
          pullRequestNumber: 42
        }
      ]
    });
  });

  it("returns detailed analysis data for dashboard report pages", async () => {
    const detail = await getDashboardAnalysisDetail(
      "analysis-uuid",
      createDashboardDbMock()
    );

    expect(detail).toMatchObject({
      id: "analysis-uuid",
      report: {
        summary: "Payment API changed.",
        riskLevel: "High"
      },
      fileChanges: [
        {
          path: "apps/api/src/routes/payment.routes.ts",
          riskTags: ["api-route", "payment"]
        }
      ],
      riskFindings: [
        {
          code: "PAYMENT_CHANGED",
          severity: "HIGH"
        }
      ],
      testRecommendations: [
        {
          testPath: "payment.routes.test.ts",
          confidence: "HIGH"
        }
      ]
    });
  });

  it("scopes dashboard queries to the authenticated user's installations", async () => {
    const db = createDashboardDbMock();

    await getDashboardHome(db, {
      userId: "user-uuid"
    });

    expect(db.repository.count).toHaveBeenCalledWith({
      where: {
        installation: {
          userId: "user-uuid"
        }
      }
    });
    expect(db.pullRequest.count).toHaveBeenCalledWith({
      where: {
        state: "open",
        repository: {
          installation: {
            userId: "user-uuid"
          }
        }
      }
    });
    expect(db.analysisRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          pullRequest: {
            repository: {
              installation: {
                userId: "user-uuid"
              }
            }
          }
        }
      })
    );
  });
});
