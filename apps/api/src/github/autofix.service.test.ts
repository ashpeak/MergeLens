import { describe, expect, it, vi } from "vitest";

import {
  GitHubRestAutofixClient,
  applyAutofixPatches,
  createMergeLensAutofixPullRequest
} from "./autofix.service.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";

function finding(overrides: Partial<EvidenceFinding> = {}): EvidenceFinding {
  return {
    code: "MISSING_AWAIT",
    severity: "medium",
    category: "correctness",
    title: "Async-looking side effect is not awaited",
    description: "Changed code calls a side effect without awaiting it.",
    impact: "Failures can become unhandled rejections.",
    path: "server/routes.ts",
    line: 2,
    evidence: "saveOrder(order);",
    recommendation: "Await the promise.",
    suggestedPatch: "  await saveOrder(order);",
    agentPrompt: "Fix the missing await.",
    fingerprint: "missing-await:server/routes.ts:2",
    confidence: 0.68,
    ...overrides
  };
}

describe("autofix service", () => {
  it("fails closed without reading or writing source, including unsafe paths", async () => {
    await expect(applyAutofixPatches({
      checkoutPath: "untrusted-checkout",
      evidenceFindings: [finding(), finding({ path: "../../sensitive.ts" })]
    })).resolves.toEqual([
      { applied: false, path: "server/routes.ts", line: 2, reason: "ast_validation_required" },
      { applied: false, path: "../../sensitive.ts", line: 2, reason: "ast_validation_required" }
    ]);
  });

  it("skips branch creation when no explicit safe patches exist", async () => {
    await expect(
      createMergeLensAutofixPullRequest({
        owner: "acme",
        repo: "checkout-service",
        pullRequestNumber: 42,
        baseBranch: "main",
        headSha: "abcdef",
        checkoutPath: "unused",
        token: "token",
        evidenceFindings: [
          finding({
            suggestedPatch: undefined
          })
        ],
        runGitCommand: vi.fn()
      })
    ).resolves.toEqual({
      status: "skipped",
      reason: "no_explicit_safe_patches",
      applicableFixCount: 0
    });
  });

  it("cannot push or create remote pull requests even with an injected Git runner/client", async () => {
    const runGitCommand = vi.fn();
    const createPullRequest = vi.fn();
    await expect(createMergeLensAutofixPullRequest({
      owner: "acme",
      repo: "checkout-service",
      pullRequestNumber: 42,
      baseBranch: "main",
      headSha: "a".repeat(40),
      checkoutPath: "untrusted-checkout",
      token: "github-token",
      evidenceFindings: [finding()],
      client: { createPullRequest },
      runGitCommand
    })).resolves.toEqual({
      status: "skipped", reason: "ast_validation_required", applicableFixCount: 1
    });
    expect(runGitCommand).not.toHaveBeenCalled();
    expect(createPullRequest).not.toHaveBeenCalled();
  });

  it("disables the direct REST autofix client without calling the network", async () => {
    const fetchImpl = vi.fn();
    const client = new GitHubRestAutofixClient({
      token: "github-token",
      fetchImpl
    });

    await expect(
      client.createPullRequest({
        owner: "acme",
        repo: "checkout-service",
        title: "MergeLens autofixes for PR #42",
        head: "mergelens/autofix/pr-42-abcdef",
        base: "main",
        body: "body"
      })
    ).rejects.toThrow("Remote autofix is disabled pending AST safety verification");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
