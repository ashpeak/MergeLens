import { describe, expect, it, vi } from "vitest";

import { AnalysisStatus, RiskLevel } from "../generated/prisma/enums.js";
import {
  recoverFailedGitHubPublications,
  recoverOneFailedPublication,
  startGitHubPublicationRecovery,
  type PublicationRecoveryPersistence,
  type RecoverableAnalysis
} from "./github-publication-recovery.service.js";

const clock = new Date("2026-10-30T12:00:00.000Z");
const previous = new Date(clock.getTime() - 10 * 60_000);

const report = {
  summary: "The previous review found a possible runtime regression.",
  riskLevel: "High",
  mainRisks: ["A null user may reach the new formatter."],
  affectedModules: ["account"],
  suggestedTests: ["src/user.test.ts"],
  reviewerChecklist: ["Confirm nullable input behavior."],
  possibleBreakingChanges: [],
  suggestedImprovements: [],
  finalRecommendation: "Review before merge."
};

function failedRun(overrides: Partial<RecoverableAnalysis> = {}): RecoverableAnalysis {
  return {
    id: "run-uuid",
    status: AnalysisStatus.COMMENT_FAILED,
    headSha: "a".repeat(40),
    riskScore: 75,
    riskLevel: RiskLevel.HIGH,
    updatedAt: previous,
    reportJson: { report },
    reviewFindings: [{
      code: "AI_LINE_VALIDATED_ISSUE",
      severity: "high",
      category: "correctness",
      title: "Nullable input",
      description: "A changed function dereferences nullable input.",
      impact: "The view can throw.",
      path: "src/user.ts",
      line: 17,
      evidence: "return user.name.toUpperCase();",
      recommendation: "Guard the input.",
      suggestedPatch: undefined,
      agentPrompt: "Investigate before editing.",
      fingerprint: "mld_" + "f".repeat(64),
      confidence: 0.94,
      source: "ai-line-validated"
    }],
    pullRequest: {
      number: 42,
      headSha: "a".repeat(40),
      state: "open",
      repository: {
        id: "12345678-1234-1234-1234-123456789abc",
        owner: "acme",
        name: "shop",
        isActive: true,
        installation: { githubInstallationId: BigInt(1234) }
      }
    },
    ...overrides
  };
}

function store(initial: RecoverableAnalysis = failedRun()) {
  let row: RecoverableAnalysis = structuredClone(initial);
  const findUnique = vi.fn(async () => structuredClone(row));
  const findMany = vi.fn(async () => [structuredClone(row)]);
  const updateMany = vi.fn(async ({ where, data }: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }) => {
    if (where.id !== row.id || (where.status && where.status !== row.status) ||
        (where.updatedAt instanceof Date &&
          where.updatedAt.getTime() !== row.updatedAt.getTime())) {
      return { count: 0 };
    }
    row = {
      ...row,
      ...data,
      updatedAt: clock
    } as RecoverableAnalysis;
    return { count: 1 };
  });
  const findDismissals = vi.fn().mockResolvedValue([]);
  return {
    db: {
      analysisRun: { findMany, findUnique, updateMany },
      reviewFindingDismissal: { findMany: findDismissals }
    } as PublicationRecoveryPersistence,
    findUnique, findMany, updateMany, findDismissals,
    get: () => row
  };
}

function dependencies(
  db: PublicationRecoveryPersistence,
  extras: Record<string, unknown> = {}
) {
  const getInstallationToken = vi.fn().mockResolvedValue("installation-token-for-tests");
  const poster = vi.fn().mockResolvedValue({
    commentId: "981", action: "unchanged"
  });
  const createPoster = vi.fn().mockResolvedValue(poster);
  const withLock = vi.fn(async ({ run }: { run: () => Promise<unknown> }) => run());
  return {
    db, now: () => clock, getInstallationToken, poster, createPoster,
    withLock, ...extras
  };
}

