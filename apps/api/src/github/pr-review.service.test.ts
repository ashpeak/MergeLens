import { describe, expect, it, vi } from "vitest";

import {
  GitHubRestPullRequestReviewClient,
  buildMergeLensInlineComments,
  postMergeLensInlineReview,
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
    impact: "Request-controlled SQL can expose or modify data.",
    path: "server/routes.ts",
    line: 18,
    evidence: "const sql = `SELECT * FROM users WHERE id = ${req.query.id}`;",
    recommendation: "Use a parameterized query.",
    agentPrompt: "Fix the SQL injection by using a parameterized query.",
    fingerprint: "sql-injection:server/routes.ts:18",
    confidence: 0.92,
    ...overrides
  };
}

describe("PR review service", () => {
  it("builds inline comments only from unique evidence-backed changed lines", () => {
    const comments = buildMergeLensInlineComments({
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
    expect(comments[0]?.body).toContain("<!-- mergelens:inline");
    expect(comments[0]?.body).toContain(
      "### Endpoint exposes environment values"
    );
    expect(comments[0]?.body).not.toContain("Prompt for AI Agents");
    expect(comments[1]).toMatchObject({
      path: "server/routes.ts",
      line: 18,
      side: "RIGHT"
    });
  });

  it("caps inline review comments to avoid noisy reviews", () => {
    const comments = buildMergeLensInlineComments({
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
      listPullRequestReviews: vi.fn(),
      listPullRequestReviewComments: vi.fn(),
      createPullRequestReview: vi.fn()
    };

    await expect(
      postMergeLensInlineReview({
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
      listPullRequestReviews: vi.fn().mockResolvedValue([]),
      listPullRequestReviewComments: vi.fn().mockResolvedValue([]),
      createPullRequestReview: vi.fn().mockResolvedValue({ id: 987 })
    };

    await expect(
      postMergeLensInlineReview({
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
        body: expect.stringContaining("mergelens:inline-review"),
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

  it("does not repost an existing bot inline review for the same commit", async () => {
    const client: GitHubPullRequestReviewClient = {
      listPullRequestReviews: vi.fn().mockResolvedValue([{
        id: 125,
        commit_id: "abcdef",
        user: { login: "mergelens[bot]", type: "Bot" },
        body: "<!-- mergelens:inline-review repositoryId=repository-uuid pr=42 -->\nold review"
      }]),
      listPullRequestReviewComments: vi.fn().mockResolvedValue([{
        id: 126, pull_request_review_id: 125,
        commit_id: "abcdef", path: "server/routes.ts",
        body: buildMergeLensInlineComments({
          repositoryId: "repository-uuid", pullRequestNumber: 42,
          headSha: "abcdef", evidenceFindings: [finding()]
        })[0]?.body
      }]),
      createPullRequestReview: vi.fn()
    };
    await expect(postMergeLensInlineReview({
      owner: "acme", repo: "checkout-service", client,
      repositoryId: "repository-uuid", pullRequestNumber: 42,
      headSha: "abcdef", evidenceFindings: [finding()]
    })).resolves.toEqual({ action: "existing", reviewId: "125", inlineCommentCount: 1 });
    expect(client.createPullRequestReview).not.toHaveBeenCalled();
  });

  it("publishes only newly discovered fingerprints when the same commit is rechecked", async () => {
    const existing = finding();
    const newFinding = finding({
      code: "MISSING_VALIDATION", line: 24, fingerprint: "new-review-fingerprint",
      title: "Newly detected validation issue"
    });
    const previousBody = buildMergeLensInlineComments({
      repositoryId: "repository-uuid", pullRequestNumber: 42,
      headSha: "abcdef", evidenceFindings: [existing]
    })[0]?.body;
    const client: GitHubPullRequestReviewClient = {
      listPullRequestReviews: vi.fn().mockResolvedValue([{
        id: 125, commit_id: "abcdef", user: { type: "Bot" },
        body: "<!-- mergelens:inline-review repositoryId=repository-uuid pr=42 -->"
      }]),
      listPullRequestReviewComments: vi.fn().mockResolvedValue([{
        id: 126, pull_request_review_id: 125, commit_id: "abcdef",
        path: "server/routes.ts", body: previousBody
      }]),
      createPullRequestReview: vi.fn().mockResolvedValue({ id: 130 })
    };
    await expect(postMergeLensInlineReview({
      owner: "acme", repo: "checkout-service", client,
      repositoryId: "repository-uuid", pullRequestNumber: 42,
      headSha: "abcdef", evidenceFindings: [existing, newFinding]
    })).resolves.toEqual({ action: "created", reviewId: "130", inlineCommentCount: 1 });
    expect(client.createPullRequestReview).toHaveBeenCalledWith(expect.objectContaining({
      comments: [expect.objectContaining({
        line: 24, body: expect.stringContaining("fingerprint=new-review-fingerprint")
      })]
    }));
  });

  it("coalesces concurrent publication attempts for the same pull request and SHA", async () => {
    let release!: (value: { id: number }) => void;
    const barrier = new Promise<{ id: number }>((resolve) => { release = resolve; });
    const client: GitHubPullRequestReviewClient = {
      listPullRequestReviews: vi.fn().mockResolvedValue([]),
      listPullRequestReviewComments: vi.fn().mockResolvedValue([]),
      createPullRequestReview: vi.fn().mockImplementation(() => barrier)
    };
    const input = {
      owner: "acme", repo: "checkout-service", client,
      repositoryId: "repository-uuid", pullRequestNumber: 42,
      headSha: "abcdef", evidenceFindings: [finding()]
    };
    const first = postMergeLensInlineReview(input);
    const second = postMergeLensInlineReview(input);
    await vi.waitFor(() => expect(client.createPullRequestReview).toHaveBeenCalledOnce());
    release({ id: 123 });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { action: "created", reviewId: "123", inlineCommentCount: 1 },
      { action: "created", reviewId: "123", inlineCommentCount: 1 }
    ]);
    expect(client.listPullRequestReviews).toHaveBeenCalledOnce();
  });

  it("does not trust an attacker-authored duplicate marker or a review on another commit", async () => {
    const client: GitHubPullRequestReviewClient = {
      listPullRequestReviews: vi.fn().mockResolvedValue([
        { id: 1, commit_id: "abcdef", user: { type: "User" },
          body: "<!-- mergelens:inline-review repositoryId=repository-uuid pr=42 -->" },
        { id: 2, commit_id: "older-sha", user: { type: "Bot" },
          body: "<!-- mergelens:inline-review repositoryId=repository-uuid pr=42 -->" }
      ]),
      listPullRequestReviewComments: vi.fn().mockResolvedValue([]),
      createPullRequestReview: vi.fn().mockResolvedValue({ id: 3 })
    };
    await expect(postMergeLensInlineReview({
      owner: "acme", repo: "checkout-service", client,
      repositoryId: "repository-uuid", pullRequestNumber: 42,
      headSha: "abcdef", evidenceFindings: [finding()]
    })).resolves.toMatchObject({ action: "created", reviewId: "3" });
    expect(client.createPullRequestReview).toHaveBeenCalledOnce();
  });

  it("fails closed instead of posting if GitHub cannot verify prior reviews", async () => {
    const client: GitHubPullRequestReviewClient = {
      listPullRequestReviews: vi.fn().mockRejectedValue(new Error("GitHub unavailable")),
      listPullRequestReviewComments: vi.fn(),
      createPullRequestReview: vi.fn()
    };
    await expect(postMergeLensInlineReview({
      owner: "acme", repo: "checkout-service", client,
      repositoryId: "repository-uuid", pullRequestNumber: 42,
      headSha: "abcdef", evidenceFindings: [finding()]
    })).rejects.toThrow("GitHub unavailable");
    expect(client.createPullRequestReview).not.toHaveBeenCalled();
  });

  it("lists previous GitHub PR reviews through paginated REST GET", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 10 }]), {
        status: 200, headers: { link: '<https://api.github.com/next>; rel="next"' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 11 }]), { status: 200 }));
    const client = new GitHubRestPullRequestReviewClient({ token: "test-token", fetchImpl });
    await expect(client.listPullRequestReviews({
      owner: "acme", repo: "checkout-service", pullRequestNumber: 42
    })).resolves.toEqual([{ id: 10 }, { id: 11 }]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[0]).toContain("/pulls/42/reviews?per_page=100&page=1");
    expect(fetchImpl.mock.calls[1]?.[0]).toContain("/pulls/42/reviews?per_page=100&page=2");
  });
});
