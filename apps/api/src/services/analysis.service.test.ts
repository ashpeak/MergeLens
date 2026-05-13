import { describe, expect, it, vi } from "vitest";

import type {
  AnalysisRun,
  PullRequest,
  Repository
} from "../generated/prisma/client.js";
import { AnalysisStatus, RiskLevel } from "../generated/prisma/enums.js";
import type { PrAnalysisJobPayload } from "../queues/analysis.types.js";
import {
  processPrAnalysisJob,
  type AnalysisPersistence
} from "./analysis.service.js";

const payload: PrAnalysisJobPayload = {
  installationId: 123456,
  repositoryId: "repository-uuid",
  owner: "acme",
  repo: "checkout-service",
  pullRequestNumber: 42,
  headSha: "head-sha",
  baseSha: "base-sha",
  deliveryId: "delivery-1"
};

const repository = {
  id: "repository-uuid",
  githubRepositoryId: BigInt(987654),
  installationId: "installation-uuid",
  owner: "acme",
  name: "checkout-service",
  fullName: "acme/checkout-service",
  defaultBranch: "main",
  isActive: true,
  createdAt: new Date(),
  updatedAt: new Date()
} satisfies Repository;

const pullRequest = {
  id: "pull-request-uuid",
  repositoryId: "repository-uuid",
  number: 42,
  title: "Update checkout validation",
  body: "Adds payment validation rules",
  authorLogin: "developer",
  baseBranch: "main",
  headBranch: "checkout-validation",
  baseSha: "base-sha",
  headSha: "head-sha",
  state: "open",
  isDraft: false,
  openedAt: new Date(),
  closedAt: null,
  mergedAt: null,
  githubUpdatedAt: new Date(),
  createdAt: new Date(),
  updatedAt: new Date()
} satisfies PullRequest;

function createAnalysisRun(
  overrides: Partial<AnalysisRun> = {}
): AnalysisRun {
  return {
    id: "analysis-run-uuid",
    pullRequestId: "pull-request-uuid",
    status: AnalysisStatus.RUNNING,
    headSha: "head-sha",
    baseSha: "base-sha",
    riskScore: null,
    riskLevel: null,
    reportJson: null,
    githubCommentId: null,
    errorMessage: null,
    startedAt: new Date(),
    completedAt: null,
    failedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  };
}

function createDbMock(overrides: {
  existingAnalysisRun?: AnalysisRun | null;
  repositoryRecord?: Repository | null;
  pullRequestRecord?: PullRequest | null;
} = {}) {
  const runningAnalysisRun = createAnalysisRun();
  const updatedAnalysisRun = createAnalysisRun({
    status: AnalysisStatus.SKIPPED,
    errorMessage: "PR analysis pipeline modules are not implemented yet.",
    completedAt: new Date()
  });

  return {
    db: {
      repository: {
        findUnique: vi
          .fn()
          .mockResolvedValue(overrides.repositoryRecord ?? repository)
      },
      pullRequest: {
        findUnique: vi
          .fn()
          .mockResolvedValue(overrides.pullRequestRecord ?? pullRequest)
      },
      analysisRun: {
        findUnique: vi
          .fn()
          .mockResolvedValue(overrides.existingAnalysisRun ?? null),
        upsert: vi.fn().mockResolvedValue(runningAnalysisRun),
        update: vi.fn().mockResolvedValue(updatedAnalysisRun)
      },
      fileChange: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 })
      },
      riskFinding: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 })
      }
    } as unknown as AnalysisPersistence,
    runningAnalysisRun,
    updatedAnalysisRun
  };
}

