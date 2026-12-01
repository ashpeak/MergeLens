export const PR_ANALYSIS_QUEUE_NAME = "pr-analysis";
export const PR_ANALYSIS_JOB_NAME = "analyze-pr";

export type PrAnalysisJobPayload = {
  installationId: number;
  repositoryId: string;
  owner: string;
  repo: string;
  pullRequestNumber: number;
  headSha: string;
  baseSha?: string;
  deliveryId: string;
  force?: boolean;
  requestedAction?: "review" | "autofix";
  requestedBy?: string;
  requestedByCommentId?: string;
};