describe("durable publication-only recovery", () => {
  it("reposts persisted findings without re-running AI or generating another checkout", async () => {
    const { db, get, findDismissals } = store();
    const input = dependencies(db);
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("recovered");
    expect(input.getInstallationToken).toHaveBeenCalledWith(1234);
    expect(input.withLock).toHaveBeenCalledWith(expect.objectContaining({
      repositoryId: "12345678-1234-1234-1234-123456789abc",
      pullRequestNumber: 42
    }));
    expect(input.poster).toHaveBeenCalledWith(expect.objectContaining({
      headSha: "a".repeat(40),
      report: expect.objectContaining({ summary: report.summary }),
      evidenceFindings: [expect.objectContaining({ path: "src/user.ts" })],
      inlineEvidenceFindings: [expect.objectContaining({ line: 17 })],
      deliveryId: "publication-recovery:run-uuid:1"
    }));
    expect(findDismissals).toHaveBeenCalledOnce();
    expect(get()).toMatchObject({
      status: AnalysisStatus.COMPLETED,
      githubCommentId: "981",
      errorMessage: null
    });
  });

  it("never publishes a stale or uninstalled PR", async () => {
    const { db, get } = store(failedRun({
      pullRequest: {
        ...failedRun().pullRequest,
        headSha: "b".repeat(40)
      }
    }));
    const input = dependencies(db);
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("skipped");
    expect(input.getInstallationToken).not.toHaveBeenCalled();
    expect(input.poster).not.toHaveBeenCalled();
    expect(get().status).toBe(AnalysisStatus.SKIPPED);
  });

  it("records bounded attempts and a sanitized failure without leaking tokens", async () => {
    const { db, get } = store();
    const input = dependencies(db);
    input.poster.mockRejectedValue(new Error("secret-token from remote Github"));
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("failed");
    expect(get()).toMatchObject({
      status: AnalysisStatus.COMMENT_FAILED,
      errorMessage: "publication_recovery_failed",
      reportJson: {
        publicationRecovery: {
          attempts: 1,
          nextAttemptAt: new Date(clock.getTime() + 10 * 60_000).toISOString()
        }
      }
    });
    expect(JSON.stringify(get().reportJson)).not.toContain("secret-token");
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("deferred");
    expect(input.poster).toHaveBeenCalledTimes(1);
  });

  it("does not retry after the persisted finite recovery budget is exhausted", async () => {
    const { db } = store(failedRun({
      reportJson: { report, publicationRecovery: { attempts: 5, nextAttemptAt: previous.toISOString() } }
    }));
    const input = dependencies(db);
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("deferred");
    expect(input.getInstallationToken).not.toHaveBeenCalled();
  });

  it("does not claim while the analysis is still running normally", async () => {
    const { db } = store(failedRun({
      status: AnalysisStatus.RUNNING,
      updatedAt: new Date(clock.getTime() - 8 * 60_000)
    }));
    const input = dependencies(db);
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("deferred");
    expect(input.withLock).not.toHaveBeenCalled();
  });

  it("recovers a crash after report generation but before GitHub publication", async () => {
    const { db } = store(failedRun({
      status: AnalysisStatus.RUNNING,
      updatedAt: new Date(clock.getTime() - 25 * 60_000)
    }));
    const input = dependencies(db);
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("recovered");
    expect(input.poster).toHaveBeenCalledOnce();
  });

  it("ignores concurrent state changes before claiming the recovery attempt", async () => {
    const { db, updateMany } = store();
    updateMany.mockResolvedValueOnce({ count: 0 });
    const input = dependencies(db);
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("deferred");
    expect(input.getInstallationToken).not.toHaveBeenCalled();
  });

  it("preserves persisted evidence while excluding fingerprints dismissed by maintainers", async () => {
    const { db, findDismissals, get } = store();
    findDismissals.mockResolvedValue([{
      fingerprint: "mld_" + "f".repeat(64)
    }]);
    const input = dependencies(db);
    expect(await recoverOneFailedPublication("run-uuid", input)).toBe("recovered");
    expect(input.poster).toHaveBeenCalledWith(expect.objectContaining({
      evidenceFindings: [],
      inlineEvidenceFindings: []
    }));
    expect(get().reviewFindings).toHaveLength(1);
  });

  it("continues the batch after one row fails and does not leak errors", async () => {
    const { db } = store();
    const input = dependencies(db, {
      withLock: vi.fn().mockRejectedValue(new Error("private postgres connection detail"))
    });
    await expect(recoverFailedGitHubPublications(input)).resolves.toEqual({
      inspected: 1, recovered: 0, deferred: 0, failed: 1, skipped: 0
    });
  });

  it("coalesces overlapping recovery sweeps and stops safely", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const recover = vi.fn().mockReturnValue(pending);
    const controller = startGitHubPublicationRecovery({ recover, intervalMs: 60_000 });
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    const second = controller.runNow();
    expect(recover).toHaveBeenCalledOnce();
    release();
    await second;
    await controller.stop();
    await controller.runNow();
    expect(recover).toHaveBeenCalledOnce();
  });
});
