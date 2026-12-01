import path from "node:path";
import { fileURLToPath } from "node:url";

import { Worker, type Processor, type WorkerOptions } from "bullmq";

import {
  createRedisConnectionOptions,
  getRedisConnectionOptions,
  startAnalysisOutboxRecovery
} from "../queues/analysis.queue.js";
import { processPrAnalysisQueueJob } from "../queues/analysis.processor.js";
import {
  PR_ANALYSIS_JOB_NAME,
  PR_ANALYSIS_QUEUE_NAME,
  type PrAnalysisJobPayload
} from "../queues/analysis.types.js";
import type { ProcessPrAnalysisJobResult } from "../services/analysis.service.js";
import { startReviewFeedbackRecovery } from "../services/review-feedback-recovery.js";
import { startGitHubPublicationRecovery } from "../services/github-publication-recovery.service.js";

export type PrAnalysisWorker = Worker<
  PrAnalysisJobPayload,
  ProcessPrAnalysisJobResult,
  typeof PR_ANALYSIS_JOB_NAME
>;

export type CreatePrAnalysisWorkerOptions = {
  processor?: Processor<
    PrAnalysisJobPayload,
    ProcessPrAnalysisJobResult,
    typeof PR_ANALYSIS_JOB_NAME
  >;
  workerOptions?: Omit<WorkerOptions, "connection"> & {
    connection?: WorkerOptions["connection"];
  };
};

const defaultWorkerConcurrency = 2;

export function createPrAnalysisWorker({
  processor = processPrAnalysisQueueJob,
  workerOptions = {}
}: CreatePrAnalysisWorkerOptions = {}): PrAnalysisWorker {
  return new Worker<
    PrAnalysisJobPayload,
    ProcessPrAnalysisJobResult,
    typeof PR_ANALYSIS_JOB_NAME
  >(PR_ANALYSIS_QUEUE_NAME, processor, {
    connection: workerOptions.connection ?? getRedisConnectionOptions(),
    concurrency: workerOptions.concurrency ?? defaultWorkerConcurrency,
    ...workerOptions
  });
}

export function registerPrAnalysisWorkerLogging(worker: PrAnalysisWorker) {
  worker.on("completed", (job, result) => {
    console.info("PR analysis job completed", {
      jobId: job.id,
      deliveryId: job.data.deliveryId,
      status: result.status
    });
  });

  worker.on("failed", (job, error) => {
    console.error("PR analysis job failed", {
      jobId: job?.id,
      deliveryId: job?.data.deliveryId,
      error: "analysis_job_failed"
    });
  });

  worker.on("error", (error) => {
    console.error("PR analysis worker error", {
      error: "worker_transport_failed"
    });
  });
}

export function registerPrAnalysisWorkerShutdown(
  worker: PrAnalysisWorker,
  outboxRecovery?: { stop(): Promise<void> },
  feedbackRecovery?: { stop(): Promise<void> },
  publicationRecovery?: { stop(): Promise<void> }
) {
  let isShuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals) => {
    if (isShuttingDown) {
      return;
    }

    isShuttingDown = true;
    console.info(`Received ${signal}; closing PR analysis worker.`);

    try {
      await outboxRecovery?.stop();
      await feedbackRecovery?.stop();
      await publicationRecovery?.stop();
      await worker.close();
      process.exit(0);
    } catch (error) {
      console.error("Failed to close PR analysis worker", {
        error: "worker_shutdown_failed"
      });
      process.exit(1);
    }
  };

  process.once("SIGINT", (signal) => {
    void shutdown(signal);
  });
  process.once("SIGTERM", (signal) => {
    void shutdown(signal);
  });
}

function isDirectlyExecuted() {
  const currentFilePath = fileURLToPath(import.meta.url);
  const invokedFilePath = process.argv[1]
    ? path.resolve(process.argv[1])
    : undefined;

  return invokedFilePath === currentFilePath;
}

if (isDirectlyExecuted()) {
  const worker = createPrAnalysisWorker({
    workerOptions: {
      connection: createRedisConnectionOptions()
    }
  });

  registerPrAnalysisWorkerLogging(worker);
  const outboxRecovery = startAnalysisOutboxRecovery();
  const feedbackRecovery = startReviewFeedbackRecovery();
  const publicationRecovery = startGitHubPublicationRecovery();
  registerPrAnalysisWorkerShutdown(
    worker, outboxRecovery, feedbackRecovery, publicationRecovery
  );

  console.info("PR analysis worker started", {
    queue: PR_ANALYSIS_QUEUE_NAME,
    concurrency: defaultWorkerConcurrency
  });
}
