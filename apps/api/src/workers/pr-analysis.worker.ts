import path from "node:path";
import { fileURLToPath } from "node:url";

import { Worker, type Processor, type WorkerOptions } from "bullmq";

import {
  createRedisConnectionOptions,
  getRedisConnectionOptions
} from "../queues/analysis.queue.js";
import { processPrAnalysisQueueJob } from "../queues/analysis.processor.js";
import {
  PR_ANALYSIS_JOB_NAME,
  PR_ANALYSIS_QUEUE_NAME,
  type PrAnalysisJobPayload
} from "../queues/analysis.types.js";
import { cleanupOldCheckouts } from "../repository/repo-checkout.service.js";
import type { ProcessPrAnalysisJobResult } from "../services/analysis.service.js";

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
      result
    });
  });

  worker.on("failed", (job, error) => {
    console.error("PR analysis job failed", {
      jobId: job?.id,
      deliveryId: job?.data.deliveryId,
      error: error.message
    });
  });

  worker.on("error", (error) => {
    console.error("PR analysis worker error", {
      error: error.message
    });
  });
}

export function registerPrAnalysisWorkerShutdown(worker: PrAnalysisWorker) {
  let isShuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals) => {
    if (isShuttingDown) {
      return;
    }

    isShuttingDown = true;
    console.info(`Received ${signal}; closing PR analysis worker.`);

    try {
      await worker.close();
      process.exit(0);
    } catch (error) {
      console.error("Failed to close PR analysis worker", {
        error: error instanceof Error ? error.message : String(error)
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
  registerPrAnalysisWorkerShutdown(worker);

  cleanupOldCheckouts()
    .then(({ removedCount }) => {
      if (removedCount > 0) {
        console.info("Cleaned up old checkout directories", { removedCount });
      }
    })
    .catch((error) => {
      console.warn("Checkout cleanup failed", {
        error: error instanceof Error ? error.message : String(error)
      });
    });

  console.info("PR analysis worker started", {
    queue: PR_ANALYSIS_QUEUE_NAME,
    concurrency: defaultWorkerConcurrency
  });
}
