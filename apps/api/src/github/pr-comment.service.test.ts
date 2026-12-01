import { describe, expect, it, vi } from "vitest";

import { RiskLevel } from "../generated/prisma/enums.js";
import type { MergeLensReport } from "../ai/report-schema.js";
import {
  GitHubRestIssueCommentClient,
  createMergeLensCommentMarker,
  findExistingMergeLensComment,
  postMergeLensComment,
  postOrUpdateMergeLensComment,
  renderMergeLensPrComment,
  type GitHubIssueCommentClient
} from "./pr-comment.service.js";

const report: MergeLensReport = {
  summary: "Payment API changed and requires careful review.",
  riskLevel: "High",
  mainRisks: ["Payment-related files were changed."],
  affectedModules: ["routes"],
  suggestedTests: ["payment.routes.test.ts"],
  reviewerChecklist: ["Review payment route behavior."],
  possibleBreakingChanges: ["Checkout payments may fail."],
  suggestedImprovements: ["Add regression tests."],
  finalRecommendation: "Review carefully before merge."
};

function createClientMock(
  comments: Array<{ id: number; body?: string | null; user?: { login: string; type: string } }>
): GitHubIssueCommentClient {
  return {
    listIssueComments: vi.fn().mockResolvedValue(comments),
    createIssueComment: vi.fn().mockResolvedValue({ id: 456 }),
    updateIssueComment: vi.fn().mockResolvedValue({ id: 123 })
  };
}

