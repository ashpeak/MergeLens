import { describe, expect, it, vi } from "vitest";

import { RiskLevel } from "../generated/prisma/enums.js";
import type { ReviewForgeReport } from "../ai/report-schema.js";
import {
  GitHubRestIssueCommentClient,
  createReviewForgeCommentMarker,
  findExistingReviewForgeComment,
  postReviewForgeComment,
  postOrUpdateReviewForgeComment,
  renderReviewForgePrComment,
  type GitHubIssueCommentClient
} from "./pr-comment.service.js";

const report: ReviewForgeReport = {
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
  comments: Array<{ id: number; body?: string | null }>
): GitHubIssueCommentClient {
  return {
    listIssueComments: vi.fn().mockResolvedValue(comments),
    createIssueComment: vi.fn().mockResolvedValue({ id: 456 }),
    updateIssueComment: vi.fn().mockResolvedValue({ id: 123 })
  };
}

describe("PR comment service", () => {
  it("creates a stable hidden ReviewForge marker", () => {
    expect(
      createReviewForgeCommentMarker({
        repositoryId: "repository-uuid",
        pullRequestNumber: 42
      })
    ).toBe("<!-- reviewforge:report repositoryId=repository-uuid pr=42 -->");
  });

  it("renders a structured GitHub PR comment from a validated report", () => {
    const body = renderReviewForgePrComment({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef1234567890",
      riskScore: 72,
      riskLevel: RiskLevel.HIGH,
      report
    });

    expect(body).toContain(
      "<!-- reviewforge:report repositoryId=repository-uuid pr=42 -->"
    );
    expect(body).toContain("**Risk:** High (72/100)");
    expect(body).toContain("**Commit:** `abcdef123456`");
    expect(body).toContain("### Evidence-backed Findings");
    expect(body).toContain(
      "No evidence-backed defects were detected by static checks."
    );
    expect(body).toContain("### Reviewer Checklist");
    expect(body).toContain("- Review payment route behavior.");
  });

  it("renders concrete evidence-backed findings before generic risks", () => {
    const body = renderReviewForgePrComment({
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
          path: "server/routes.ts",
          line: 18,
          evidence: "const query = `SELECT * FROM users WHERE username = '${q}'`;",
          recommendation: "Use parameterized queries.",
          confidence: 0.92
        }
      ]
    });

    expect(body).toContain(
      "**CRITICAL SQL query is built from interpolated input** (server/routes.ts:18)"
    );
    expect(body).toContain(
      "Evidence: `const query = \\`SELECT * FROM users WHERE username = '${q}'\\`;"
    );
  });

  it("finds an existing ReviewForge comment by marker", () => {
    const marker = createReviewForgeCommentMarker({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42
    });

    expect(
      findExistingReviewForgeComment(
        [
          { id: 1, body: "unrelated" },
          { id: 2, body: `${marker}\nold report` }
        ],
        marker
      )
    ).toEqual({ id: 2, body: `${marker}\nold report` });
  });

  it("updates an existing ReviewForge PR comment", async () => {
    const marker = createReviewForgeCommentMarker({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42
    });
    const client = createClientMock([{ id: 123, body: `${marker}\nold report` }]);

    const result = await postOrUpdateReviewForgeComment({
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
        body: expect.stringContaining("ReviewForge PR Analysis")
      })
    );
  });

  it("creates a ReviewForge PR comment when no marker exists", async () => {
    const client = createClientMock([{ id: 1, body: "unrelated" }]);

    const result = await postOrUpdateReviewForgeComment({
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
          "<!-- reviewforge:report repositoryId=repository-uuid pr=42 -->"
        )
      })
    );
  });

  it("creates a fresh ReviewForge PR comment without editing older reports", async () => {
    const client = createClientMock([
      {
        id: 123,
        body: "<!-- reviewforge:report repositoryId=repository-uuid pr=42 -->\nold report"
      }
    ]);

    const result = await postReviewForgeComment({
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
        body: expect.stringContaining("ReviewForge PR Analysis")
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
