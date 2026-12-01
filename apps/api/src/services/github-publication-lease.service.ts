import { randomUUID } from "node:crypto";

import { prisma } from "../db/prisma.js";

/**
 * Durable publication state is scoped to one repository, PR, head SHA and
 * artifact kind. It is NOT a GitHub API lock: every acquired/recovered owner
 * must read remote markers before attempting a new POST. Never hold a DB
 * transaction while performing network I/O.
 */
export type GitHubPublicationKey = {
  repositoryId: string;
  pullRequestNumber: number;
  headSha: string;
  kind: string;
};

export type GitHubPublicationLeaseRecord = GitHubPublicationKey & {
  id: string;
  status: string;
  attempts: number;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  retryAfter: Date;
  remoteArtifactId: string | null;
};

type UniqueKey = {
  repositoryId_pullRequestNumber_headSha_kind: GitHubPublicationKey;
};

/** Small injectable Prisma-compatible boundary; tests never access a real DB. */
export type GitHubPublicationLeaseStore = {
  githubPublicationLease: {
    create(args: {
      data: GitHubPublicationKey & {
        status: "pending";
        attempts: number;
        leaseToken: string;
        leaseExpiresAt: Date;
        retryAfter: Date;
      };
    }): Promise<GitHubPublicationLeaseRecord>;
    findUnique(args: { where: UniqueKey }): Promise<GitHubPublicationLeaseRecord | null>;
    updateMany(args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }): Promise<{ count: number }>;
  };
};

const defaultDb = prisma as unknown as GitHubPublicationLeaseStore;
const defaultLeaseMs = 60_000;
const defaultRetryMs = 5_000;

type LeaseOptions = {
  db?: GitHubPublicationLeaseStore;
  now?: Date;
};

export type GitHubPublicationClaimResult =
  | {
      status: "claimed";
      leaseToken: string;
      leaseExpiresAt: Date;
      attempts: number;
      /** Mandatory GitHub marker lookup before creating anything, even on first claim. */
      mustReconcileRemote: true;
    }
  | { status: "busy"; retryAt: Date | null }
  | { status: "completed"; remoteArtifactId: string | null };

function validateKey(key: GitHubPublicationKey) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key.repositoryId) ||
    !Number.isSafeInteger(key.pullRequestNumber) || key.pullRequestNumber <= 0 ||
    !/^[0-9a-f]{40}$/i.test(key.headSha) ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(key.kind)) {
    throw new Error("Invalid GitHub publication identity");
  }
}

function validateNow(now: Date) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error("Invalid publication lease timestamp");
  }
}

function boundedMilliseconds(value: number | undefined, fallback: number, maximum: number) {
  const duration = value ?? fallback;
  if (!Number.isSafeInteger(duration) || duration < 1_000 || duration > maximum) {
    throw new Error("Invalid publication lease interval");
  }
  return duration;
}

function uniqueWhere(key: GitHubPublicationKey): UniqueKey {
  return { repositoryId_pullRequestNumber_headSha_kind: key };
}

function hasPrismaErrorCode(error: unknown, code: string) {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === code;
}

function validateArtifactId(remoteArtifactId: string) {
  if (typeof remoteArtifactId !== "string" ||
    !/^[\x21-\x7e]{1,256}$/.test(remoteArtifactId)) {
    throw new Error("Invalid GitHub remote artifact ID");
  }
}

function activeLease(key: GitHubPublicationKey, leaseToken: string, now: Date) {
  return {
    ...key,
    status: "pending",
    leaseToken,
    leaseExpiresAt: { gt: now }
  };
}

/**
 * Acquire one cross-process lease with a unique insert or atomic CAS takeover.
 * Completed rows never acquire again. An expired owner cannot complete/release.
 */
