import { Queue, type JobsOptions, type QueueOptions } from "bullmq";

import { env } from "../config/env.js";
import {
  PR_ANALYSIS_JOB_NAME,
  PR_ANALYSIS_QUEUE_NAME,
  type PrAnalysisJobPayload
} from "./analysis.types.js";
import type { AnalysisOutboxStore } from "../services/analysis-outbox.service.js";

export type PrAnalysisQueue = Queue<
  PrAnalysisJobPayload,
  unknown,
  typeof PR_ANALYSIS_JOB_NAME,
  PrAnalysisJobPayload,
  unknown,
  typeof PR_ANALYSIS_JOB_NAME
>;

export type PrAnalysisQueueWriter = {
  add(
    name: typeof PR_ANALYSIS_JOB_NAME,
    data: PrAnalysisJobPayload,
    options: JobsOptions
  ): Promise<unknown>;
};

export const defaultPrAnalysisJobOptions = {
  attempts: 3,
  backoff: {
    type: "exponential",
    delay: 5000
  },
  removeOnComplete: { count: 200 },
  removeOnFail: false
} satisfies JobsOptions;

type RedisConnectionOptions = NonNullable<QueueOptions["connection"]>;

let redisConnectionOptions: RedisConnectionOptions | undefined;
let analysisQueue: PrAnalysisQueue | undefined;

export function createPrAnalysisJobId(payload: PrAnalysisJobPayload) {
  const baseJobId = [
    payload.repositoryId,
    payload.pullRequestNumber,
    payload.headSha
  ].join("|");

  if (!payload.force) {
    return baseJobId;
  }

  return [baseJobId, "force", payload.deliveryId].join("|");
}

export function createRedisConnectionOptions(
  redisUrl = env.REDIS_URL
){
  const parsedUrl = new URL(redisUrl);
  if (parsedUrl.protocol !== "redis:" && parsedUrl.protocol !== "rediss:") {
    throw new Error("REDIS_URL must use redis:// or rediss://");
  }
  if (parsedUrl.hash || parsedUrl.search ||
      (parsedUrl.pathname !== "" && !/^\/\d*$/.test(parsedUrl.pathname))) {
    throw new Error("REDIS_URL contains unsupported query, fragment or database path");
  }
  const database = parsedUrl.pathname.slice(1);
  const db = database ? Number(database) : 0;
  if (!Number.isSafeInteger(db) || db < 0) {
    throw new Error("REDIS_URL database index is invalid");
  }
  if (parsedUrl.username && !parsedUrl.password) {
    throw new Error("REDIS_URL ACL username requires a password");
  }
  const tls = parsedUrl.protocol === "rediss:";

  return {
    host: parsedUrl.hostname,
    port: parsedUrl.port ? Number(parsedUrl.port) : tls ? 6380 : 6379,
    username: parsedUrl.username
      ? decodeURIComponent(parsedUrl.username)
      : undefined,
    password: parsedUrl.password
      ? decodeURIComponent(parsedUrl.password)
      : undefined,
    db,
    maxRetriesPerRequest: null,
    ...(tls ? { tls: { servername: parsedUrl.hostname, rejectUnauthorized: true } } : {})
  };
}

export function getRedisConnectionOptions() {
  redisConnectionOptions ??= createRedisConnectionOptions();
  return redisConnectionOptions;
}

export function createAnalysisQueue(
  connection = getRedisConnectionOptions()
): PrAnalysisQueue {
  return new Queue<PrAnalysisJobPayload, unknown, typeof PR_ANALYSIS_JOB_NAME>(
    PR_ANALYSIS_QUEUE_NAME,
    {
      connection,
      defaultJobOptions: defaultPrAnalysisJobOptions
    }
  );
}

export function getAnalysisQueue() {
  if (!analysisQueue) {
    analysisQueue = createAnalysisQueue();
  }

  return analysisQueue;
}

export async function enqueuePrAnalysisJob(
  payload: PrAnalysisJobPayload,
  queue: PrAnalysisQueueWriter = getAnalysisQueue()
) {
  return queue.add(PR_ANALYSIS_JOB_NAME, payload, {
    ...defaultPrAnalysisJobOptions,
    jobId: createPrAnalysisJobId(payload)
  });
}

export async function closeAnalysisQueue() {
  await analysisQueue?.close();
  analysisQueue = undefined;
  redisConnectionOptions = undefined;
}

/**
 * Process-local heartbeat for persisted enqueue intents. Explicitly start once
 * from each API/worker process bootstrap; no timer is started on module import.
 * Multiple processes can run safely because DB leases fence concurrent claims.
 */
export function startAnalysisOutboxRecovery(input: {
  db?: AnalysisOutboxStore;
  queue?: PrAnalysisQueueWriter;
  intervalMs?: number;
} = {}) {
  let stopped = false;
  let running: Promise<void> | undefined;
  const runNow = () => {
    if (stopped) return Promise.resolve();
    if (running) return running;
    running = (async () => {
      const { recoverAnalysisOutbox } = await import("../services/analysis-outbox.service.js");
      const result = await recoverAnalysisOutbox({ db: input.db, queue: input.queue });
      if (result.failed > 0) {
        // Count only: do not log persisted webhook payloads or provider data.
        console.warn("Analysis outbox sweep deferred intents after database errors", {
          count: result.failed
        });
      }
    })().finally(() => { running = undefined; });
    return running;
  };
  const timer = setInterval(() => {
    void runNow().catch(() => {
      // Never print DB errors: they can echo untrusted GitHub payloads.
      console.warn("Analysis outbox sweep failed; next interval will retry");
    });
  }, Math.max(1_000, input.intervalMs ?? 15_000));
  timer.unref();
  void runNow().catch(() => {
    console.warn("Initial analysis outbox sweep failed; scheduled retry remains active");
  });
  return {
    runNow,
    async stop() {
      stopped = true;
      clearInterval(timer);
      // A failed recovery sweep must not break graceful application shutdown.
      await running?.catch(() => undefined);
    }
  };
}
