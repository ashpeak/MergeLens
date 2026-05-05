export const REVIEWFORGE_APP_NAME = "ReviewForge";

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

export type DashboardTestRecommendationDto = {
  id: string;
  testPath: string;
  reason: string;
  confidence: string;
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
  testRecommendations: DashboardTestRecommendationDto[];
};

export type DashboardHomeDto = {
  overview: DashboardOverviewDto;
  repositories: DashboardRepositoryDto[];
  pullRequests: DashboardPullRequestDto[];
  analyses: DashboardAnalysisListItemDto[];
  demo: boolean;
};
