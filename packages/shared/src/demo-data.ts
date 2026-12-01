import type {
  DashboardAnalysisDetailDto,
  DashboardHomeDto
} from "./index.ts";

export const demoAnalysisId = "demo-analysis-checkout-risk";

export const demoDashboardHome: DashboardHomeDto = {
  demo: true,
  overview: {
    repositoryCount: 1,
    openPullRequestCount: 3,
    analysisCount: 4,
    completedAnalysisCount: 3,
    failedAnalysisCount: 1,
    riskCounts: {
      LOW: 1,
      MEDIUM: 1,
      HIGH: 1,
      CRITICAL: 1
    }
  },
  repositories: [
    {
      id: "demo-repository-checkout-service",
      githubRepositoryId: "987654",
      owner: "acme",
      name: "checkout-service",
      fullName: "acme/checkout-service",
      defaultBranch: "main",
      isActive: true,
      pullRequestCount: 3,
      latestAnalysis: {
        id: demoAnalysisId,
        status: "COMPLETED",
        headSha: "demo-head-sha",
        riskScore: 72,
        riskLevel: "HIGH",
        githubCommentId: "demo-comment-1",
        completedAt: "2026-07-10T09:30:00.000Z",
        createdAt: "2026-07-10T09:29:00.000Z"
      },
      updatedAt: "2026-07-10T09:30:00.000Z"
    }
  ],
  pullRequests: [
    {
      id: "demo-pr-42",
      repositoryId: "demo-repository-checkout-service",
      repositoryFullName: "acme/checkout-service",
      number: 42,
      title: "Update checkout payment validation",
      authorLogin: "developer",
      baseBranch: "main",
      headBranch: "checkout-validation",
      headSha: "demo-head-sha",
      state: "open",
      isDraft: false,
      latestAnalysis: {
        id: demoAnalysisId,
        status: "COMPLETED",
        headSha: "demo-head-sha",
        riskScore: 72,
        riskLevel: "HIGH",
        githubCommentId: "demo-comment-1",
        completedAt: "2026-07-10T09:30:00.000Z",
        createdAt: "2026-07-10T09:29:00.000Z"
      },
      updatedAt: "2026-07-10T09:30:00.000Z"
    },
    {
      id: "demo-pr-41",
      repositoryId: "demo-repository-checkout-service",
      repositoryFullName: "acme/checkout-service",
      number: 41,
      title: "Add order receipt copy",
      authorLogin: "designer",
      baseBranch: "main",
      headBranch: "receipt-copy",
      headSha: "demo-low-sha",
      state: "open",
      isDraft: false,
      latestAnalysis: {
        id: "demo-analysis-receipt-copy",
        status: "COMPLETED",
        headSha: "demo-low-sha",
        riskScore: 18,
        riskLevel: "LOW",
        githubCommentId: "demo-comment-2",
        completedAt: "2026-07-10T08:30:00.000Z",
        createdAt: "2026-07-10T08:29:00.000Z"
      },
      updatedAt: "2026-07-10T08:30:00.000Z"
    }
  ],
  analyses: [
    {
      id: demoAnalysisId,
      status: "COMPLETED",
      headSha: "demo-head-sha",
      riskScore: 72,
      riskLevel: "HIGH",
      githubCommentId: "demo-comment-1",
      completedAt: "2026-07-10T09:30:00.000Z",
      createdAt: "2026-07-10T09:29:00.000Z",
      repositoryFullName: "acme/checkout-service",
      pullRequestId: "demo-pr-42",
      pullRequestNumber: 42,
      pullRequestTitle: "Update checkout payment validation",
      authorLogin: "developer"
    }
  ]
};

const demoAnalysisSummary = demoDashboardHome.analyses[0]!;