export async function claimGitHubPublication(input: {
  key: GitHubPublicationKey;
  leaseMs?: number;
} & LeaseOptions): Promise<GitHubPublicationClaimResult> {
  const { key } = input;
  validateKey(key);
  const now = input.now ?? new Date();
  validateNow(now);
  const leaseMs = boundedMilliseconds(input.leaseMs, defaultLeaseMs, 5 * 60_000);
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const leaseToken = randomUUID();
  const db = input.db ?? defaultDb;

  try {
    await db.githubPublicationLease.create({
      data: {
        ...key,
        status: "pending",
        attempts: 1,
        leaseToken,
        leaseExpiresAt,
        retryAfter: now
      }
    });
    return { status: "claimed", leaseToken, leaseExpiresAt, attempts: 1, mustReconcileRemote: true };
  } catch (error) {
    if (!hasPrismaErrorCode(error, "P2002")) throw error;
    // A different unique constraint failure is not a duplicate of this key.
    const existing = await db.githubPublicationLease.findUnique({ where: uniqueWhere(key) });
    if (!existing) throw error;
    if (existing.status === "completed") {
      return { status: "completed", remoteArtifactId: existing.remoteArtifactId };
    }
    if (existing.status !== "pending") throw new Error("Unknown publication lease status");

    // Avoid pre-read lease ownership decisions: two contenders can both observe
    // expiry. Only updateMany with predicates atomically elects one claimant.
    const result = await db.githubPublicationLease.updateMany({
      where: {
        ...key,
        status: "pending",
        retryAfter: { lte: now },
        OR: [
          { leaseExpiresAt: null },
          { leaseExpiresAt: { lte: now } }
        ]
      },
      data: {
        leaseToken,
        leaseExpiresAt,
        attempts: { increment: 1 }
      }
    });
    if (result.count === 1) {
      return {
        status: "claimed",
        leaseToken,
        leaseExpiresAt,
        attempts: existing.attempts + 1,
        mustReconcileRemote: true
      };
    }
    if (result.count !== 0) throw new Error("Publication claim updated multiple rows");

    // If another contender finished between lookup and CAS, return its result.
    const current = await db.githubPublicationLease.findUnique({ where: uniqueWhere(key) });
    if (current?.status === "completed") {
      return { status: "completed", remoteArtifactId: current.remoteArtifactId };
    }
    // Do not advertise an already-past retryAfter while another process still
    // owns the lease: callers otherwise spin on a busy publication.
    const retryAt = current
      ? new Date(Math.max(
          current.retryAfter.getTime(),
          current.leaseExpiresAt?.getTime() ?? 0
        ))
      : null;
    return { status: "busy", retryAt };
  }
}

/** Heartbeat long remote operations before expiry, fenced by the original token. */
export async function renewGitHubPublicationLease(input: {
  key: GitHubPublicationKey;
  leaseToken: string;
  leaseMs?: number;
} & LeaseOptions): Promise<boolean> {
  validateKey(input.key);
  const now = input.now ?? new Date();
  validateNow(now);
  const leaseMs = boundedMilliseconds(input.leaseMs, defaultLeaseMs, 5 * 60_000);
  const db = input.db ?? defaultDb;
  const result = await db.githubPublicationLease.updateMany({
    where: activeLease(input.key, input.leaseToken, now),
    data: { leaseExpiresAt: new Date(now.getTime() + leaseMs) }
  });
  return result.count === 1;
}

/** Complete only if this exact unexpired owner still holds the publication. */
export async function completeGitHubPublication(input: {
  key: GitHubPublicationKey;
  leaseToken: string;
  remoteArtifactId: string;
} & LeaseOptions): Promise<boolean> {
  validateKey(input.key);
  validateArtifactId(input.remoteArtifactId);
  const now = input.now ?? new Date();
  validateNow(now);
  const db = input.db ?? defaultDb;
  const result = await db.githubPublicationLease.updateMany({
    where: activeLease(input.key, input.leaseToken, now),
    data: {
      status: "completed",
      remoteArtifactId: input.remoteArtifactId,
      completedAt: now,
      leaseToken: null,
      leaseExpiresAt: null
    }
  });
  return result.count === 1;
}

/** Release after a remote/network error; never persist exception messages. */
export async function releaseGitHubPublicationLease(input: {
  key: GitHubPublicationKey;
  leaseToken: string;
  retryMs?: number;
} & LeaseOptions): Promise<boolean> {
  validateKey(input.key);
  const now = input.now ?? new Date();
  validateNow(now);
  const retryMs = boundedMilliseconds(input.retryMs, defaultRetryMs, 5 * 60_000);
  const db = input.db ?? defaultDb;
  const result = await db.githubPublicationLease.updateMany({
    where: activeLease(input.key, input.leaseToken, now),
    data: {
      leaseToken: null,
      leaseExpiresAt: null,
      retryAfter: new Date(now.getTime() + retryMs)
    }
  });
  return result.count === 1;
}

export type ReconciledPublicationResult =
  | { status: "busy" | "completed"; remoteArtifactId?: string | null }
  | { status: "recovered" | "published"; remoteArtifactId: string }
  | { status: "lease_lost"; remoteArtifactId: string | null };

/**
 * Safe orchestration for the prime-owned GitHub clients. Always reads a real
 * remote marker (bot identity + exact PR/SHA/kind) BEFORE a new remote write.
 * No GitHub call runs inside a DB transaction. A crash after POST but before
 * completion is reconciled by the next owner's mandatory lookup.
 * The heartbeat cannot cancel a POST already in flight when ownership is lost;
 * subsequent owners must reconcile GitHub before attempting another POST.
 */