describe("PR comment service", () => {
  it("creates a stable hidden MergeLens marker", () => {
    expect(
      createMergeLensCommentMarker({
        repositoryId: "repository-uuid",
        pullRequestNumber: 42
      })
    ).toBe("<!-- mergelens:report repositoryId=repository-uuid pr=42 -->");
  });

  it("renders a structured GitHub PR comment from a validated report", () => {
    const body = renderMergeLensPrComment({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef1234567890",
      riskScore: 72,
      riskLevel: RiskLevel.HIGH,
      report
    });

    expect(body).toContain(
      "<!-- mergelens:report repositoryId=repository-uuid pr=42 -->"
    );
    expect(body).toContain("**Risk:** High (72/100)");
    expect(body).toContain("**Commit:** `abcdef123456`");
    expect(body).toContain("### Evidence-backed Findings");
    expect(body).toContain(
      "No source-anchored issues were found in the analyzed changes."
    );
    expect(body).toContain("### Reviewer Checklist");
    expect(body).toContain("- Review payment route behavior.");
  });

  it("renders concrete evidence-backed findings before generic risks", () => {
    const body = renderMergeLensPrComment({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef1234567890",
      riskScore: 90,
      riskLevel: RiskLevel.CRITICAL,
      report,
      evidenceFindings: [
        {
          code: "SQL_INJECTION",
          severity: "critical",
          category: "security",
          title: "SQL query is built from interpolated input",
          description: "Interpolated request input reaches SQL.",
          impact: "Request-controlled SQL can expose or modify data.",
          path: "server/routes.ts",
          line: 18,
          evidence: "const query = `SELECT * FROM users WHERE username = '${q}'`;",
          recommendation: "Use parameterized queries.",
          agentPrompt: "Fix the SQL injection by using a parameterized query.",
          fingerprint: "sql-injection:server/routes.ts:18",
          confidence: 0.92
        }
      ]
    });

    expect(body).toContain(
      "**CRITICAL - security - SQL query is built from interpolated input** (server/routes.ts:18)"
    );
    expect(body).toContain(
      "Evidence: `const query = \\`SELECT * FROM users WHERE username = '${q}'\\`;"
    );
    expect(body).not.toContain("### Fix All Findings With AI");
    expect(body).not.toContain("Copy one prompt for your IDE agent");
  });

  it("renders an autofix prompt workflow note when requested", () => {
    const body = renderMergeLensPrComment({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef1234567890",
      riskScore: 72,
      riskLevel: RiskLevel.HIGH,
      report,
      requestedAction: "autofix"
    });

    expect(body).toContain("Autofix requested, but remote autofix is disabled");
    expect(body).toContain("will not modify files");
  });

  it("finds an existing MergeLens comment by marker", () => {
    const marker = createMergeLensCommentMarker({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42
    });

    expect(
      findExistingMergeLensComment(
        [
          { id: 1, body: "unrelated" },
          { id: 2, body: `${marker}\nold report`, user: { login: "mergelens[bot]", type: "Bot" } }
        ],
        marker
      )
    ).toEqual({
      id: 2,
      body: `${marker}\nold report`,
      user: { login: "mergelens[bot]", type: "Bot" }
    });
  });

  it("does not trust user-authored or embedded report marker strings", () => {
    const marker = createMergeLensCommentMarker({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42
    });
    expect(findExistingMergeLensComment([
      { id: 1, body: marker, user: { login: "attacker", type: "User" } },
      { id: 2, body: "Quoted: " + marker, user: { login: "other[bot]", type: "Bot" } },
      { id: 3, body: marker, user: { login: "other[bot]", type: "Bot" } }
    ], marker)).toBeUndefined();
  });

  it("prefers the newest app-owned report when retry races produced several bot comments", () => {
    const marker = createMergeLensCommentMarker({
      repositoryId: "repository-uuid", pullRequestNumber: 42
    });
    expect(findExistingMergeLensComment([
      { id: 11, body: marker, user: { login: "mergelens[bot]", type: "Bot" } },
      { id: 19, body: marker, user: { login: "other[bot]", type: "Bot" } },
      { id: 15, body: marker, user: { login: "mergelens[bot]", type: "Bot" } }
    ], marker)?.id).toBe(15);
  });

  it("skips a redundant GitHub PATCH when the app-owned report is unchanged", async () => {
    const commentInput = {
      repositoryId: "repository-uuid", pullRequestNumber: 42,
      headSha: "abcdef1234567890", riskScore: 72,
      riskLevel: RiskLevel.HIGH, report
    };
    const body = renderMergeLensPrComment(commentInput);
    const client = createClientMock([{
      id: 123, body, user: { login: "mergelens[bot]", type: "Bot" }
    }]);
    await expect(postOrUpdateMergeLensComment({
      owner: "acme", repo: "checkout-service", client, ...commentInput
    })).resolves.toEqual({ action: "unchanged", commentId: "123" });
    expect(client.createIssueComment).not.toHaveBeenCalled();
    expect(client.updateIssueComment).not.toHaveBeenCalled();
  });

  it("updates an existing MergeLens PR comment", async () => {
    const marker = createMergeLensCommentMarker({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42
    });
    const client = createClientMock([{
      id: 123,
      body: `${marker}\nold report`,
      user: { login: "mergelens[bot]", type: "Bot" }
    }]);

    const result = await postOrUpdateMergeLensComment({
      owner: "acme",
      repo: "checkout-service",
      client,
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef1234567890",
      riskScore: 72,
      riskLevel: RiskLevel.HIGH,
      report
    });

    expect(result).toEqual({
      action: "updated",
      commentId: "123"
    });
    expect(client.createIssueComment).not.toHaveBeenCalled();
    expect(client.updateIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "checkout-service",
        commentId: 123,
        body: expect.stringContaining("MergeLens PR Analysis")
      })
    );
  });

  it("creates a MergeLens PR comment when no marker exists", async () => {
    const client = createClientMock([{ id: 1, body: "unrelated" }]);

    const result = await postOrUpdateMergeLensComment({
      owner: "acme",
      repo: "checkout-service",
      client,
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef1234567890",
      riskScore: 72,
      riskLevel: RiskLevel.HIGH,
      report
    });

    expect(result).toEqual({
      action: "created",
      commentId: "456"
    });
    expect(client.updateIssueComment).not.toHaveBeenCalled();
    expect(client.createIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "checkout-service",
        issueNumber: 42,
        body: expect.stringContaining(
          "<!-- mergelens:report repositoryId=repository-uuid pr=42 -->"
        )
      })
    );
  });

  it("creates a fresh MergeLens PR comment without editing older reports", async () => {
    const client = createClientMock([
      {
        id: 123,
        body: "<!-- mergelens:report repositoryId=repository-uuid pr=42 -->\nold report"
      }
    ]);

    const result = await postMergeLensComment({
      owner: "acme",
      repo: "checkout-service",
      client,
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef1234567890",
      riskScore: 72,
      riskLevel: RiskLevel.HIGH,
      report
    });

    expect(result).toEqual({
      action: "created",
      commentId: "456"
    });
    expect(client.listIssueComments).not.toHaveBeenCalled();
    expect(client.updateIssueComment).not.toHaveBeenCalled();
    expect(client.createIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "checkout-service",
        issueNumber: 42,
        body: expect.stringContaining("MergeLens PR Analysis")
      })
    );
  });

  it("uses GitHub REST issue comment endpoints", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: 1, body: "page 1" }]), {
          status: 200,
          headers: {
            link: '<https://api.github.com/page/2>; rel="next"'
          }
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: 2, body: "page 2" }]), {
          status: 200
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 3 }), {
          status: 201
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 4 }), {
          status: 200
        })
      );
    const client = new GitHubRestIssueCommentClient({
      token: "github-token",
      fetchImpl
    });

    await expect(
      client.listIssueComments({
        owner: "acme",
        repo: "checkout-service",
        issueNumber: 42
      })
    ).resolves.toEqual([
      { id: 1, body: "page 1" },
      { id: 2, body: "page 2" }
    ]);
    await expect(
      client.createIssueComment({
        owner: "acme",
        repo: "checkout-service",
        issueNumber: 42,
        body: "body"
      })
    ).resolves.toEqual({ id: 3 });
    await expect(
      client.updateIssueComment({
        owner: "acme",
        repo: "checkout-service",
        commentId: 3,
        body: "body"
      })
    ).resolves.toEqual({ id: 4 });

    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "https://api.github.com/repos/acme/checkout-service/issues/42/comments?per_page=100&page=1",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          authorization: "Bearer github-token"
        })
      })
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      3,
      "https://api.github.com/repos/acme/checkout-service/issues/42/comments",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ body: "body" })
      })
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      4,
      "https://api.github.com/repos/acme/checkout-service/issues/comments/3",
      expect.objectContaining({
        method: "PATCH"
      })
    );
  });
});
