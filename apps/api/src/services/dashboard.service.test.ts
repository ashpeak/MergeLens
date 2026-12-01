import { describe, expect, it, vi } from "vitest";

import { AnalysisStatus, RiskLevel } from "../generated/prisma/enums.js";
import {
  getDashboardAnalysisDetail,
  getDashboardHome,
  getDashboardOverview,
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
      },
      reviewCoverage: {
        selectedFiles: 2,
        filesWithPatch: 1,
        filesWithoutPatch: 1,
        modelDiffSnippets: 1,
        specialistPassesCompleted: 2,
        aiFallback: false,
        partial: true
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
      repositoryId: "repository-uuid",
      number: 42,
      title: "Update checkout validation",
      authorLogin: "developer",
      repository: {
        fullName: "acme/checkout-service"
      }
    },
    fileChanges: [],
    riskFindings: [],
    reviewFindings: [],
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
          reviewFindings: [
            {
              id: "review-finding-uuid",
              code: "API_RESPONSE_CONTRACT_CHANGE",
              severity: "high",
              category: "api-contract",
              title: "API response shape changed",
              description: "Response changed.",
              impact: "Clients may fail.",
              path: "apps/api/src/routes/payment.routes.ts",
              line: 84,
              evidence: "return res.json({ status });",
              recommendation: "Keep the existing response shape.",
              suggestedPatch: null,
              agentPrompt: "Fix this response shape.",
              fingerprint: "api-contract:payment.routes.ts:84",
              confidence: 0.82,
              source: "deterministic"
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
          HIGH: 1,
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
      reviewFindings: [
        {
          code: "API_RESPONSE_CONTRACT_CHANGE",
          path: "apps/api/src/routes/payment.routes.ts",
          line: 84,
          lifecycle: "new"
        }
      ],
      reviewCoverage: {
        selectedFiles: 2,
        filesWithoutPatch: 1,
        partial: true
      },
      testRecommendations: [
        {
          id: "report-suggestion-0",
          testPath: "payment.routes.test.ts",
          confidence: "unverified",
          reason: "Suggested by the review report; file existence is not verified."
        }
      ]
    });
  });

  it("classifies recurring and apparently resolved findings across completed scans", async () => {
    const db = createDashboardDbMock();
    (db.analysisRun.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([{
      id: "previous-run",
      reviewFindings: [
        {
          fingerprint: "api-contract:payment.routes.ts:84",
          title: "API response shape changed",
          path: "apps/api/src/routes/payment.routes.ts",
          line: 76,
          severity: "high"
        },
        {
          fingerprint: "security:previous-issue",
          title: "Previous unsafe query",
          path: "server/legacy.ts",
          line: 19,
          severity: "high"
        }
      ]
    }]);
    const detail = await getDashboardAnalysisDetail("analysis-uuid", db);
    expect(detail?.reviewFindings[0]?.lifecycle).toBe("existing");
    expect(detail?.resolvedFindings).toEqual([{
      fingerprint: "security:previous-issue",
      title: "Previous unsafe query",
      path: "server/legacy.ts",
      lastKnownLine: 19,
      severity: "high"
    }]);
    expect(db.analysisRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          pullRequestId: "pull-request-uuid",
          status: AnalysisStatus.COMPLETED
        }),
        take: 1
      })
    );
  });

  it("shows stored dismissed findings distinctly from unresolved review issues", async () => {
    const db = createDashboardDbMock();
    const findDismissed = vi.fn().mockResolvedValue([{
      fingerprint: "api-contract:payment.routes.ts:84"
    }]);
    Object.assign(db, {
      reviewFindingDismissal: { findMany: findDismissed }
    });
    const detail = await getDashboardAnalysisDetail("analysis-uuid", db);
    expect(findDismissed).toHaveBeenCalledWith({
      where: { repositoryId: "repository-uuid", pullRequestNumber: 42 },
      select: { fingerprint: true }
    });
    expect(detail?.reviewFindings[0]?.lifecycle).toBe("dismissed");
  });

  it("prioritizes real discovered test paths over unverified AI suggestions", async () => {
    const db = createDashboardDbMock();
    const prior = createAnalysis();
    (db.analysisRun.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      createAnalysis({
        reportJson: {
          ...prior.reportJson,
          existingTestPaths: ["src/payment.routes.test.ts"]
        }
      })
    );
    const detail = await getDashboardAnalysisDetail("analysis-uuid", db);
    expect(detail?.testRecommendations).toEqual([{
      id: "existing-test-0",
      testPath: "src/payment.routes.test.ts",
      reason: "File found in the reviewed checkout; relevance inferred from filename/path.",
      confidence: "existing file"
    }]);
  });

  it("counts only the latest completed review per PR for risk distribution", async () => {
    const db = createDashboardDbMock();
    (db.analysisRun.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { riskLevel: RiskLevel.HIGH },
      { riskLevel: RiskLevel.LOW }
    ]);
    const overview = await getDashboardOverview(db);
    expect(overview.riskCounts).toEqual({
      LOW: 1,
      MEDIUM: 0,
      HIGH: 1,
      CRITICAL: 0
    });
    expect(db.analysisRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        distinct: ["pullRequestId"],
        where: expect.objectContaining({
          status: AnalysisStatus.COMPLETED
        })
      })
    );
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