export async function publishGitHubArtifactWithLease(input: {
  key: GitHubPublicationKey;
  lookupRemoteArtifact: () => Promise<string | null>;
  createRemoteArtifact: () => Promise<string>;
  leaseMs?: number;
  retryMs?: number;
} & LeaseOptions): Promise<ReconciledPublicationResult> {
  const claim = await claimGitHubPublication(input);
  if (claim.status === "busy") return { status: "busy" };
  if (claim.status === "completed") {
    return { status: "completed", remoteArtifactId: claim.remoteArtifactId };
  }

  const leaseMs = boundedMilliseconds(input.leaseMs, defaultLeaseMs, 5 * 60_000);
  // Keep injected test time moving with elapsed wall time; never reuse the
  // original claim timestamp for subsequent token-fenced database operations.
  const start = input.now?.getTime() ?? Date.now();
  const wallStart = Date.now();
  const currentTime = () => new Date(start + Date.now() - wallStart);
  let lost = false;
  let stopped = false;
  let renewal: Promise<boolean> | undefined;

  // Serialize renewals so slow database operations cannot create overlapping
  // heartbeats. A failed/uncertain renewal fences off all future GitHub writes.
  const verifyOwnership = (): Promise<boolean> => {
    if (lost || stopped) return Promise.resolve(false);
    if (renewal) return renewal;
    const renewedAt = currentTime();
    const attempt = renewGitHubPublicationLease({
      key: input.key,
      leaseToken: claim.leaseToken,
      leaseMs,
      now: renewedAt,
      db: input.db
    }).then(
      (owned) => {
        // The DB operation itself may stall beyond the new expiry. A success
        // using its old timestamp is not evidence of ownership *now*.
        if (!owned || currentTime().getTime() >= renewedAt.getTime() + leaseMs) {
          lost = true;
        }
        return !lost;
      },
      () => {
        // The DB may have rejected the heartbeat after the lease expired or
        // changed hands. Treat even a transient error as ownership unknown.
        lost = true;
        return false;
      }
    );
    renewal = attempt;
    // This observer only clears state. `attempt` always resolves because both
    // database success and failure are handled above, so no detached rejection.
    void attempt.then(() => {
      if (renewal === attempt) renewal = undefined;
    });
    return attempt;
  };

  // A heartbeat already in flight may have started well before the GitHub GET
  // completed. Await it, then perform a fresh fenced check at the write edge.
  const verifyBeforeWrite = async () => {
    if (renewal && !await renewal) return false;
    return verifyOwnership();
  };

  const heartbeat = setInterval(() => {
    void verifyOwnership();
  }, Math.max(1, Math.floor(leaseMs / 3)));
  heartbeat.unref?.();
  const stopHeartbeat = async () => {
    stopped = true;
    clearInterval(heartbeat);
    if (renewal) await renewal;
  };

  try {
    const alreadyPublished = await input.lookupRemoteArtifact();
    // Explicitly prove current ownership after GET, even if a timer tick has
    // not run yet. Never enter createRemoteArtifact on a lost or expired token.
    if (!await verifyBeforeWrite()) {
      return { status: "lease_lost", remoteArtifactId: alreadyPublished };
    }
    const remoteArtifactId = alreadyPublished ?? await input.createRemoteArtifact();
    validateArtifactId(remoteArtifactId);
    // Remote POST can outlive a lease despite heartbeats (e.g. database outage).
    // The artifact may exist even when saving completion is no longer safe.
    if (!await verifyBeforeWrite()) {
      return { status: "lease_lost", remoteArtifactId };
    }
    const saved = await completeGitHubPublication({
      key: input.key,
      leaseToken: claim.leaseToken,
      remoteArtifactId,
      db: input.db,
      now: currentTime()
    });
    if (!saved) return { status: "lease_lost", remoteArtifactId };
    return {
      status: alreadyPublished === null ? "published" : "recovered",
      remoteArtifactId
    };
  } catch (error) {
    await stopHeartbeat();
    // Safe after a timed-out/ambiguous GitHub POST: on subsequent acquisition
    // the lookup MUST reconcile marker existence before another POST.
    await releaseGitHubPublicationLease({
      key: input.key,
      leaseToken: claim.leaseToken,
      db: input.db,
      now: currentTime(),
      retryMs: input.retryMs
    });
    throw error;
  } finally {
    await stopHeartbeat();
  }
}
