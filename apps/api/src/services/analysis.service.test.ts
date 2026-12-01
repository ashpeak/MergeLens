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
  previousReviewFindings?: Array<{ fingerprint: string }>;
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
      },
      reviewFinding: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
        findMany: vi
          .fn()
          .mockResolvedValue(overrides.previousReviewFindings ?? [])
      }
    } as unknown as AnalysisPersistence,
    runningAnalysisRun,
    updatedAnalysisRun
  };
}

describe("analysis service", () => {
  it("skips queued work after the repository has been removed or suspended", async () => {
    const { db } = createDbMock({
      repositoryRecord: { ...repository, isActive: false }
    });
    const executor = vi.fn();
    const commentPoster = vi.fn();
    const result = await processPrAnalysisJob({ payload, db, executor, commentPoster });
    expect(result).toEqual({
      status: "skipped",
      analysisRunId: "analysis-run-uuid",
      reason: "repository_inactive_before_analysis"
    });
    expect(executor).not.toHaveBeenCalled();
    expect(commentPoster).not.toHaveBeenCalled();
  });

  it("skips superseded queued work before checking out the old commit", async () => {
    const { db } = createDbMock({
      pullRequestRecord: { ...pullRequest, headSha: "more-recent-sha" }
    });
    const executor = vi.fn();
    const result = await processPrAnalysisJob({ payload, db, executor });
    expect(result).toMatchObject({
      status: "skipped",
      reason: "pull_request_not_current_before_analysis"
    });
    expect(executor).not.toHaveBeenCalled();
  });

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
          riskScore: 65,
          riskLevel: RiskLevel.HIGH,
          reportJson: expect.objectContaining({
            risk: expect.objectContaining({
              score: 65,
              level: RiskLevel.HIGH
            }),
            report: expect.objectContaining({
              summary: "Payment and migration risk detected.",
              riskLevel: "Critical"
            }),
            reviewCoverage: expect.objectContaining({
              selectedFiles: 2,
              filesWithoutPatch: 1,
              modelDiffSnippets: 1,
              partial: true
            }),
            existingTestPaths: [],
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
          score: 65,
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
        riskScore: 45,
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

  it("refuses to publish when a newer PR commit supersedes this analysis", async () => {
    const { db } = createDbMock();
    const findPullRequest = db.pullRequest.findUnique as ReturnType<typeof vi.fn>;
    findPullRequest
      .mockResolvedValueOnce(pullRequest)
      .mockResolvedValueOnce({ ...pullRequest, headSha: "new-commit-sha" });
    const commentPoster = vi.fn();
    const reportGenerator = vi.fn().mockResolvedValue({
      provider: "mock",
      isFallback: false,
      report: {
        summary: "Analyzed older commit.",
        riskLevel: "Low",
        mainRisks: [],
        affectedModules: [],
        suggestedTests: [],
        reviewerChecklist: [],
        possibleBreakingChanges: [],
        suggestedImprovements: [],
        finalRecommendation: "Review normally."
      }
    });
    const result = await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        fileChanges: [{
          path: "src/server.ts",
          status: "modified",
          additions: 2,
          deletions: 1,
          totalChanges: 3,
          isTestFile: false,
          isConfigFile: false,
          isMigrationFile: false,
          isDependencyFile: false,
          riskTags: ["api-route"]
        }]
      }),
      reportGenerator,
      commentPoster
    });
    expect(result).toEqual({
      status: "skipped",
      analysisRunId: "analysis-run-uuid",
      reason: "pr_head_changed_before_publication"
    });
    expect(commentPoster).not.toHaveBeenCalled();
  });

  it("persists and posts only source-anchored AI findings, not invented lines", async () => {
    const { db } = createDbMock();
    const candidate = {
      title: "A null user throws",
      category: "correctness",
      severity: "high",
      path: "src/handler.ts",
      line: 2,
      evidence: "return user.name.toUpperCase();",
      problem: "A null user triggers a runtime exception.",
      impact: "The handler can crash.",
      recommendation: "Validate user before dereferencing it.",
      confidence: 0.95
    };
    const reportGenerator = vi.fn().mockResolvedValue({
      provider: "vertex",
      isFallback: false,
      report: {
        summary: "Review the changed handler.",
        riskLevel: "Medium",
        mainRisks: [],
        affectedModules: ["handler"],
        suggestedTests: [],
        reviewerChecklist: [],
        possibleBreakingChanges: [],
        suggestedImprovements: [],
        finalRecommendation: "Review carefully."
      },
      specialistReviewPasses: [{
        pass: "correctness",
        summary: "Found a likely null dereference.",
        findings: [],
        confidence: "high",
        recommendation: "Validate user.",
        candidateFindings: [
          candidate,
          { ...candidate, line: 50, title: "Hallucinated location" }
        ]
      }]
    });
    const commentPoster = vi.fn().mockResolvedValue({
      action: "created",
      commentId: "posted-comment"
    });

    await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        reviewConfig: {
          pathFilters: [],
          pathInstructions: [{
            path: "src/**/*.ts",
            instructions: "Do not change the public response contract."
          }]
        },
        fileChanges: [{
          path: "src/handler.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          totalChanges: 2,
          patch: [
            "@@ -1,3 +1,3 @@",
            " function handle(user) {",
            "-  return user.name;",
            "+  return user.name.toUpperCase();",
            " }"
          ].join("\n"),
          isTestFile: false,
          isConfigFile: false,
          isMigrationFile: false,
          isDependencyFile: false,
          riskTags: []
        }]
      }),
      reportGenerator,
      commentPoster
    });

    expect(db.reviewFinding?.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        path: "src/handler.ts",
        line: 2,
        source: "ai-line-validated",
        code: "AI_LINE_VALIDATED_ISSUE",
        suggestedPatch: undefined
      })]
    });
    expect(commentPoster).toHaveBeenCalledWith(expect.objectContaining({
      evidenceFindings: [expect.objectContaining({
        source: "ai-line-validated",
        line: 2,
        reviewInstructions: ["Do not change the public response contract."],
        agentPrompt: expect.stringContaining("Do not change the public response contract.")
      })],
      inlineEvidenceFindings: [expect.objectContaining({
        line: 2
      })]
    }));
  });

  it("persists evidence-backed review findings as first-class rows", async () => {
    const { db } = createDbMock();
    const reportGenerator = vi.fn().mockResolvedValue({
      provider: "mock",
      isFallback: false,
      report: {
        summary: "Concrete issue found.",
        riskLevel: "Medium",
        mainRisks: ["1 high evidence-backed code finding detected."],
        affectedModules: ["pages"],
        suggestedTests: ["client/src/pages/Chat.test.tsx"],
        reviewerChecklist: ["Review the inline finding."],
        possibleBreakingChanges: ["Chat page may crash."],
        suggestedImprovements: ["Keep state values within declared types."],
        finalRecommendation: "Fix the finding before merge."
      }
    });

    await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        fileChanges: [
          {
            path: "client/src/pages/Chat.tsx",
            status: "modified",
            additions: 1,
            deletions: 1,
            totalChanges: 2,
            isTestFile: false,
            isConfigFile: false,
            isMigrationFile: false,
            isDependencyFile: false,
            riskTags: []
          }
        ],
        evidenceFindings: [
          {
            code: "NULL_STATE_ASSIGNMENT",
            severity: "high",
            category: "correctness",
            title: "State setter assigns null through an any cast",
            description: "Changed React code assigns null through an any cast.",
            impact: "Render paths can crash when they receive null state.",
            path: "client/src/pages/Chat.tsx",
            line: 72,
            evidence: "setMessages(null as any);",
            recommendation: "Reset state to a valid value instead of null.",
            agentPrompt: "Fix the null state assignment.",
            fingerprint: "null-state-assignment:client/src/pages/chat.tsx:72",
            confidence: 0.9
          }
        ]
      }),
      reportGenerator
    });

    expect(db.reviewFinding?.deleteMany).toHaveBeenCalledWith({
      where: {
        analysisRunId: "analysis-run-uuid"
      }
    });
    expect(db.reviewFinding?.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          analysisRunId: "analysis-run-uuid",
          code: "NULL_STATE_ASSIGNMENT",
          severity: "high",
          category: "correctness",
          path: "client/src/pages/Chat.tsx",
          line: 72,
          fingerprint: "null-state-assignment:client/src/pages/chat.tsx:72"
        })
      ]
    });
  });

  it("does not repost a maintainer-dismissed fingerprint, while retaining the audit evidence", async () => {
    const { db } = createDbMock();
    const fingerprint = "null-state-assignment:client/src/pages/chat.tsx:72";
    const findDismissals = vi.fn().mockResolvedValue([{ fingerprint }]);
    Object.assign(db, {
      reviewFindingDismissal: { findMany: findDismissals }
    });
    const commentPoster = vi.fn().mockResolvedValue({
      action: "created",
      commentId: "existing-summary"
    });
    const reportGenerator = vi.fn().mockResolvedValue({
      provider: "mock",
      isFallback: false,
      report: {
        summary: "Observed possible regression.",
        riskLevel: "Medium",
        mainRisks: [],
        affectedModules: [],
        suggestedTests: [],
        reviewerChecklist: [],
        possibleBreakingChanges: [],
        suggestedImprovements: [],
        finalRecommendation: "Review before merge."
      }
    });
    await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        fileChanges: [{
          path: "client/src/pages/Chat.tsx",
          status: "modified",
          additions: 1,
          deletions: 0,
          totalChanges: 1,
          isTestFile: false,
          isConfigFile: false,
          isMigrationFile: false,
          isDependencyFile: false,
          riskTags: []
        }],
        evidenceFindings: [{
          code: "NULL_STATE_ASSIGNMENT",
          severity: "high",
          category: "correctness",
          title: "Null state assignment",
          description: "A state setter receives null.",
          impact: "Rendering could crash.",
          path: "client/src/pages/Chat.tsx",
          line: 72,
          evidence: "setMessages(null as any);",
          recommendation: "Use an appropriate state value.",
          agentPrompt: "Investigate the change.",
          fingerprint,
          confidence: 0.9
        }]
      }),
      reportGenerator,
      commentPoster
    });
    expect(findDismissals).toHaveBeenCalledWith({
      where: { repositoryId: "repository-uuid", pullRequestNumber: 42 },
      select: { fingerprint: true }
    });
    expect(db.reviewFinding?.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ fingerprint })]
    });
    expect(commentPoster).toHaveBeenCalledWith(expect.objectContaining({
      evidenceFindings: [],
      inlineEvidenceFindings: []
    }));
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

  it("keeps repeated findings in the summary but suppresses duplicate inline comments", async () => {
    const { db } = createDbMock({
      previousReviewFindings: [
        {
          fingerprint: "null-state-assignment:client/src/pages/chat.tsx:72"
        }
      ]
    });
    const reportGenerator = vi.fn().mockResolvedValue({
      provider: "mock",
      isFallback: false,
      report: {
        summary: "Concrete issue found.",
        riskLevel: "Medium",
        mainRisks: ["1 high evidence-backed code finding detected."],
        affectedModules: ["pages"],
        suggestedTests: ["client/src/pages/Chat.test.tsx"],
        reviewerChecklist: ["Review the inline finding."],
        possibleBreakingChanges: ["Chat page may crash."],
        suggestedImprovements: ["Keep state values within declared types."],
        finalRecommendation: "Fix the finding before merge."
      }
    });
    const commentPoster = vi.fn().mockResolvedValue({
      action: "created",
      commentId: "98765"
    });
    const evidenceFinding = {
      code: "NULL_STATE_ASSIGNMENT",
      severity: "high",
      category: "correctness",
      title: "State setter assigns null through an any cast",
      description: "Changed React code assigns null through an any cast.",
      impact: "Render paths can crash when they receive null state.",
      path: "client/src/pages/Chat.tsx",
      line: 72,
      evidence: "setMessages(null as any);",
      recommendation: "Reset state to a valid value instead of null.",
      agentPrompt: "Fix the null state assignment.",
      fingerprint: "null-state-assignment:client/src/pages/chat.tsx:72",
      confidence: 0.9
    };

    await processPrAnalysisJob({
      payload,
      db,
      executor: vi.fn().mockResolvedValue({
        status: "completed",
        fileChanges: [
          {
            path: "client/src/pages/Chat.tsx",
            status: "modified",
            additions: 1,
            deletions: 1,
            totalChanges: 2,
            isTestFile: false,
            isConfigFile: false,
            isMigrationFile: false,
            isDependencyFile: false,
            riskTags: []
          }
        ],
        evidenceFindings: [evidenceFinding]
      }),
      reportGenerator,
      commentPoster
    });

    expect(commentPoster).toHaveBeenCalledWith(
      expect.objectContaining({
        evidenceFindings: [evidenceFinding],
        inlineEvidenceFindings: []
      })
    );
    expect(db.reviewFinding?.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          analysisRun: expect.objectContaining({
            status: AnalysisStatus.COMPLETED,
            githubCommentId: { not: null }
          })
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
