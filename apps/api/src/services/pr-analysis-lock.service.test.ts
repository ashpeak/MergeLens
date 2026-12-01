import { describe, expect, it, vi } from "vitest";

import {
  createPrAnalysisAdvisoryLockKey,
  withPrAnalysisAdvisoryLock,
  type PrAnalysisLockSession
} from "./pr-analysis-lock.service.js";

const repositoryId = "12345678-1234-4234-8234-123456789abc";
const otherRepositoryId = "abc45678-1234-4234-8234-123456789abc";
const identity = { repositoryId, pullRequestNumber: 42 };

function createMockPgAdvisoryLockServer() {
  const owners = new Map<string, PrAnalysisLockSession>();
  const sessions: Array<PrAnalysisLockSession & {
    connect: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  }> = [];
  const createClient = () => {
    let connected = false;
    const client = {
      connect: vi.fn(async () => { connected = true; }),
      query: vi.fn(async (sql: string, params: string[]) => {
        if (!connected) throw new Error("Not connected");
        const [key] = params;
        if (sql === "SELECT pg_try_advisory_lock($1::bigint) AS locked") {
          const existing = owners.get(key!);
          if (!existing || existing === client) {
            owners.set(key!, client);
            return { rows: [{ locked: true }] };
          }
          return { rows: [{ locked: false }] };
        }
        if (sql === "SELECT pg_advisory_unlock($1::bigint) AS unlocked") {
          if (owners.get(key!) !== client) return { rows: [{ unlocked: false }] };
          owners.delete(key!);
          return { rows: [{ unlocked: true }] };
        }
        throw new Error("Unexpected mock SQL");
      }),
      end: vi.fn(async () => {
        connected = false;
        for (const [key, owner] of owners) {
          if (owner === client) owners.delete(key);
        }
      })
    };
    sessions.push(client);
    return client;
  };
  return { createClient, sessions, owners };
}

