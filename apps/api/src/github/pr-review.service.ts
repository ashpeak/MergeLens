import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
import { fetchWithRateLimitRetry } from "./rate-limit.js";

export const REVIEWFORGE_INLINE_MARKER_PREFIX = "<!-- reviewforge:inline";

export type GitHubPullRequestReview = {
  id: number;
};

export type GitHubPullRequestReviewCommentInput = {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
};

export type GitHubPullRequestReviewClient = {
  createPullRequestReview(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    commitId: string;
    body: string;
    comments: GitHubPullRequestReviewCommentInput[];
  }): Promise<GitHubPullRequestReview>;
};

export type ReviewForgeInlineReviewInput = {
  repositoryId: string;
  pullRequestNumber: number;
  headSha: string;
  evidenceFindings?: EvidenceFinding[];
};

export type PostReviewForgeInlineReviewInput = ReviewForgeInlineReviewInput & {
  owner: string;
  repo: string;
  client: GitHubPullRequestReviewClient;
};

export type PostReviewForgeInlineReviewResult =
  | {
      action: "created";
      reviewId: string;
      inlineCommentCount: number;
    }
  | {
      action: "skipped";
      reviewId: null;
      inlineCommentCount: 0;
    };

export type GitHubRestPullRequestReviewClientOptions = {
  token: string;
  apiBaseUrl?: string;
  userAgent?: string;
  fetchImpl?: typeof fetch;
};

const maxInlineComments = 10;
const severityRank: Record<EvidenceFinding["severity"], number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
};

function escapeInlineCode(value: string) {
  return value.replaceAll("`", "\\`");
}

function createInlineMarker(finding: EvidenceFinding) {
  return `${REVIEWFORGE_INLINE_MARKER_PREFIX} code=${finding.code} -->`;
}

function renderInlineCommentBody(finding: EvidenceFinding) {
  return `${createInlineMarker(finding)}
**ReviewForge: ${finding.title}**

${finding.description}

Evidence: \`${escapeInlineCode(finding.evidence)}\`

Fix: ${finding.recommendation}`;
}

export function buildReviewForgeInlineComments(
  input: ReviewForgeInlineReviewInput
): GitHubPullRequestReviewCommentInput[] {
  const seenLocations = new Set<string>();

  return [...(input.evidenceFindings ?? [])]
    .filter((finding) => Number.isInteger(finding.line) && finding.line > 0)
    .sort((left, right) => {
      const severityDelta =
        severityRank[right.severity] - severityRank[left.severity];

      if (severityDelta !== 0) {
        return severityDelta;
      }

      return right.confidence - left.confidence;
    })
    .filter((finding) => {
      const key = `${finding.path}:${finding.line}`;

      if (seenLocations.has(key)) {
        return false;
      }

      seenLocations.add(key);
      return true;
    })
    .slice(0, maxInlineComments)
    .map((finding) => ({
      path: finding.path,
      line: finding.line,
      side: "RIGHT" as const,
      body: renderInlineCommentBody(finding)
    }));
}

export async function postReviewForgeInlineReview({
  owner,
  repo,
  client,
  ...reviewInput
}: PostReviewForgeInlineReviewInput): Promise<PostReviewForgeInlineReviewResult> {
  const comments = buildReviewForgeInlineComments(reviewInput);

  if (comments.length === 0) {
    return {
      action: "skipped",
      reviewId: null,
      inlineCommentCount: 0
    };
  }

  const review = await client.createPullRequestReview({
    owner,
    repo,
    pullRequestNumber: reviewInput.pullRequestNumber,
    commitId: reviewInput.headSha,
    body: `<!-- reviewforge:inline-review repositoryId=${reviewInput.repositoryId} pr=${reviewInput.pullRequestNumber} -->\nReviewForge found ${comments.length} evidence-backed issue${comments.length === 1 ? "" : "s"} and posted inline review comments.`,
    comments
  });

  return {
    action: "created",
    reviewId: String(review.id),
    inlineCommentCount: comments.length
  };
}

export class GitHubRestPullRequestReviewClient
  implements GitHubPullRequestReviewClient
{
  private readonly apiBaseUrl: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GitHubRestPullRequestReviewClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl ?? "https://api.github.com";
    this.userAgent = options.userAgent ?? "ReviewForge";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async createPullRequestReview(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    commitId: string;
    body: string;
    comments: GitHubPullRequestReviewCommentInput[];
  }) {
    const response = await fetchWithRateLimitRetry(
      `${this.apiBaseUrl}/repos/${input.owner}/${input.repo}/pulls/${input.pullRequestNumber}/reviews`,
      {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.options.token}`,
          "content-type": "application/json",
          "user-agent": this.userAgent,
          "x-github-api-version": "2022-11-28"
        },
        body: JSON.stringify({
          commit_id: input.commitId,
          event: "COMMENT",
          body: input.body,
          comments: input.comments
        })
      },
      this.fetchImpl
    );

    if (!response.ok) {
      const responseBody = await response.text();
      throw new Error(
        `GitHub review API request failed: ${response.status} ${response.statusText} ${responseBody}`.trim()
      );
    }

    return (await response.json()) as GitHubPullRequestReview;
  }
}
