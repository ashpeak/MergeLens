import type { Job } from "bullmq";

import {
  PR_ANALYSIS_JOB_NAME,
  type PrAnalysisJobPayload
} from "./analysis.types.js";
import {
  processPrAnalysisJob,
  type ProcessPrAnalysisJobResult
} from "../services/analysis.service.js";
import { createInstallationAccessToken } from "../github/github-app-auth.js";
import {
  createGitHubPrCommentPoster,
  executeGitHubPrAnalysis
} from "../services/pr-analysis.executor.js";

export type PrAnalysisQueueJob = Job<
  PrAnalysisJobPayload,
  ProcessPrAnalysisJobResult,
  typeof PR_ANALYSIS_JOB_NAME
>;

export async function processPrAnalysisQueueJob(job: PrAnalysisQueueJob) {
  const installationToken = await createInstallationAccessToken({
    installationId: job.data.installationId
  });

  return processPrAnalysisJob({
    payload: job.data,
    executor: (context) =>
      executeGitHubPrAnalysis(context, installationToken.token),
    commentPoster: await createGitHubPrCommentPoster(
      job.data.installationId,
      installationToken.token
    )
  });
}