describe("PostgreSQL PR analysis advisory lock", () => {
  it("derives stable signed bigint key per repo and PR, independent of SHA", () => {
    const first = createPrAnalysisAdvisoryLockKey(identity);
    expect(first).toMatch(/^-?\d+$/);
    expect(BigInt(first)).toBeGreaterThanOrEqual(-(2n ** 63n));
    expect(BigInt(first)).toBeLessThan(2n ** 63n);
    expect(createPrAnalysisAdvisoryLockKey({ ...identity, repositoryId: repositoryId.toUpperCase() }))
      .toBe(first);
    expect(createPrAnalysisAdvisoryLockKey({ ...identity, pullRequestNumber: 43 })).not.toBe(first);
    expect(createPrAnalysisAdvisoryLockKey({ ...identity, repositoryId: otherRepositoryId })).not.toBe(first);
  });

  it.each([
    { repositoryId: "../path", pullRequestNumber: 42 },
    { repositoryId, pullRequestNumber: -1 },
    { repositoryId, pullRequestNumber: 0 },
    { repositoryId, pullRequestNumber: 1.5 },
    { repositoryId, pullRequestNumber: Number.MAX_SAFE_INTEGER + 1 }
  ])("rejects invalid lock identities before opening any PostgreSQL connection: %j", async (bad) => {
    const createClient = vi.fn();
    await expect(withPrAnalysisAdvisoryLock({
      ...bad, createClient, run: vi.fn()
    })).rejects.toThrow("Invalid PR analysis lock identity");
    expect(createClient).not.toHaveBeenCalled();
  });

  it("connects, acquires, holds through processing, unlocks, closes", async () => {
    const server = createMockPgAdvisoryLockServer();
    const run = vi.fn(async () => {
      expect(server.owners.size).toBe(1);
      expect(server.sessions[0]?.end).not.toHaveBeenCalled();
      return "completed";
    });
    expect(await withPrAnalysisAdvisoryLock({ ...identity,
      createClient: server.createClient, run
    })).toBe("completed");
    expect(run).toHaveBeenCalledOnce();
    const session = server.sessions[0]!;
    expect(session.connect).toHaveBeenCalledOnce();
    expect(session.query).toHaveBeenNthCalledWith(1,
      "SELECT pg_try_advisory_lock($1::bigint) AS locked", [createPrAnalysisAdvisoryLockKey(identity)]);
    expect(session.query).toHaveBeenNthCalledWith(2,
      "SELECT pg_advisory_unlock($1::bigint) AS unlocked", [createPrAnalysisAdvisoryLockKey(identity)]);
    expect(session.end).toHaveBeenCalledOnce();
    expect(server.owners.size).toBe(0);
  });

  it("serializes concurrent processes for the same PR across all head SHAs", async () => {
    const server = createMockPgAdvisoryLockServer();
    let resolveFirst: (() => void) | undefined;
    const pause = new Promise<void>((resolve) => { resolveFirst = resolve; });
    const started: string[] = [];
    const one = withPrAnalysisAdvisoryLock({ ...identity,
      createClient: server.createClient,
      run: async () => { started.push("first-start"); await pause; started.push("first-end"); return 1; }
    });
    await vi.waitFor(() => expect(started).toContain("first-start"));
    const two = withPrAnalysisAdvisoryLock({ ...identity,
      createClient: server.createClient,
      acquireTimeoutMs: 2_000, pollIntervalMs: 2,
      run: async () => { started.push("second-start"); return 2; }
    });
    await vi.waitFor(() => expect(server.sessions[1]?.query).toHaveBeenCalled());
    expect(started).toEqual(["first-start"]);
    resolveFirst!();
    await expect(one).resolves.toBe(1);
    await expect(two).resolves.toBe(2);
    expect(started).toEqual(["first-start", "first-end", "second-start"]);
    expect(server.sessions.every((session) => session.end.mock.calls.length === 1)).toBe(true);
    expect(server.owners.size).toBe(0);
  });

  it("allows unrelated repository/PR jobs to run concurrently", async () => {
    const server = createMockPgAdvisoryLockServer();
    let release: (() => void) | undefined;
    const pause = new Promise<void>((resolve) => { release = resolve; });
    const first = withPrAnalysisAdvisoryLock({ ...identity,
      createClient: server.createClient, run: () => pause
    });
    await vi.waitFor(() => expect(server.owners.size).toBe(1));
    const second = await withPrAnalysisAdvisoryLock({
      ...identity, pullRequestNumber: 43,
      createClient: server.createClient, run: async () => "independent"
    });
    expect(second).toBe("independent");
    expect(server.owners.size).toBe(1);
    release!();
    await first;
    expect(server.owners.size).toBe(0);
  });

  it("fails closed after bounded contention, never entering the second job", async () => {
    const server = createMockPgAdvisoryLockServer();
    let release: (() => void) | undefined;
    const pause = new Promise<void>((resolve) => { release = resolve; });
    const first = withPrAnalysisAdvisoryLock({ ...identity,
      createClient: server.createClient, run: () => pause
    });
    await vi.waitFor(() => expect(server.owners.size).toBe(1));
    let logicalClock = 0;
    const run = vi.fn();
    await expect(withPrAnalysisAdvisoryLock({ ...identity,
      createClient: server.createClient, run,
      acquireTimeoutMs: 100, pollIntervalMs: 20,
      now: () => logicalClock,
      sleep: async (milliseconds) => { logicalClock += milliseconds; }
    })).rejects.toThrow("PR analysis advisory lock acquisition timed out");
    expect(run).not.toHaveBeenCalled();
    expect(server.sessions[1]?.end).toHaveBeenCalledOnce();
    expect(server.owners.size).toBe(1);
    release!();
    await first;
    expect(server.owners.size).toBe(0);
  });

  it("preserves the thrown processing failure while unlocking and closing", async () => {
    const server = createMockPgAdvisoryLockServer();
    const problem = new Error("worker failed");
    await expect(withPrAnalysisAdvisoryLock({ ...identity,
      createClient: server.createClient, run: async () => { throw problem; }
    })).rejects.toBe(problem);
    expect(server.sessions[0]?.end).toHaveBeenCalledOnce();
    expect(server.owners.size).toBe(0);
  });

  it("closes and redacts PostgreSQL connection failures", async () => {
    const server = createMockPgAdvisoryLockServer();
    const connect = server.createClient();
    vi.mocked(connect.connect).mockRejectedValueOnce(new Error("postgresql://user:secret@host/connect failed"));
    await expect(withPrAnalysisAdvisoryLock({ ...identity,
      createClient: () => connect, run: vi.fn()
    })).rejects.toThrow("PR analysis advisory lock database operation failed");
    expect(connect.end).toHaveBeenCalledOnce();
  });

  it("closes and redacts PostgreSQL lock query failures", async () => {
    const server = createMockPgAdvisoryLockServer();
    const client = server.createClient();
    vi.mocked(client.query).mockRejectedValueOnce(new Error("postgresql://user:secret@host/query failed"));
    await expect(withPrAnalysisAdvisoryLock({ ...identity,
      createClient: () => client, run: vi.fn()
    })).rejects.toThrow("PR analysis advisory lock database operation failed");
    expect(client.end).toHaveBeenCalledOnce();
    expect(server.owners.size).toBe(0);
  });

  it("refuses to acknowledge successful work when advisory unlock was not confirmed", async () => {
    const server = createMockPgAdvisoryLockServer();
    const client = server.createClient();
    const query = client.query;
    vi.mocked(query).mockImplementation(async (sql, params) => {
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: false }] };
      return { rows: [{ locked: true }] };
    });
    await expect(withPrAnalysisAdvisoryLock({ ...identity,
      createClient: () => client, run: async () => "done"
    })).rejects.toThrow("PR analysis advisory lock cleanup failed");
    expect(client.end).toHaveBeenCalledOnce();
  });

  it("validates bounded acquisition and polling configuration before client creation", async () => {
    const createClient = vi.fn();
    await expect(withPrAnalysisAdvisoryLock({ ...identity, createClient,
      run: vi.fn(), acquireTimeoutMs: -1
    })).rejects.toThrow("Invalid PR analysis advisory lock configuration");
    await expect(withPrAnalysisAdvisoryLock({ ...identity, createClient,
      run: vi.fn(), pollIntervalMs: 0
    })).rejects.toThrow("Invalid PR analysis advisory lock configuration");
    expect(createClient).not.toHaveBeenCalled();
  });
});
