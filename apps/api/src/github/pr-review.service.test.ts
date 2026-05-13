import { describe, expect, it, vi } from "vitest";

import {
  GitHubRestPullRequestReviewClient,
  buildReviewForgeInlineComments,
  postReviewForgeInlineReview,
  type GitHubPullRequestReviewClient
} from "./pr-review.service.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";

function finding(overrides: Partial<EvidenceFinding> = {}): EvidenceFinding {
  return {
    code: "SQL_INJECTION",
    severity: "critical",
    category: "security",
    title: "SQL query is built from interpolated input",
    description: "Changed code interpolates request input into SQL.",
    path: "server/routes.ts",
    line: 18,
    evidence: "const sql = `SELECT * FROM users WHERE id = ${req.query.id}`;",
    recommendation: "Use a parameterized query.",
    confidence: 0.92,
    ...overrides
  };
}

describe("PR review service", () => {
  it("builds inline comments only from unique evidence-backed changed lines", () => {
    const comments = buildReviewForgeInlineComments({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef",
      evidenceFindings: [
        finding({ line: 18, confidence: 0.92 }),
        finding({
          code: "UNSAFE_ANY_ESCAPE",
          severity: "medium",
          category: "correctness",
          title: "Type safety bypass added",
          line: 18,
          confidence: 0.7
        }),
        finding({
          code: "SECRET_EXPOSURE",
          severity: "critical",
          title: "Endpoint exposes environment values",
          line: 8,
          confidence: 0.98,
          evidence: "return res.json(process.env);"
        }),
        finding({ line: 0 })
      ]
    });

    expect(comments).toHaveLength(2);
    expect(comments[0]).toMatchObject({
      path: "server/routes.ts",
      line: 8,
      side: "RIGHT"
    });
    expect(comments[0]?.body).toContain("<!-- reviewforge:inline");
    expect(comments[0]?.body).toContain(
      "**ReviewForge: Endpoint exposes environment values**"
    );
    expect(comments[1]).toMatchObject({
      path: "server/routes.ts",
      line: 18,
      side: "RIGHT"
    });
  });

  it("caps inline review comments to avoid noisy reviews", () => {
    const comments = buildReviewForgeInlineComments({
      repositoryId: "repository-uuid",
      pullRequestNumber: 42,
      headSha: "abcdef",
      evidenceFindings: Array.from({ length: 15 }, (_, index) =>
        finding({
          line: index + 1,
          confidence: 0.9 - index / 100
        })
      )
    });

    expect(comments).toHaveLength(10);
  });

  it("skips GitHub review creation when no evidence findings exist", async () => {
    const client: GitHubPullRequestReviewClient = {
      createPullRequestReview: vi.fn()
    };

    await expect(
      postReviewForgeInlineReview({
        owner: "acme",
        repo: "checkout-service",
        client,
        repositoryId: "repository-uuid",
        pullRequestNumber: 42,
        headSha: "abcdef",
        evidenceFindings: []
      })
    ).resolves.toEqual({
      action: "skipped",
      reviewId: null,
      inlineCommentCount: 0
    });
    expect(client.createPullRequestReview).not.toHaveBeenCalled();
  });

  it("creates a GitHub pull request review with inline comments", async () => {
    const client: GitHubPullRequestReviewClient = {
      createPullRequestReview: vi.fn().mockResolvedValue({ id: 987 })
    };

    await expect(
      postReviewForgeInlineReview({
        owner: "acme",
        repo: "checkout-service",
        client,
        repositoryId: "repository-uuid",
        pullRequestNumber: 42,
        headSha: "abcdef",
        evidenceFindings: [finding()]
      })
    ).resolves.toEqual({
      action: "created",
      reviewId: "987",
      inlineCommentCount: 1
    });
    expect(client.createPullRequestReview).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "checkout-service",
        pullRequestNumber: 42,
        commitId: "abcdef",
        body: expect.stringContaining("reviewforge:inline-review"),
        comments: [
          expect.objectContaining({
            path: "server/routes.ts",
            line: 18,
            side: "RIGHT",
            body: expect.stringContaining("Use a parameterized query.")
          })
        ]
      })
    );
  });

  it("uses GitHub REST pull request review endpoints", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 123 }), {
        status: 201
      })
    );
    const client = new GitHubRestPullRequestReviewClient({
      token: "github-token",
      fetchImpl
    });

    await expect(
      client.createPullRequestReview({
        owner: "acme",
        repo: "checkout-service",
        pullRequestNumber: 42,
        commitId: "abcdef",
        body: "Review body",
        comments: [
          {
            path: "server/routes.ts",
            line: 18,
            side: "RIGHT",
            body: "Inline body"
          }
        ]
      })
    ).resolves.toEqual({ id: 123 });

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/checkout-service/pulls/42/reviews",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer github-token"
        }),
        body: JSON.stringify({
          commit_id: "abcdef",
          event: "COMMENT",
          body: "Review body",
          comments: [
            {
              path: "server/routes.ts",
              line: 18,
              side: "RIGHT",
              body: "Inline body"
            }
          ]
        })
      })
    );
  });
});
