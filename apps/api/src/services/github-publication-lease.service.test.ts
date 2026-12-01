import { afterEach, describe, expect, it, vi } from "vitest";

import {
  claimGitHubPublication,
  completeGitHubPublication,
  publishGitHubArtifactWithLease,
  releaseGitHubPublicationLease,
  renewGitHubPublicationLease,
  type GitHubPublicationKey,
  type GitHubPublicationLeaseRecord,
  type GitHubPublicationLeaseStore
} from "./github-publication-lease.service.js";

const key: GitHubPublicationKey = {
  repositoryId: "12345678-1234-1234-1234-123456789abc",
  pullRequestNumber: 42,
  headSha: "a".repeat(40),
  kind: "inline_review"
};
const t0 = new Date("2026-10-25T17:30:00.000Z");
const after = (milliseconds: number) => new Date(t0.getTime() + milliseconds);

afterEach(() => vi.useRealTimers());

function createStore() {
  const records = new Map<string, GitHubPublicationLeaseRecord>();
  const idOf = (row: GitHubPublicationKey) =>
    [row.repositoryId, row.pullRequestNumber, row.headSha, row.kind].join("|");
  const create = vi.fn(async ({ data }: { data: GitHubPublicationKey & {
    status: "pending"; attempts: number; leaseToken: string;
    leaseExpiresAt: Date; retryAfter: Date;
  } }) => {
    const id = idOf(data);
    if (records.has(id)) throw Object.assign(new Error("unique violation"), { code: "P2002" });
    const record: GitHubPublicationLeaseRecord = {
      ...data, id, remoteArtifactId: null
    };
    records.set(id, record);
    return { ...record };
  });
  const findUnique = vi.fn(async ({ where }: {
    where: { repositoryId_pullRequestNumber_headSha_kind: GitHubPublicationKey }
  }) => {
    const row = records.get(idOf(where.repositoryId_pullRequestNumber_headSha_kind));
    return row ? { ...row } : null;
  });
  const updateMany = vi.fn(async ({ where, data }: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }) => {
    const id = idOf(where as GitHubPublicationKey);
    const row = records.get(id);
    if (!row) return { count: 0 };
    if (where.status && where.status !== row.status) return { count: 0 };
    if ("leaseToken" in where && row.leaseToken !== where.leaseToken) return { count: 0 };
    if (where.retryAfter && row.retryAfter > (where.retryAfter as { lte: Date }).lte) {
      return { count: 0 };
    }
    if (where.leaseExpiresAt) {
      const { gt } = where.leaseExpiresAt as { gt: Date };
      if (!row.leaseExpiresAt || row.leaseExpiresAt <= gt) return { count: 0 };
    }
    if (where.OR) {
      const clauses = where.OR as Array<{ leaseExpiresAt: null | { lte: Date } }>;
      const matches = clauses.some((clause) => {
        if (clause.leaseExpiresAt === null) return row.leaseExpiresAt === null;
        return row.leaseExpiresAt !== null &&
          row.leaseExpiresAt <= clause.leaseExpiresAt.lte;
      });
      if (!matches) return { count: 0 };
    }
    const updates = { ...data };
    const attempts = data.attempts as { increment: number } | undefined;
    if (attempts) updates.attempts = row.attempts + attempts.increment;
    Object.assign(row, updates);
    return { count: 1 };
  });

  return {
    db: { githubPublicationLease: { create, findUnique, updateMany } } as GitHubPublicationLeaseStore,
    records, idOf, create, findUnique, updateMany,
    get: (lookup: GitHubPublicationKey = key) => records.get(idOf(lookup))
  };
}

