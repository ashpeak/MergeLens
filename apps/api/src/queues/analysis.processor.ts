import type { Job } from "bullmq";

import {
  PR_ANALYSIS_JOB_NAME,
  type PrAnalysisJobPayload
} from "./analysis.types.js";
import {
  processPrAnalysisJob,
  type ProcessPrAnalysisJobResult
} from "../services/analysis.service.js";

export type PrAnalysisQueueJob = Job<
  PrAnalysisJobPayload,
  ProcessPrAnalysisJobResult,
  typeof PR_ANALYSIS_JOB_NAME
>;

export async function processPrAnalysisQueueJob(job: PrAnalysisQueueJob) {
  return processPrAnalysisJob({
    payload: job.data
  });
}
