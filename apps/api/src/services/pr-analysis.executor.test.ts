import { describe, expect, it, vi } from "vitest";

import { RiskLevel } from "../generated/prisma/enums.js";
import type { ParsedFileChange } from "../diff/diff-parser.js";
import { renderMergeLensPrComment } from "../github/pr-comment.service.js";
import type { GitHubPublicationKey } from "./github-publication-lease.service.js";
import type { publishGitHubArtifactWithLease } from "./github-publication-lease.service.js";
import {
  createGitHubPrCommentPoster,
  createRemoteAutofixWhenAllowed,
  isPrSnapshotCurrent,
  isRemoteAutofixEnabled,
  suggestTestsFromChangedFiles
} from "./pr-analysis.executor.js";

function change(overrides: Partial<ParsedFileChange>): ParsedFileChange {
  return {
    path: "src/components/button.tsx",
    status: "modified",
    additions: 4,
    deletions: 2,
    totalChanges: 6,
    isTestFile: false,
    isConfigFile: false,
    isMigrationFile: false,
    isDependencyFile: false,
    riskTags: [],
    ...overrides
  };
}

describe("PR analysis executor", () => {
  const reviewInput = {
    owner: "acme",
    repo: "checkout-service",
    repositoryId: "83e208d8-b463-4e29-8493-82106f1884e1",
    pullRequestNumber: 42,
    headSha: "a".repeat(40),
    riskScore: 60,
    riskLevel: RiskLevel.HIGH,
    report: {
      summary: "Review completed.",
      riskLevel: "High" as const,
      mainRisks: [], affectedModules: [], suggestedTests: [],
      reviewerChecklist: [], possibleBreakingChanges: [],
      suggestedImprovements: [], finalRecommendation: "Check before merging."
    }
  };

  it("reconciles a previously completed bot summary without creating another GitHub comment", async () => {
    const issueClient = {
      listIssueComments: vi.fn().mockResolvedValue([{
        id: 31,
        user: { login: "mergelens[bot]", type: "Bot" },
        body: renderMergeLensPrComment(reviewInput)
      }]),
      createIssueComment: vi.fn(),
      updateIssueComment: vi.fn()
    };
    const reviewClient = {
      listPullRequestReviews: vi.fn(),
      listPullRequestReviewComments: vi.fn(),
      createPullRequestReview: vi.fn()
    };
    const publisher: typeof publishGitHubArtifactWithLease = async ({
      key, lookupRemoteArtifact, createRemoteArtifact
    }) => {
      expect(key).toMatchObject({
        repositoryId: reviewInput.repositoryId,
        pullRequestNumber: 42,
        headSha: "a".repeat(40),
        kind: "review"
      } satisfies GitHubPublicationKey);
      const artifact = await lookupRemoteArtifact();
      if (artifact) return { status: "recovered", remoteArtifactId: artifact };
      return { status: "published", remoteArtifactId: await createRemoteArtifact() };
    };
    const poster = await createGitHubPrCommentPoster(100, "test-token", {
      issueClient, reviewClient, publisher,
      getCurrentPrSnapshot: async () => ({
        state: "open", head: { sha: reviewInput.headSha }, base: { sha: "b".repeat(40) }
      })
    });
    await expect(poster(reviewInput)).resolves.toEqual({
      action: "unchanged",
      commentId: "31"
    });
    expect(issueClient.createIssueComment).not.toHaveBeenCalled();
    expect(issueClient.updateIssueComment).not.toHaveBeenCalled();
    expect(reviewClient.createPullRequestReview).not.toHaveBeenCalled();
  });

  it("completes a missing inline review after a previous summary-only partial post", async () => {
    const finding = {
      code: "SQL_INJECTION" as const, severity: "high" as const,
      category: "security" as const, title: "Unsafe SQL query",
      description: "Request input reaches interpolation", impact: "Unexpected query execution",
      path: "src/query.ts", line: 5, evidence: "db.query(sql);",
      recommendation: "Parameterize query", agentPrompt: "Investigate", fingerprint: "safe-opaque-fingerprint",
      confidence: 0.95
    };
    const issueClient = {
      listIssueComments: vi.fn().mockResolvedValue([{
        id: 31,
        user: { login: "mergelens[bot]", type: "Bot" },
        body: renderMergeLensPrComment({ ...reviewInput, evidenceFindings: [finding] })
      }]),
      createIssueComment: vi.fn(),
      updateIssueComment: vi.fn().mockResolvedValue({ id: 31 })
    };
    const reviewClient = {
      listPullRequestReviews: vi.fn().mockResolvedValue([]),
      listPullRequestReviewComments: vi.fn().mockResolvedValue([]),
      createPullRequestReview: vi.fn().mockResolvedValue({ id: 46 })
    };
    const publisher: typeof publishGitHubArtifactWithLease = async ({
      lookupRemoteArtifact, createRemoteArtifact
    }) => {
      expect(await lookupRemoteArtifact()).toBeNull();
      return { status: "published", remoteArtifactId: await createRemoteArtifact() };
    };
    const poster = await createGitHubPrCommentPoster(100, "test-token", {
      issueClient, reviewClient, publisher,
      getCurrentPrSnapshot: async () => ({
        state: "open", head: { sha: reviewInput.headSha }, base: { sha: "b".repeat(40) }
      })
    });
    await expect(poster({ ...reviewInput, evidenceFindings: [finding] })).resolves.toEqual({
      action: "unchanged",
      commentId: "31"
    });
    expect(reviewClient.createPullRequestReview).toHaveBeenCalledOnce();
    expect(issueClient.createIssueComment).not.toHaveBeenCalled();
    expect(issueClient.updateIssueComment).not.toHaveBeenCalled();
  });

  it("refreshes an improved same-SHA review on a distinct authorized recheck delivery", async () => {
    const original = {
      ...reviewInput,
      deliveryId: "recheck-github-delivery-2",
      report: { ...reviewInput.report, summary: "Rechecked with an updated finding." }
    };
    const previousBody = renderMergeLensPrComment(reviewInput);
    const issueClient = {
      listIssueComments: vi.fn().mockResolvedValue([{
        id: 31,
        user: { login: "mergelens[bot]", type: "Bot" },
        body: previousBody
      }]),
      createIssueComment: vi.fn(),
      updateIssueComment: vi.fn().mockResolvedValue({ id: 31 })
    };
    const reviewClient = {
      listPullRequestReviews: vi.fn(),
      listPullRequestReviewComments: vi.fn(),
      createPullRequestReview: vi.fn()
    };
    let publicationKind = "";
    const publisher: typeof publishGitHubArtifactWithLease = async ({
      key, lookupRemoteArtifact, createRemoteArtifact
    }) => {
      publicationKind = key.kind;
      expect(await lookupRemoteArtifact()).toBeNull();
      return { status: "published", remoteArtifactId: await createRemoteArtifact() };
    };
    const poster = await createGitHubPrCommentPoster(100, "test-token", {
      issueClient, reviewClient, publisher,
      getCurrentPrSnapshot: async () => ({
        state: "open", head: { sha: reviewInput.headSha }, base: { sha: "b".repeat(40) }
      })
    });
    expect(await poster(original)).toMatchObject({ commentId: "31" });
    expect(publicationKind).toMatch(/^review_[a-f0-9]{24}$/);
    expect(issueClient.updateIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({ commentId: 31, body: renderMergeLensPrComment(original) })
    );
    expect(issueClient.createIssueComment).not.toHaveBeenCalled();
  });

  it("refuses a stale-head GitHub summary mutation after remote PR synchronization", async () => {
    const issueClient = {
      listIssueComments: vi.fn().mockResolvedValue([]),
      createIssueComment: vi.fn().mockResolvedValue({ id: 30 }),
      updateIssueComment: vi.fn()
    };
    const reviewClient = {
      listPullRequestReviews: vi.fn(),
      listPullRequestReviewComments: vi.fn(),
      createPullRequestReview: vi.fn()
    };
    const publisher: typeof publishGitHubArtifactWithLease = async ({
      createRemoteArtifact
    }) => ({ status: "published", remoteArtifactId: await createRemoteArtifact() });
    const poster = await createGitHubPrCommentPoster(100, "test-token", {
      issueClient, reviewClient, publisher,
      getCurrentPrSnapshot: async () => ({
        state: "open",
        head: { sha: "b".repeat(40) },
        base: { sha: "c".repeat(40) }
      })
    });
    await expect(poster(reviewInput)).rejects.toThrow("pr_head_changed_before_github_write");
    expect(issueClient.createIssueComment).not.toHaveBeenCalled();
    expect(issueClient.updateIssueComment).not.toHaveBeenCalled();
    expect(reviewClient.createPullRequestReview).not.toHaveBeenCalled();
  });

  it("rejects changed heads, base commits and closed PR snapshots", () => {
    const snapshot = {
      state: "open",
      head: { sha: "sha-one" },
      base: { sha: "base-one" }
    };
    expect(isPrSnapshotCurrent(snapshot, { headSha: "sha-one", baseSha: "base-one" })).toBe(true);
    expect(isPrSnapshotCurrent(snapshot, { headSha: "sha-two", baseSha: "base-one" })).toBe(false);
    expect(isPrSnapshotCurrent(snapshot, { headSha: "sha-one", baseSha: "base-two" })).toBe(false);
    expect(isPrSnapshotCurrent({ ...snapshot, state: "closed" }, { headSha: "sha-one" })).toBe(false);
  });

  const autofixInput = {
    owner: "acme",
    repo: "checkout-service",
    pullRequestNumber: 42,
    baseBranch: "main",
    headSha: "abcdef0123456789",
    checkoutPath: "unused",
    token: "unused",
    evidenceFindings: []
  };

  it("keeps GitHub-writing autofix disabled unless explicitly opted in", async () => {
    const createPullRequest = vi.fn();
    vi.stubEnv("MERGELENS_ENABLE_REMOTE_AUTOFIX", "");

    try {
      expect(isRemoteAutofixEnabled()).toBe(false);
      expect(isRemoteAutofixEnabled("TRUE")).toBe(false);
      expect(isRemoteAutofixEnabled("1")).toBe(false);
      await expect(
        createRemoteAutofixWhenAllowed(autofixInput, { createPullRequest })
      ).resolves.toEqual({
        status: "skipped",
        reason: "remote_autofix_disabled",
        applicableFixCount: 0
      });
      expect(createPullRequest).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("allows a remote autofix call only after an explicit enable", async () => {
    const expectedResult = {
      status: "created" as const,
      branchName: "mergelens/autofix/pr-42-abcdef01",
      pullRequestUrl: "https://github.com/acme/checkout-service/pull/99",
      appliedFixCount: 1
    };
    const createPullRequest = vi.fn().mockResolvedValue(expectedResult);

    expect(isRemoteAutofixEnabled("true")).toBe(true);
    await expect(
      createRemoteAutofixWhenAllowed(autofixInput, {
        enabled: true,
        createPullRequest
      })
    ).resolves.toEqual(expectedResult);
    expect(createPullRequest).toHaveBeenCalledOnce();
    expect(createPullRequest).toHaveBeenCalledWith(autofixInput);
  });

  it("suggests targeted tests only for behavior-sensitive source changes", () => {
    expect(
      suggestTestsFromChangedFiles([
        change({
          path: "client/src/pages/Chat.tsx",
          totalChanges: 18
        }),
        change({
          path: "server/routes.ts",
          totalChanges: 8,
          riskTags: ["api-route"]
        }),
        change({
          path: "package-lock.json",
          isDependencyFile: true,
          riskTags: ["dependency"]
        }),
        change({
          path: ".github/workflows/ci.yml",
          isConfigFile: true,
          riskTags: ["config"]
        }),
        change({
          path: "src/components/button.test.tsx",
          isTestFile: true
        })
      ])
    ).toEqual([
      "client/src/pages/Chat.test.tsx",
      "server/routes.test.ts"
    ]);
  });
});