describe("analysis service", () => {
  it("creates an analysis run and marks it skipped until the pipeline is implemented", async () => {
    const { db } = createDbMock();

    const result = await processPrAnalysisJob({
      payload,
      db
    });

    expect(result).toEqual({
      status: "skipped",
      analysisRunId: "analysis-run-uuid",
      reason: "PR analysis pipeline modules are not implemented yet."
    });
    expect(db.analysisRun.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: AnalysisStatus.RUNNING,
          headSha: "head-sha",
          baseSha: "base-sha"
        })
      })
    );
    expect(db.analysisRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AnalysisStatus.SKIPPED,
          errorMessage: "PR analysis pipeline modules are not implemented yet."
        })
      })
    );
  });

  it("replaces persisted file changes when an executor returns parsed diff output", async () => {
    const { db } = createDbMock();
    const reportGenerator = vi.fn().mockResolvedValue({
      provider: "mock",
      isFallback: false,
      report: {
        summary: "Payment and migration risk detected.",
        riskLevel: "Critical",
        mainRisks: ["Payment-related files were changed."],
        affectedModules: ["routes", "prisma"],
        suggestedTests: ["payment.routes.test.ts"],
        reviewerChecklist: ["Review payment route behavior."],
        possibleBreakingChanges: ["Checkout payments may fail."],
        suggestedImprovements: ["Add regression tests."],
        finalRecommendation: "Review carefully before merge."
      }
    });

    await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        fileChanges: [
          {
            path: "apps/api/src/routes/payment.routes.ts",
            status: "modified",
            additions: 12,
            deletions: 4,
            totalChanges: 16,
            patch: "@@ -1,3 +1,4 @@",
            isTestFile: false,
            isConfigFile: false,
            isMigrationFile: false,
            isDependencyFile: false,
            riskTags: ["api-route", "payment"]
          },
          {
            path: "apps/api/prisma/migrations/add_users/migration.sql",
            previousPath: "apps/api/prisma/migrations/old/migration.sql",
            status: "renamed",
            additions: 8,
            deletions: 2,
            totalChanges: 10,
            isTestFile: false,
            isConfigFile: false,
            isMigrationFile: true,
            isDependencyFile: false,
            riskTags: ["database", "migration"]
          }
        ]
      }),
      reportGenerator
    });

    expect(db.fileChange?.deleteMany).toHaveBeenCalledWith({
      where: {
        analysisRunId: "analysis-run-uuid"
      }
    });
    expect(db.fileChange?.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          analysisRunId: "analysis-run-uuid",
          path: "apps/api/src/routes/payment.routes.ts",
          status: "MODIFIED",
          riskTags: ["api-route", "payment"]
        }),
        expect.objectContaining({
          analysisRunId: "analysis-run-uuid",
          path: "apps/api/prisma/migrations/add_users/migration.sql",
          previousPath: "apps/api/prisma/migrations/old/migration.sql",
          status: "RENAMED",
          isMigrationFile: true
        })
      ]
    });
    expect(db.riskFinding?.deleteMany).toHaveBeenCalledWith({
      where: {
        analysisRunId: "analysis-run-uuid"
      }
    });
    expect(db.riskFinding?.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          analysisRunId: "analysis-run-uuid",
          code: "PAYMENT_CHANGED",
          severity: "HIGH",
          message: "Payment-related files were changed.",
          metadata: expect.objectContaining({
            points: 25
          })
        }),
        expect.objectContaining({
          analysisRunId: "analysis-run-uuid",
          code: "MIGRATION_CHANGED",
          severity: "HIGH"
        }),
        expect.objectContaining({
          analysisRunId: "analysis-run-uuid",
          code: "API_ROUTE_CHANGED",
          severity: "MEDIUM"
        }),
        expect.objectContaining({
          analysisRunId: "analysis-run-uuid",
          code: "NO_TESTS_CHANGED",
          severity: "MEDIUM"
        })
      ]
    });
    expect(db.analysisRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          riskScore: 67,
          riskLevel: RiskLevel.HIGH,
          reportJson: expect.objectContaining({
            risk: expect.objectContaining({
              score: 67,
              level: RiskLevel.HIGH
            }),
            report: expect.objectContaining({
              summary: "Payment and migration risk detected.",
              riskLevel: "Critical"
            }),
            ai: {
              provider: "mock",
              isFallback: false
            }
          })
        })
      })
    );
    expect(reportGenerator).toHaveBeenCalledWith(
      expect.objectContaining({
        repository: expect.objectContaining({
          fullName: "acme/checkout-service"
        }),
        pullRequest: expect.objectContaining({
          title: "Update checkout validation"
        }),
        risk: expect.objectContaining({
          score: 67,
          level: "High"
        })
      })
    );
  });

  it("posts the generated report to GitHub and stores the comment ID", async () => {
    const { db } = createDbMock();
    const reportGenerator = vi.fn().mockResolvedValue({
      provider: "mock",
      isFallback: false,
      report: {
        summary: "Payment route risk detected.",
        riskLevel: "High",
        mainRisks: ["Payment-related files were changed."],
        affectedModules: ["routes"],
        suggestedTests: ["payment.routes.test.ts"],
        reviewerChecklist: ["Review payment behavior."],
        possibleBreakingChanges: ["Checkout may fail."],
        suggestedImprovements: ["Add regression tests."],
        finalRecommendation: "Review carefully before merge."
      }
    });
    const commentPoster = vi.fn().mockResolvedValue({
      action: "created",
      commentId: "98765"
    });

    const result = await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        fileChanges: [
          {
            path: "apps/api/src/routes/payment.routes.ts",
            status: "modified",
            additions: 10,
            deletions: 2,
            totalChanges: 12,
            isTestFile: false,
            isConfigFile: false,
            isMigrationFile: false,
            isDependencyFile: false,
            riskTags: ["api-route", "payment"]
          }
        ]
      }),
      reportGenerator,
      commentPoster
    });

    expect(result).toEqual({
      status: "completed",
      analysisRunId: "analysis-run-uuid"
    });
    expect(commentPoster).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "checkout-service",
        repositoryId: "repository-uuid",
        pullRequestNumber: 42,
        headSha: "head-sha",
        riskScore: 47,
        riskLevel: RiskLevel.MEDIUM,
        report: expect.objectContaining({
          summary: "Payment route risk detected."
        })
      })
    );
    expect(db.analysisRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AnalysisStatus.COMPLETED,
          githubCommentId: "98765",
          errorMessage: null
        })
      })
    );
  });

  it("marks the run comment_failed when GitHub comment posting fails after report persistence", async () => {
    const { db } = createDbMock();
    const reportGenerator = vi.fn().mockResolvedValue({
      provider: "mock",
      isFallback: false,
      report: {
        summary: "Payment route risk detected.",
        riskLevel: "High",
        mainRisks: ["Payment-related files were changed."],
        affectedModules: ["routes"],
        suggestedTests: ["payment.routes.test.ts"],
        reviewerChecklist: ["Review payment behavior."],
        possibleBreakingChanges: ["Checkout may fail."],
        suggestedImprovements: ["Add regression tests."],
        finalRecommendation: "Review carefully before merge."
      }
    });
    const commentPoster = vi
      .fn()
      .mockRejectedValue(new Error("GitHub permission denied"));

    const result = await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        fileChanges: [
          {
            path: "apps/api/src/routes/payment.routes.ts",
            status: "modified",
            additions: 10,
            deletions: 2,
            totalChanges: 12,
            isTestFile: false,
            isConfigFile: false,
            isMigrationFile: false,
            isDependencyFile: false,
            riskTags: ["api-route", "payment"]
          }
        ]
      }),
      reportGenerator,
      commentPoster
    });

    expect(result).toEqual({
      status: "comment_failed",
      analysisRunId: "analysis-run-uuid",
      reason: "GitHub permission denied"
    });
    expect(db.analysisRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AnalysisStatus.COMMENT_FAILED,
          errorMessage: "GitHub permission denied"
        })
      })
    );
  });

  it("does not rerun completed analysis for the same PR head SHA", async () => {
    const completedAnalysisRun = createAnalysisRun({
      status: AnalysisStatus.COMPLETED,
      completedAt: new Date()
    });
    const { db } = createDbMock({
      existingAnalysisRun: completedAnalysisRun
    });
    const executor = vi.fn();

    const result = await processPrAnalysisJob({
      payload,
      db,
      executor
    });

    expect(result).toEqual({
      status: "already_completed",
      analysisRunId: "analysis-run-uuid"
    });
    expect(executor).not.toHaveBeenCalled();
    expect(db.analysisRun.upsert).not.toHaveBeenCalled();
  });

  it("reruns completed analysis for the same PR head SHA when forced", async () => {
    const completedAnalysisRun = createAnalysisRun({
      status: AnalysisStatus.COMPLETED,
      completedAt: new Date()
    });
    const { db } = createDbMock({
      existingAnalysisRun: completedAnalysisRun
    });
    const executor = vi.fn().mockResolvedValue({
      status: "completed",
      riskScore: 42,
      riskLevel: RiskLevel.MEDIUM,
      reportJson: {
        summary: "Forced rerun completed."
      },
      githubCommentId: "rerun-comment-id"
    });

    const result = await processPrAnalysisJob({
      payload: {
        ...payload,
        force: true,
        requestedBy: "developer",
        requestedByCommentId: "555"
      },
      db,
      executor
    });

    expect(result).toEqual({
      status: "completed",
      analysisRunId: "analysis-run-uuid"
    });
    expect(executor).toHaveBeenCalledOnce();
    expect(db.analysisRun.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          status: AnalysisStatus.RUNNING,
          riskScore: null,
          riskLevel: null,
          githubCommentId: null,
          errorMessage: null,
          completedAt: null,
          failedAt: null
        })
      })
    );
  });

  it("marks analysis failed and rethrows when the pipeline fails", async () => {
    const { db } = createDbMock();
    const pipelineError = new Error("GitHub diff fetch failed");

    await expect(
      processPrAnalysisJob({
        payload,
        db,
        executor: vi.fn().mockRejectedValue(pipelineError)
      })
    ).rejects.toThrow("GitHub diff fetch failed");

    expect(db.analysisRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AnalysisStatus.FAILED,
          errorMessage: "GitHub diff fetch failed"
        })
      })
    );
  });

  it("persists completed analysis output when the executor succeeds", async () => {
    const { db } = createDbMock();
    const completedAnalysisRun = createAnalysisRun({
      status: AnalysisStatus.COMPLETED,
      riskScore: 82,
      riskLevel: RiskLevel.HIGH,
      completedAt: new Date()
    });
    vi.mocked(db.analysisRun.update).mockResolvedValue(completedAnalysisRun);

    const result = await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        riskScore: 82,
        riskLevel: RiskLevel.HIGH,
        reportJson: {
          summary: "High risk PR"
        },
        githubCommentId: "12345"
      })
    });

    expect(result).toEqual({
      status: "completed",
      analysisRunId: "analysis-run-uuid"
    });
    expect(db.analysisRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AnalysisStatus.COMPLETED,
          riskScore: 82,
          riskLevel: RiskLevel.HIGH,
          githubCommentId: "12345"
        })
      })
    );
  });
});
