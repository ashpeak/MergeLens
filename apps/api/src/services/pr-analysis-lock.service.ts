import { createHash } from "node:crypto";

import { Client } from "pg";

import { env } from "../config/env.js";

/**
 * PostgreSQL *session*-level lock, never a transaction-level lock. The
 * dedicated connection stays open throughout analysis and GitHub publishing.
 * PostgreSQL releases it automatically when that connection/process dies.
 */
export type PrAnalysisLockSession = {
  connect(): Promise<void>;
  query(sql: string, parameters: string[]): Promise<{
    rows: Array<{ locked?: boolean; unlocked?: boolean }>;
  }>;
  end(): Promise<void>;
};

export type PrAnalysisLockOptions<T> = {
  repositoryId: string;
  pullRequestNumber: number;
  run: () => Promise<T>;
  /** Injectable solely for tests or explicit connection management. */
  createClient?: () => PrAnalysisLockSession;
  /** Bounded time after connection to obtain ownership. Default: 10 minutes. */
  acquireTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Injectable monotonic source and wait for deterministic mock tests. */
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
};

// A review may wait behind a slow model call and publication. A short wait
// would exhaust the queue's three attempts while the first job still runs.
const defaultAcquireTimeoutMs = 10 * 60_000;
const defaultPollIntervalMs = 200;

function validateBound(value: number, low: number, high: number) {
  if (!Number.isSafeInteger(value) || value < low || value > high) {
    throw new Error("Invalid PR analysis advisory lock configuration");
  }
  return value;
}

/** Same database key for ALL head SHAs of a repository/PR. */
export function createPrAnalysisAdvisoryLockKey(input: {
  repositoryId: string;
  pullRequestNumber: number;
}): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.repositoryId) ||
      !Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber <= 0) {
    throw new Error("Invalid PR analysis lock identity");
  }
  // pg advisory bigint is a signed int64. SHA-256-derived deterministic key
  // keeps the SQL parameter inert and scoped across all worker processes.
  return createHash("sha256")
    .update(`mergelens:pr-analysis:v1:${input.repositoryId.toLowerCase()}:${input.pullRequestNumber}`)
    .digest()
    .readBigInt64BE(0)
    .toString();
}

function createDefaultLockSession(): PrAnalysisLockSession {
  const client = new Client({
    connectionString: env.DATABASE_URL,
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
    application_name: "mergelens-pr-analysis-lock"
  });
  return {
    connect: async () => { await client.connect(); },
    query: (sql, parameters) => client.query(sql, parameters),
    end: async () => { await client.end(); }
  };
}

const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * Acquire a dedicated PostgreSQL session-level advisory lock before `run`.
 * Unlike pg_advisory_lock() this polls pg_try_advisory_lock(), so contention
 * cannot indefinitely occupy a BullMQ worker. A timeout fails closed.
 *
 * Always close the dedicated session, whether acquisition, work, or unlock
 * succeeds or fails. Never log pg errors: they can include DB credentials.
 */
export async function withPrAnalysisAdvisoryLock<T>(
  options: PrAnalysisLockOptions<T>
): Promise<T> {
  const key = createPrAnalysisAdvisoryLockKey(options);
  const acquireTimeoutMs = validateBound(
    options.acquireTimeoutMs ?? defaultAcquireTimeoutMs, 1, 15 * 60_000
  );
  const pollIntervalMs = validateBound(
    options.pollIntervalMs ?? defaultPollIntervalMs, 1, 10_000
  );
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? wait;
  const client = (options.createClient ?? createDefaultLockSession)();
  let locked = false;
  let failed = false;
  let phase: "connect" | "acquire" | "run" = "connect";

  try {
    await client.connect();
    phase = "acquire";
    const startedAt = now();
    while (true) {
      const acquired = await client.query(
        "SELECT pg_try_advisory_lock($1::bigint) AS locked", [key]
      );
      if (acquired.rows[0]?.locked === true) {
        locked = true;
        break;
      }
      const remaining = acquireTimeoutMs - (now() - startedAt);
      if (!Number.isFinite(remaining) || remaining <= 0) {
        throw new Error("PR analysis advisory lock acquisition timed out");
      }
      await sleep(Math.min(pollIntervalMs, remaining));
    }

    phase = "run";
    const result = await options.run();
    // A disconnected connection released the lock; do not acknowledge the job
    // as successful if we cannot verify the original session still owns it.
    // Only this dedicated connection ever acquires the key once.
    return result;
  } catch (error) {
    failed = true;
    // `pg` connection errors can embed URLs/credentials. Do not let a worker
    // logger print those errors verbatim. Preserve only our own timeout text.
    if (phase !== "run") {
      if (error instanceof Error &&
          error.message === "PR analysis advisory lock acquisition timed out") {
        throw error;
      }
      throw new Error("PR analysis advisory lock database operation failed");
    }
    // An actual analysis/GitHub failure belongs to the caller and must keep
    // its original error identity for BullMQ retry and diagnosis.
    throw error;
  } finally {
    let cleanupFailed = false;
    try {
      if (locked) {
        const released = await client.query(
          "SELECT pg_advisory_unlock($1::bigint) AS unlocked", [key]
        );
        cleanupFailed = released.rows[0]?.unlocked !== true;
      }
    } catch {
      cleanupFailed = true;
    }
    try {
      // Closing drops any session-level locks even if explicit unlock fails.
      await client.end();
    } catch {
      cleanupFailed = true;
    }
    // Do not let a cleanup exception mask the original processing failure.
    if (!failed && cleanupFailed) {
      throw new Error("PR analysis advisory lock cleanup failed");
    }
  }
}