describe("GitHub cross-process publication leases", () => {
  it("inserts a unique first claim and demands remote-marker reconciliation", async () => {
    const { db, create, get } = createStore();
    const result = await claimGitHubPublication({ key, db, now: t0 });
    expect(result).toMatchObject({
      status: "claimed", attempts: 1, mustReconcileRemote: true
    });
    if (result.status !== "claimed") throw new Error("Unexpected claim failure");
    expect(result.leaseToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.leaseExpiresAt).toEqual(after(60_000));
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
      ...key, status: "pending", attempts: 1, leaseToken: result.leaseToken
    }) });
    expect(get()?.leaseToken).toEqual(result.leaseToken);
  });

  it("elects exactly one claimant when two independent processes race on the same key", async () => {
    const { db, create } = createStore();
    const [first, second] = await Promise.all([
      claimGitHubPublication({ key, db, now: t0 }),
      claimGitHubPublication({ key, db, now: t0 })
    ]);
    expect([first.status, second.status].sort()).toEqual(["busy", "claimed"]);
    expect(create).toHaveBeenCalledTimes(2);
    const busy = [first, second].find((result) => result.status === "busy");
    expect(busy).toEqual({ status: "busy", retryAt: after(60_000) });
  });

  it("gives different SHA, repository, PR and kind independent publication slots", async () => {
    const { db } = createStore();
    const variants = [
      key,
      { ...key, repositoryId: "87654321-1234-1234-1234-123456789abc" },
      { ...key, pullRequestNumber: 43 },
      { ...key, headSha: "b".repeat(40) },
      { ...key, kind: "summary_comment" }
    ];
    const results = await Promise.all(variants.map((entry) =>
      claimGitHubPublication({ key: entry, db, now: t0 })));
    expect(results.every((result) => result.status === "claimed")).toBe(true);
  });

  it("retains ownership before expiry and allows exactly one contender after expiry", async () => {
    const { db, get } = createStore();
    const first = await claimGitHubPublication({ key, db, now: t0 });
    expect(first.status).toBe("claimed");
    expect((await claimGitHubPublication({ key, db, now: after(59_999) })).status).toBe("busy");
    const [second, third] = await Promise.all([
      claimGitHubPublication({ key, db, now: after(60_000) }),
      claimGitHubPublication({ key, db, now: after(60_000) })
    ]);
    expect([second.status, third.status].sort()).toEqual(["busy", "claimed"]);
    expect(get()?.attempts).toBe(2);
    const winner = [second, third].find((result) => result.status === "claimed");
    expect(winner).toMatchObject({ mustReconcileRemote: true, attempts: 2 });
  });

  it("fences stale and expired tokens from completion, renewal, or release", async () => {
    const { db, get } = createStore();
    const first = await claimGitHubPublication({ key, db, now: t0 });
    if (first.status !== "claimed") throw new Error("Expected claim");
    expect(await completeGitHubPublication({
      key, db, now: after(60_000),
      leaseToken: first.leaseToken, remoteArtifactId: "100"
    })).toBe(false);
    const second = await claimGitHubPublication({ key, db, now: after(60_001) });
    if (second.status !== "claimed") throw new Error("Expected reclaimed lease");
    expect(second.leaseToken).not.toEqual(first.leaseToken);
    expect(await renewGitHubPublicationLease({
      key, db, now: after(60_002), leaseToken: first.leaseToken
    })).toBe(false);
    expect(await releaseGitHubPublicationLease({
      key, db, now: after(60_002), leaseToken: first.leaseToken
    })).toBe(false);
    expect(await completeGitHubPublication({
      key, db, now: after(60_002),
      leaseToken: first.leaseToken, remoteArtifactId: "101"
    })).toBe(false);
    expect(await completeGitHubPublication({
      key, db, now: after(60_002),
      leaseToken: second.leaseToken, remoteArtifactId: "101"
    })).toBe(true);
    expect(get()?.remoteArtifactId).toBe("101");
    expect(get()?.leaseToken).toBeNull();
    expect(await claimGitHubPublication({ key, db, now: after(90_000) }))
      .toEqual({ status: "completed", remoteArtifactId: "101" });
  });

  it("extends the lease only for its current unexpired token", async () => {
    const { db, get } = createStore();
    const first = await claimGitHubPublication({ key, db, now: t0 });
    if (first.status !== "claimed") throw new Error("Expected claim");
    expect(await renewGitHubPublicationLease({
      key, db, now: after(59_999), leaseToken: first.leaseToken
    })).toBe(true);
    expect(get()?.leaseExpiresAt).toEqual(after(119_999));
    expect((await claimGitHubPublication({ key, db, now: after(90_000) })).status).toBe("busy");
    expect(await renewGitHubPublicationLease({
      key, db, now: after(119_999), leaseToken: first.leaseToken
    })).toBe(false);
  });

  it("releases failed remote attempts with backoff and later safely reclaims", async () => {
    const { db, get } = createStore();
    const first = await claimGitHubPublication({ key, db, now: t0 });
    if (first.status !== "claimed") throw new Error("Expected claim");
    expect(await releaseGitHubPublicationLease({
      key, db, now: after(100), leaseToken: first.leaseToken, retryMs: 8_000
    })).toBe(true);
    expect(get()).toMatchObject({ leaseToken: null, leaseExpiresAt: null, retryAfter: after(8_100) });
    expect((await claimGitHubPublication({ key, db, now: after(8_099) })).status).toBe("busy");
    expect((await claimGitHubPublication({ key, db, now: after(8_100) })).status).toBe("claimed");
    expect(get()?.attempts).toBe(2);
  });

  it("does not misclassify an unrelated P2002 if its exact key does not exist", async () => {
    const { db, create } = createStore();
    create.mockRejectedValueOnce(Object.assign(new Error("other unique key"), { code: "P2002" }));
    await expect(claimGitHubPublication({ key, db, now: t0 })).rejects.toMatchObject({ code: "P2002" });
  });

  it("a non-unique database error fails instead of silently claiming", async () => {
    const { db, create } = createStore();
    create.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(claimGitHubPublication({ key, db, now: t0 }))
      .rejects.toThrow("database unavailable");
  });

  it("rejects unbounded arguments before any DB calls", async () => {
    const { db, create } = createStore();
    const keys: GitHubPublicationKey[] = [
      { ...key, repositoryId: "../evil" },
      { ...key, pullRequestNumber: 0 },
      { ...key, headSha: "HEAD" },
      { ...key, kind: "other;DROP TABLE" },
      { ...key, kind: "" }
    ];
    for (const invalid of keys) {
      await expect(claimGitHubPublication({ key: invalid, db, now: t0 }))
        .rejects.toThrow("Invalid GitHub publication identity");
    }
    await expect(claimGitHubPublication({ key, db, now: new Date("invalid") }))
      .rejects.toThrow("Invalid publication lease timestamp");
    await expect(claimGitHubPublication({ key, db, now: t0, leaseMs: 500_000 }))
      .rejects.toThrow("Invalid publication lease interval");
    expect(create).not.toHaveBeenCalled();
  });

  it("on a process crash after remote POST, recovery reads the marker instead of posting twice", async () => {
    const { db, get } = createStore();
    const first = await claimGitHubPublication({ key, db, now: t0 });
    if (first.status !== "claimed") throw new Error("Expected claim");
    // An earlier process performed GitHub POST but died before complete().
    const lookupRemoteArtifact = vi.fn().mockResolvedValue("github-review-123");
    const createRemoteArtifact = vi.fn();
    const result = await publishGitHubArtifactWithLease({
      key, db, now: after(60_001), lookupRemoteArtifact, createRemoteArtifact
    });
    expect(result).toEqual({ status: "recovered", remoteArtifactId: "github-review-123" });
    expect(lookupRemoteArtifact).toHaveBeenCalledOnce();
    expect(createRemoteArtifact).not.toHaveBeenCalled();
    expect(get()).toMatchObject({ status: "completed", remoteArtifactId: "github-review-123" });
  });

  it("does not call GitHub when another publication holds the lease or has completed", async () => {
    const { db } = createStore();
    const first = await claimGitHubPublication({ key, db, now: t0 });
    if (first.status !== "claimed") throw new Error("Expected claim");
    const lookupRemoteArtifact = vi.fn();
    const createRemoteArtifact = vi.fn();
    await expect(publishGitHubArtifactWithLease({
      key, db, now: after(100), lookupRemoteArtifact, createRemoteArtifact
    })).resolves.toEqual({ status: "busy" });
    await completeGitHubPublication({ key, db, now: after(101),
      leaseToken: first.leaseToken, remoteArtifactId: "50" });
    await expect(publishGitHubArtifactWithLease({
      key, db, now: after(102), lookupRemoteArtifact, createRemoteArtifact
    })).resolves.toEqual({ status: "completed", remoteArtifactId: "50" });
    expect(lookupRemoteArtifact).not.toHaveBeenCalled();
    expect(createRemoteArtifact).not.toHaveBeenCalled();
  });

  it("always checks remote first even for an initial publication; then completes", async () => {
    const { db } = createStore();
    const calls: string[] = [];
    const lookupRemoteArtifact = vi.fn(async () => {
      calls.push("lookup");
      return null;
    });
    const createRemoteArtifact = vi.fn(async () => {
      calls.push("post");
      return "12";
    });
    await expect(publishGitHubArtifactWithLease({
      key, db, now: t0, lookupRemoteArtifact, createRemoteArtifact
    })).resolves.toEqual({ status: "published", remoteArtifactId: "12" });
    expect(calls).toEqual(["lookup", "post"]);
  });

  it("ambiguous POST failure delays retry and next attempt reconciles remote marker", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    const { db } = createStore();
    const lookupRemoteArtifact = vi.fn().mockResolvedValueOnce(null)
      .mockResolvedValueOnce("git-accepted-it");
    const createRemoteArtifact = vi.fn().mockRejectedValueOnce(new Error("timeout"));
    await expect(publishGitHubArtifactWithLease({
      key, db, now: t0, lookupRemoteArtifact, createRemoteArtifact
    })).rejects.toThrow("timeout");
    expect((await claimGitHubPublication({ key, db, now: after(4_999) })).status).toBe("busy");
    await expect(publishGitHubArtifactWithLease({
      key, db, now: after(5_000), lookupRemoteArtifact, createRemoteArtifact
    })).resolves.toEqual({ status: "recovered", remoteArtifactId: "git-accepted-it" });
    expect(createRemoteArtifact).toHaveBeenCalledOnce();
    expect(lookupRemoteArtifact).toHaveBeenCalledTimes(2);
  });

  it("heartbeats across slow GET and POST, preventing expiry while publishing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    const { db, get, updateMany } = createStore();
    let beginLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { beginLookup = resolve; });
    let endLookup!: (value: string | null) => void;
    const lookupRemoteArtifact = vi.fn(() => {
      beginLookup();
      return new Promise<string | null>((resolve) => { endLookup = resolve; });
    });
    let beginPost!: () => void;
    const postStarted = new Promise<void>((resolve) => { beginPost = resolve; });
    let endPost!: (value: string) => void;
    const createRemoteArtifact = vi.fn(() => {
      beginPost();
      return new Promise<string>((resolve) => { endPost = resolve; });
    });

    const publishing = publishGitHubArtifactWithLease({
      key, db, now: t0, leaseMs: 9_000, lookupRemoteArtifact, createRemoteArtifact
    });
    await lookupStarted;
    await vi.advanceTimersByTimeAsync(24_000);
    expect(get()?.leaseExpiresAt?.getTime()).toBeGreaterThan(Date.now());
    expect((await claimGitHubPublication({ key, db, now: after(24_000) })).status).toBe("busy");

    endLookup(null);
    await postStarted;
    await vi.advanceTimersByTimeAsync(24_000);
    expect(get()?.leaseExpiresAt?.getTime()).toBeGreaterThan(Date.now());
    endPost("github-18");
    expect(await publishing).toEqual({ status: "published", remoteArtifactId: "github-18" });
    expect(updateMany.mock.calls.filter(([args]) =>
      "leaseExpiresAt" in args.data && !("leaseToken" in args.data)).length
    ).toBeGreaterThan(5);
    expect(get()).toMatchObject({ status: "completed", leaseToken: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks ownership after GET before attempting any GitHub create", async () => {
    const { db, get } = createStore();
    const createRemoteArtifact = vi.fn().mockResolvedValue("should-not-post");
    const lookupRemoteArtifact = vi.fn(async () => {
      const row = get();
      if (!row) throw new Error("Expected claimed row");
      row.leaseToken = "a-different-owner";
      return null;
    });

    await expect(publishGitHubArtifactWithLease({
      key, db, now: t0, lookupRemoteArtifact, createRemoteArtifact
    })).resolves.toEqual({ status: "lease_lost", remoteArtifactId: null });
    expect(createRemoteArtifact).not.toHaveBeenCalled();
  });

  it("fails closed when an automatic heartbeat loses its token during GET", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    const { db, get } = createStore();
    let beginLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { beginLookup = resolve; });
    let endLookup!: (value: string | null) => void;
    const lookupRemoteArtifact = vi.fn(() => {
      beginLookup();
      return new Promise<string | null>((resolve) => { endLookup = resolve; });
    });
    const createRemoteArtifact = vi.fn().mockResolvedValue("should-not-post");
    const publishing = publishGitHubArtifactWithLease({
      key, db, now: t0, leaseMs: 9_000, lookupRemoteArtifact, createRemoteArtifact
    });
    await lookupStarted;
    const row = get();
    if (!row) throw new Error("Expected claimed row");
    row.leaseToken = "claimed-elsewhere";
    await vi.advanceTimersByTimeAsync(3_000);
    endLookup(null);
    expect(await publishing).toEqual({ status: "lease_lost", remoteArtifactId: null });
    expect(createRemoteArtifact).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats rejected heartbeat writes as lost ownership with no detached rejection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    const { db, updateMany } = createStore();
    let beginLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { beginLookup = resolve; });
    let endLookup!: (value: string | null) => void;
    const lookupRemoteArtifact = vi.fn(() => {
      beginLookup();
      return new Promise<string | null>((resolve) => { endLookup = resolve; });
    });
    const createRemoteArtifact = vi.fn().mockResolvedValue("should-not-post");
    const publishing = publishGitHubArtifactWithLease({
      key, db, now: t0, leaseMs: 9_000, lookupRemoteArtifact, createRemoteArtifact
    });
    await lookupStarted;
    updateMany.mockRejectedValueOnce(new Error("heartbeat database failure"));
    await vi.advanceTimersByTimeAsync(3_000);
    endLookup(null);
    expect(await publishing).toEqual({ status: "lease_lost", remoteArtifactId: null });
    expect(createRemoteArtifact).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a heartbeat whose DB response arrives after its computed lease expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    const { db, updateMany } = createStore();
    const originalUpdate = updateMany.getMockImplementation();
    if (!originalUpdate) throw new Error("Expected mock updateMany implementation");
    let unblockHeartbeat!: () => void;
    updateMany.mockImplementationOnce((args) => new Promise((resolve, reject) => {
      unblockHeartbeat = () => { void originalUpdate(args).then(resolve, reject); };
    }));
    let beginLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { beginLookup = resolve; });
    let endLookup!: (value: string | null) => void;
    const lookupRemoteArtifact = vi.fn(() => {
      beginLookup();
      return new Promise<string | null>((resolve) => { endLookup = resolve; });
    });
    const createRemoteArtifact = vi.fn().mockResolvedValue("should-not-post");
    const publishing = publishGitHubArtifactWithLease({
      key, db, now: t0, leaseMs: 9_000, lookupRemoteArtifact, createRemoteArtifact
    });
    await lookupStarted;
    await vi.advanceTimersByTimeAsync(13_000);
    endLookup(null);
    unblockHeartbeat();
    expect(await publishing).toEqual({ status: "lease_lost", remoteArtifactId: null });
    expect(createRemoteArtifact).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports loss during an in-flight POST and clears heartbeat timers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    const { db, get } = createStore();
    let beginPost!: () => void;
    const postStarted = new Promise<void>((resolve) => { beginPost = resolve; });
    let endPost!: (id: string) => void;
    const createRemoteArtifact = vi.fn(() => {
      beginPost();
      return new Promise<string>((resolve) => { endPost = resolve; });
    });
    const publishing = publishGitHubArtifactWithLease({
      key, db, now: t0, leaseMs: 9_000,
      lookupRemoteArtifact: vi.fn().mockResolvedValue(null), createRemoteArtifact
    });
    await postStarted;
    const row = get();
    if (!row) throw new Error("Expected claimed row");
    row.leaseToken = "new-owner-after-post-started";
    await vi.advanceTimersByTimeAsync(3_000);
    endPost("github-possibly-created");
    expect(await publishing).toEqual({
      status: "lease_lost", remoteArtifactId: "github-possibly-created"
    });
    expect(createRemoteArtifact).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears heartbeat before releasing when remote lookup throws", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    const { db, get } = createStore();
    await expect(publishGitHubArtifactWithLease({
      key, db, now: t0, leaseMs: 9_000,
      lookupRemoteArtifact: vi.fn().mockRejectedValue(new Error("GET failed")),
      createRemoteArtifact: vi.fn()
    })).rejects.toThrow("GET failed");
    expect(get()?.leaseToken).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