export const demoAnalysisDetail: DashboardAnalysisDetailDto = {
  ...demoAnalysisSummary,
  baseSha: "demo-base-sha",
  startedAt: "2026-07-10T09:29:00.000Z",
  failedAt: null,
  errorMessage: null,
  reportJson: {
    demo: true
  },
  report: {
    summary:
      "This PR updates checkout payment validation and touches API route behavior. The deterministic risk engine found payment and API-route risk signals without enough targeted test evidence.",
    riskLevel: "High",
    mainRisks: [
      "Payment-related files were changed.",
      "Public API route files were changed.",
      "No test files were updated for production changes."
    ],
    affectedModules: ["routes", "payment"],
    suggestedTests: [
      "payment.routes.test.ts",
      "checkout-flow.e2e.ts",
      "payment-validation.integration.test.ts"
    ],
    reviewerChecklist: [
      "Verify checkout failures return the expected API shape.",
      "Confirm payment validation handles retry and declined-card paths.",
      "Run checkout and payment regression tests before merge."
    ],
    possibleBreakingChanges: [
      "Checkout clients may receive different payment validation errors.",
      "Payment authorization failures may be handled differently."
    ],
    suggestedImprovements: [
      "Add integration coverage for declined-card and retry flows.",
      "Keep API response changes documented in the PR description."
    ],
    finalRecommendation:
      "Merge only after payment integration tests and checkout E2E tests pass."
  },
  fileChanges: [
    {
      id: "demo-file-1",
      path: "apps/api/src/routes/payment.routes.ts",
      previousPath: null,
      status: "MODIFIED",
      additions: 120,
      deletions: 42,
      totalChanges: 162,
      isTestFile: false,
      isConfigFile: false,
      isMigrationFile: false,
      isDependencyFile: false,
      riskTags: ["api-route", "payment"]
    },
    {
      id: "demo-file-2",
      path: "apps/api/src/services/payment.service.ts",
      previousPath: null,
      status: "MODIFIED",
      additions: 80,
      deletions: 31,
      totalChanges: 111,
      isTestFile: false,
      isConfigFile: false,
      isMigrationFile: false,
      isDependencyFile: false,
      riskTags: ["payment", "core-service"]
    }
  ],
  riskFindings: [
    {
      id: "demo-risk-1",
      code: "PAYMENT_CHANGED",
      severity: "HIGH",
      message: "Payment-related files were changed.",
      metadata: {
        points: 25
      }
    },
    {
      id: "demo-risk-2",
      code: "API_ROUTE_CHANGED",
      severity: "HIGH",
      message: "Public API route files were changed.",
      metadata: {
        points: 20
      }
    },
    {
      id: "demo-risk-3",
      code: "NO_TESTS_CHANGED",
      severity: "HIGH",
      message: "No test files were updated for production changes.",
      metadata: {
        points: 20
      }
    }
  ],
  reviewFindings: [
    {
      id: "demo-review-1",
      code: "API_RESPONSE_CONTRACT_CHANGE",
      severity: "high",
      category: "api-contract",
      title: "API response shape changed",
      description:
        "Changed code replaces an existing checkout error response with a new object shape.",
      impact:
        "Checkout clients may fail if they still parse the previous response fields.",
      path: "apps/api/src/routes/payment.routes.ts",
      line: 84,
      evidence: "return res.json({ errorCode, paymentStatus });",
      recommendation:
        "Keep the existing response shape or update every caller and test that parses this endpoint.",
      suggestedPatch: null,
      agentPrompt:
        "Fix this MergeLens PR finding.\n\nFile: apps/api/src/routes/payment.routes.ts\nLine: 84\nIssue: API response shape changed\n\nKeep the existing response shape or update every caller and test that parses this endpoint.",
      fingerprint:
        "api_response_contract_change:apps/api/src/routes/payment.routes.ts:84",
      confidence: 0.86,
      source: "deterministic"
    }
  ],
  testRecommendations: []
};

export function getDemoDashboardHome() {
  return demoDashboardHome;
}

export function getDemoAnalysisDetail(analysisId: string) {
  return analysisId === demoAnalysisId ? demoAnalysisDetail : null;
}
