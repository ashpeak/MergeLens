export const MERGELENS_APP_NAME = "MergeLens";

export type DashboardAnalysisStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "COMMENT_FAILED"
  | "SKIPPED";

export type DashboardRiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type DashboardReport = {
  summary: string;
  riskLevel: "Low" | "Medium" | "High" | "Critical";
  mainRisks: string[];
  affectedModules: string[];
  suggestedTests: string[];
  reviewerChecklist: string[];
  possibleBreakingChanges: string[];
  suggestedImprovements: string[];
  finalRecommendation: string;
};

export type DashboardOverviewDto = {
  repositoryCount: number;
  openPullRequestCount: number;
  analysisCount: number;
  completedAnalysisCount: number;
  failedAnalysisCount: number;
  riskCounts: Record<DashboardRiskLevel, number>;
};

export type DashboardRepositoryDto = {
  id: string;
  githubRepositoryId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string | null;
  isActive: boolean;
  pullRequestCount: number;
  latestAnalysis: DashboardAnalysisSummaryDto | null;
  updatedAt: string;
};

export type DashboardPullRequestDto = {
  id: string;
  repositoryId: string;
  repositoryFullName: string;
  number: number;
  title: string;
  authorLogin: string;
  baseBranch: string;
  headBranch: string;
  headSha: string;
  state: string;
  isDraft: boolean;
  latestAnalysis: DashboardAnalysisSummaryDto | null;
  updatedAt: string;
};

export type DashboardAnalysisSummaryDto = {
  id: string;
  status: DashboardAnalysisStatus;
  headSha: string;
  riskScore: number | null;
  riskLevel: DashboardRiskLevel | null;
  githubCommentId: string | null;
  completedAt: string | null;
  createdAt: string;
};

export type DashboardAnalysisListItemDto = DashboardAnalysisSummaryDto & {
  repositoryFullName: string;
  pullRequestId: string;
  pullRequestNumber: number;
  pullRequestTitle: string;
  authorLogin: string;
};

export type DashboardFileChangeDto = {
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
  riskTags: string[];
};

export type DashboardRiskFindingDto = {
  id: string;
  code: string;
  severity: string;
  message: string;
  metadata: unknown;
};

export type DashboardReviewFindingDto = {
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
  lifecycle?: "new" | "existing" | "dismissed";
};

export type DashboardResolvedFindingDto = {
  fingerprint: string;
  title: string;
  path: string;
  lastKnownLine: number;
  severity: string;
};

export type DashboardTestRecommendationDto = {
  id: string;
  testPath: string;
  reason: string;
  confidence: string;
};

export type DashboardReviewCoverageDto = {
  selectedFiles: number;
  filesWithPatch: number;
  filesWithoutPatch: number;
  modelDiffSnippets: number;
  specialistPassesCompleted: number;
  aiFallback: boolean;
  partial: boolean;
};

export type DashboardAnalysisDetailDto = DashboardAnalysisListItemDto & {
  baseSha: string | null;
  report: DashboardReport | null;
  reportJson: unknown;
  errorMessage: string | null;
  startedAt: string | null;
  failedAt: string | null;
  fileChanges: DashboardFileChangeDto[];
  riskFindings: DashboardRiskFindingDto[];
  reviewFindings: DashboardReviewFindingDto[];
  resolvedFindings?: DashboardResolvedFindingDto[];
  testRecommendations: DashboardTestRecommendationDto[];
  reviewCoverage?: DashboardReviewCoverageDto | null;
};

export type DashboardHomeDto = {
  overview: DashboardOverviewDto;
  repositories: DashboardRepositoryDto[];
  pullRequests: DashboardPullRequestDto[];
  analyses: DashboardAnalysisListItemDto[];
  demo: boolean;
};

// Only synthetic public-demo data. Never substitute fixtures for an
// authenticated user's repository or review results.
export {
  demoAnalysisId,
  demoDashboardHome,
  demoAnalysisDetail,
  getDemoDashboardHome,
  getDemoAnalysisDetail
} from "./demo-data.ts";
