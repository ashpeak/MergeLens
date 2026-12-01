import { describe, expect, it, vi } from "vitest";

import type { LlmProvider } from "../ai/llm-client.js";
import type { ReportGenerationInput } from "../ai/prompt-builder.js";
import {
  createRepositoryReportGenerator,
  publishAnalysisCheckIfEnabled,
  processPrAnalysisQueueJob,
  type PrAnalysisQueueJob
} from "./analysis.processor.js";
import type { PrAnalysisLockSession } from "../services/pr-analysis-lock.service.js";

const reportInput = {} as ReportGenerationInput;
const generated = {
  provider: "mock" as const,
  isFallback: false,
  report: {
    summary: "Review completed.",
    riskLevel: "Low" as const,
    mainRisks: [],
    affectedModules: [],
    suggestedTests: [],
    reviewerChecklist: [],
    possibleBreakingChanges: [],
    suggestedImprovements: [],
    finalRecommendation: "Review normally."
  }
};

/** Tiny shared-state DB fixture: a lock belongs to exactly one session. */
function createMockPgAdvisoryLockServer() {
  const owners = new Map<string, PrAnalysisLockSession>();
  const sessions: Array<{
    connect: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  }> = [];
  const createClient = () => {
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string, params: string[]) => {
        const key = params[0]!;
        if (sql.includes("pg_try_advisory_lock")) {
          const heldBy = owners.get(key);
          if (!heldBy || heldBy === client) {
            owners.set(key, client);
            return { rows: [{ locked: true }] };
          }
          return { rows: [{ locked: false }] };
        }
        if (sql.includes("pg_advisory_unlock")) {
          const owned = owners.get(key) === client;
          if (owned) owners.delete(key);
          return { rows: [{ unlocked: owned }] };
        }
        throw new Error("Unexpected lock query in test");
      }),
      end: vi.fn(async () => {
        for (const [key, heldBy] of owners) {
          if (heldBy === client) owners.delete(key);
        }
      })
    };
    sessions.push(client);
    return client;
  };
  return { createClient, owners, sessions };
}

describe("repository-selected AI routing", () => {
  it("uses the selected repository BYOK key instead of the platform provider", async () => {
    const selected = {
      provider: "openai_compatible" as const,
      baseUrl: "https://api.provider.com/v1",
      model: "advanced-review-model",
      apiKey: "test-secret-not-real"
    };
    const provider = { name: "openai", generateReport: vi.fn() } as LlmProvider;
    const resolveCredential = vi.fn().mockResolvedValue(selected);
    const makeProvider = vi.fn().mockReturnValue(provider);
    const generateReport = vi.fn().mockResolvedValue(generated);
    const generate = createRepositoryReportGenerator("repo-one", {
      resolveCredential,
      makeProvider,
      generateReport
    });

    await generate(reportInput);
    await generate(reportInput);

    expect(resolveCredential).toHaveBeenCalledTimes(1);
    expect(resolveCredential).toHaveBeenCalledWith("repo-one");
    expect(makeProvider).toHaveBeenCalledWith("openai", {
      openAiCompatible: {
        baseUrl: selected.baseUrl,
        model: selected.model,
        apiKey: selected.apiKey
      }
    });
    expect(generateReport).toHaveBeenCalledWith(reportInput, provider);
  });

  it("uses the existing platform configuration when no BYOK key is selected", async () => {
    const makeProvider = vi.fn();
    const generateReport = vi.fn().mockResolvedValue(generated);
    const generate = createRepositoryReportGenerator("repo-two", {
      resolveCredential: vi.fn().mockResolvedValue(null),
      makeProvider,
      generateReport
    });

    await generate(reportInput);
    expect(makeProvider).not.toHaveBeenCalled();
    expect(generateReport).toHaveBeenCalledWith(reportInput);
  });

  it("does not fall back to platform AI if selected BYOK key fails to decrypt", async () => {
    const generateReport = vi.fn();
    const generate = createRepositoryReportGenerator("repo-three", {
      resolveCredential: vi.fn().mockRejectedValue(new Error("decryption_failed")),
      generateReport
    });

    await expect(generate(reportInput)).rejects.toThrow("decryption_failed");
    expect(generateReport).not.toHaveBeenCalled();
  });
});

