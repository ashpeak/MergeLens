import { Queue, type JobsOptions, type QueueOptions } from "bullmq";

import { env } from "../config/env.js";
import {
  PR_ANALYSIS_JOB_NAME,
  PR_ANALYSIS_QUEUE_NAME,
  type PrAnalysisJobPayload
} from "./analysis.types.js";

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
): RedisConnectionOptions {
  const parsedUrl = new URL(redisUrl);
  const database = parsedUrl.pathname.replace("/", "");

  return {
    host: parsedUrl.hostname,
    port: parsedUrl.port ? Number(parsedUrl.port) : 6379,
    username: parsedUrl.username
      ? decodeURIComponent(parsedUrl.username)
      : undefined,
    password: parsedUrl.password
      ? decodeURIComponent(parsedUrl.password)
      : undefined,
    db: database ? Number(database) : 0,
    maxRetriesPerRequest: null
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