describe("opt-in GitHub Check Runs", () => {
  const payload = {
    installationId: 123,
    repositoryId: "repository-uuid",
    owner: "acme",
    repo: "checkout-service",
    pullRequestNumber: 42,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    deliveryId: "test-delivery"
  };
  const checkClient = {
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn()
  };

  it("does not write checks without explicit permission opt-in", async () => {
    const publish = vi.fn();
    const result = await publishAnalysisCheckIfEnabled({
      payload,
      result: { status: "completed", analysisRunId: "analysis-uuid" },
      installationToken: "test-token",
      enabled: false,
      appId: 123,
      publish,
      client: checkClient
    });
    expect(result).toEqual({ action: "skipped", reason: "checks_not_enabled" });
    expect(publish).not.toHaveBeenCalled();
  });

  it("reports successful complete reviews without posting for skipped jobs", async () => {
    const publish = vi.fn().mockResolvedValue({ action: "created", checkRunId: "10" });
    await publishAnalysisCheckIfEnabled({
      payload,
      result: { status: "completed", analysisRunId: "analysis-uuid" },
      installationToken: "test-token",
      enabled: true,
      appId: 123,
      publish,
      client: checkClient
    });
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      owner: "acme",
      repo: "checkout-service",
      headSha: "a".repeat(40),
      status: "completed",
      conclusion: "success",
      enabled: true
    }));
    publish.mockClear();
    await publishAnalysisCheckIfEnabled({
      payload,
      result: {
        status: "skipped",
        analysisRunId: "analysis-uuid",
        reason: "repository_inactive_before_analysis"
      },
      installationToken: "test-token",
      enabled: true,
      appId: 123,
      publish,
      client: checkClient
    });
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("PR analysis queue PostgreSQL lock boundary", () => {
  const repositoryId = "12345678-1234-4234-8234-123456789abc";
  const job = (headSha: string, pullRequestNumber = 42) => ({
    data: { repositoryId, pullRequestNumber, headSha }
  }) as PrAnalysisQueueJob;
  const success = { status: "completed", analysisRunId: "run-uuid" } as const;

  it("holds a dedicated session lock through the entire injected processor", async () => {
    const server = createMockPgAdvisoryLockServer();
    const processUnlocked = vi.fn(async (received: PrAnalysisQueueJob) => {
      expect(received.data.headSha).toBe("a".repeat(40));
      expect(server.owners.size).toBe(1);
      expect(server.sessions[0]?.end).not.toHaveBeenCalled();
      return success;
    });
    await expect(processPrAnalysisQueueJob(job("a".repeat(40)), {
      createLockClient: server.createClient,
      processUnlocked
    })).resolves.toEqual(success);
    expect(processUnlocked).toHaveBeenCalledOnce();
    expect(server.sessions[0]?.end).toHaveBeenCalledOnce();
    expect(server.owners.size).toBe(0);
  });

  it("serializes different SHA force jobs targeting the same PR", async () => {
    const server = createMockPgAdvisoryLockServer();
    const visited: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const pause = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const processUnlocked = vi.fn(async (received: PrAnalysisQueueJob) => {
      visited.push("enter-" + received.data.headSha[0]);
      if (received.data.headSha.startsWith("a")) await pause;
      visited.push("leave-" + received.data.headSha[0]);
      return success;
    });
    const first = processPrAnalysisQueueJob(job("a".repeat(40)), {
      createLockClient: server.createClient, processUnlocked
    });
    await vi.waitFor(() => expect(visited).toContain("enter-a"));
    const second = processPrAnalysisQueueJob(job("b".repeat(40)), {
      createLockClient: server.createClient, processUnlocked,
      acquireTimeoutMs: 2_000, pollIntervalMs: 1
    });
    await vi.waitFor(() => expect(server.sessions[1]?.query).toHaveBeenCalled());
    expect(visited).toEqual(["enter-a"]);
    releaseFirst!();
    await expect(first).resolves.toEqual(success);
    await expect(second).resolves.toEqual(success);
    expect(visited).toEqual(["enter-a", "leave-a", "enter-b", "leave-b"]);
    expect(server.sessions.every((session) => session.end.mock.calls.length === 1)).toBe(true);
  });

  it("never calls external processor on lock acquisition failure", async () => {
    const server = createMockPgAdvisoryLockServer();
    let release: (() => void) | undefined;
    const pause = new Promise<void>((resolve) => { release = resolve; });
    const first = processPrAnalysisQueueJob(job("a".repeat(40)), {
      createLockClient: server.createClient,
      processUnlocked: async () => { await pause; return success; }
    });
    await vi.waitFor(() => expect(server.owners.size).toBe(1));
    const deniedProcessor = vi.fn().mockResolvedValue(success);
    await expect(processPrAnalysisQueueJob(job("b".repeat(40)), {
      createLockClient: server.createClient,
      processUnlocked: deniedProcessor,
      acquireTimeoutMs: 1, pollIntervalMs: 1
    })).rejects.toThrow("PR analysis advisory lock acquisition timed out");
    expect(deniedProcessor).not.toHaveBeenCalled();
    expect(server.sessions[1]?.end).toHaveBeenCalledOnce();
    release!();
    await first;
  });

  it("releases the lock after failures inside the processor and lets a new SHA retry", async () => {
    const server = createMockPgAdvisoryLockServer();
    const failure = new Error("publication failed");
    await expect(processPrAnalysisQueueJob(job("a".repeat(40)), {
      createLockClient: server.createClient,
      processUnlocked: async () => { throw failure; }
    })).rejects.toBe(failure);
    expect(server.owners.size).toBe(0);
    expect(server.sessions[0]?.end).toHaveBeenCalledOnce();
    await expect(processPrAnalysisQueueJob(job("b".repeat(40)), {
      createLockClient: server.createClient,
      processUnlocked: async () => success
    })).resolves.toEqual(success);
  });
});
