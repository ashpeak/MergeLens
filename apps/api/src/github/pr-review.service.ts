import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
import { fetchWithRateLimitRetry } from "./rate-limit.js";

export const MERGELENS_INLINE_MARKER_PREFIX = "<!-- mergelens:inline";

export type GitHubPullRequestReview = {
  id: number;
  body?: string | null;
  commit_id?: string | null;
  user?: { login?: string; type?: string } | null;
};

export type GitHubPullRequestReviewComment = {
  id: number;
  pull_request_review_id?: number | null;
  commit_id?: string | null;
  path?: string | null;
  body?: string | null;
};

export type GitHubPullRequestReviewCommentInput = {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
};

export type GitHubPullRequestReviewClient = {
  listPullRequestReviews(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
  }): Promise<GitHubPullRequestReview[]>;
  listPullRequestReviewComments(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
  }): Promise<GitHubPullRequestReviewComment[]>;
  createPullRequestReview(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
    commitId: string;
    body: string;
    comments: GitHubPullRequestReviewCommentInput[];
  }): Promise<GitHubPullRequestReview>;
};

export type MergeLensInlineReviewInput = {
  repositoryId: string;
  pullRequestNumber: number;
  headSha: string;
  evidenceFindings?: EvidenceFinding[];
};

export type PostMergeLensInlineReviewInput = MergeLensInlineReviewInput & {
  owner: string;
  repo: string;
  client: GitHubPullRequestReviewClient;
};

export type PostMergeLensInlineReviewResult =
  | {
      action: "created";
      reviewId: string;
      inlineCommentCount: number;
    }
  | {
      action: "skipped";
      reviewId: null;
      inlineCommentCount: 0;
    }
  | {
      action: "existing";
      reviewId: string;
      inlineCommentCount: number;
    };

export type GitHubRestPullRequestReviewClientOptions = {
  token: string;
  apiBaseUrl?: string;
  userAgent?: string;
  fetchImpl?: typeof fetch;
};

const maxInlineComments = 10;
const reviewMarkerPrefix = "<!-- mergelens:inline-review";
const pendingReviews = new Map<string, Promise<PostMergeLensInlineReviewResult>>();
const severityRank: Record<EvidenceFinding["severity"], number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
};

function escapeInlineCode(value: string) {
  return value.replaceAll("`", "\\`");
}

function renderSuggestedPatch(finding: EvidenceFinding) {
  if (!finding.suggestedPatch) {
    return "";
  }

  return `\n\nSuggested change:\n\`\`\`suggestion\n${finding.suggestedPatch}\n\`\`\``;
}

function createInlineMarker(finding: EvidenceFinding) {
  return `${MERGELENS_INLINE_MARKER_PREFIX} code=${finding.code} fingerprint=${finding.fingerprint} -->`;
}

function renderInlineCommentBody(finding: EvidenceFinding) {
  const aiNotice = finding.source === "ai-line-validated"
    ? "_AI suggestion: changed line checked, but the claimed defect needs reviewer confirmation._"
    : "";
  const feedbackGuide = /^[A-Za-z0-9_./:@-]{1,200}$/.test(finding.fingerprint)
    ? "\n\n**Maintainer feedback:** Add a new PR conversation comment with " +
      "/mergelens explain " + finding.fingerprint + " or /mergelens ignore " +
      finding.fingerprint + "."
    : "";
  return `${createInlineMarker(finding)}
**MergeLens ${finding.severity.toUpperCase()} - ${finding.category}**

${aiNotice}

### ${finding.title}

**Problem:** ${finding.description}

**Impact:** ${finding.impact}

**Evidence:** \`${escapeInlineCode(finding.evidence)}\`

**Fix:** ${finding.recommendation}${renderSuggestedPatch(finding)}${feedbackGuide}`;
}

export function buildMergeLensInlineComments(
  input: MergeLensInlineReviewInput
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

function markerIdentity(comment: { path?: string | null; body?: string | null }) {
  const marker = /^<!-- mergelens:inline code=[^\s<>]+ fingerprint=[^\s<>]+ -->/.exec(
    comment.body ?? ""
  )?.[0];
  return marker && comment.path ? comment.path + "|" + marker : null;
}

/** Reconcile actual posted comment fingerprints, not merely the review's SHA. */
export async function findMissingMergeLensInlineComments(input: {
  owner: string;
  repo: string;
  client: GitHubPullRequestReviewClient;
  repositoryId: string;
  pullRequestNumber: number;
  headSha: string;
  expected: GitHubPullRequestReviewCommentInput[];
}) {
  const { owner, repo, client, repositoryId, pullRequestNumber, headSha, expected } = input;
  const marker = `${reviewMarkerPrefix} repositoryId=${repositoryId} pr=${pullRequestNumber} -->`;
  const reviews = await client.listPullRequestReviews({ owner, repo, pullRequestNumber });
  const ours = reviews.filter((review) =>
    review.user?.type === "Bot" && review.commit_id === headSha &&
    review.body?.startsWith(marker)
  );
  const reviewIds = new Set(ours.map((review) => review.id));
  const existingComments = await client.listPullRequestReviewComments({
    owner, repo, pullRequestNumber
  });
  const posted = new Set(existingComments
    .filter((comment) =>
      comment.pull_request_review_id != null &&
      reviewIds.has(comment.pull_request_review_id) &&
      comment.commit_id === headSha
    )
    .map(markerIdentity)
    .filter((identity): identity is string => identity !== null));
  const missing = expected.filter((comment) => {
    const identity = markerIdentity(comment);
    return identity && !posted.has(identity);
  });
  return {
    missing,
    fullyPublished: missing.length === 0,
    previousReviewId: ours[0] ? String(ours[0].id) : null,
    postedCount: posted.size
  };
}

async function postMergeLensInlineReviewOnce({
  owner,
  repo,
  client,
  ...reviewInput
}: PostMergeLensInlineReviewInput): Promise<PostMergeLensInlineReviewResult> {
  const comments = buildMergeLensInlineComments(reviewInput);

  if (comments.length === 0) {
    return {
      action: "skipped",
      reviewId: null,
      inlineCommentCount: 0
    };
  }

  const marker = `${reviewMarkerPrefix} repositoryId=${reviewInput.repositoryId} pr=${reviewInput.pullRequestNumber} -->`;
  // Replays after an ambiguous POST reconcile exact inline fingerprints.
  // A same-SHA maintainer recheck can therefore publish newly found issues.
  const prior = await findMissingMergeLensInlineComments({
    owner, repo, client, ...reviewInput, expected: comments
  });
  if (prior.fullyPublished && prior.previousReviewId) {
    return {
      action: "existing",
      reviewId: prior.previousReviewId,
      inlineCommentCount: comments.length
    };
  }

  const review = await client.createPullRequestReview({
    owner,
    repo,
    pullRequestNumber: reviewInput.pullRequestNumber,
    commitId: reviewInput.headSha,
    body: `${marker}\nMergeLens found ${prior.missing.length} new evidence-backed issue${prior.missing.length === 1 ? "" : "s"} and posted inline review comments.`,
    comments: prior.missing
  });

  return {
    action: "created",
    reviewId: String(review.id),
    inlineCommentCount: prior.missing.length
  };
}

/** Coalesce simultaneous in-process replays; the GitHub GET handles restarts. */
export async function postMergeLensInlineReview(
  input: PostMergeLensInlineReviewInput
): Promise<PostMergeLensInlineReviewResult> {
  const key = JSON.stringify([
    input.owner, input.repo, input.pullRequestNumber,
    input.repositoryId, input.headSha
  ]);
  const previous = pendingReviews.get(key);
  if (previous) return previous;
  const task = postMergeLensInlineReviewOnce(input);
  pendingReviews.set(key, task);
  try {
    return await task;
  } finally {
    if (pendingReviews.get(key) === task) pendingReviews.delete(key);
  }
}

export class GitHubRestPullRequestReviewClient
  implements GitHubPullRequestReviewClient
{
  private readonly apiBaseUrl: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GitHubRestPullRequestReviewClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl ?? "https://api.github.com";
    this.userAgent = options.userAgent ?? "MergeLens";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async listPullRequestReviews(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
  }): Promise<GitHubPullRequestReview[]> {
    const reviews: GitHubPullRequestReview[] = [];
    for (let page = 1; page <= 100; page++) {
      const response = await fetchWithRateLimitRetry(
        `${this.apiBaseUrl}/repos/${input.owner}/${input.repo}/pulls/${input.pullRequestNumber}/reviews?per_page=100&page=${page}`,
        {
          method: "GET",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${this.options.token}`,
            "user-agent": this.userAgent,
            "x-github-api-version": "2022-11-28"
          }
        },
        this.fetchImpl
      );
      if (!response.ok) {
        throw new Error("GitHub review lookup failed (HTTP " + response.status + ").");
      }
      const pageReviews = (await response.json()) as GitHubPullRequestReview[];
      if (!Array.isArray(pageReviews)) throw new Error("Invalid GitHub review listing response");
      reviews.push(...pageReviews);
      if (!response.headers.get("link")?.includes('rel="next"')) return reviews;
    }
    throw new Error("GitHub review listing exceeds pagination safety limit");
  }

  async listPullRequestReviewComments(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
  }): Promise<GitHubPullRequestReviewComment[]> {
    const comments: GitHubPullRequestReviewComment[] = [];
    for (let page = 1; page <= 100; page++) {
      const response = await fetchWithRateLimitRetry(
        `${this.apiBaseUrl}/repos/${input.owner}/${input.repo}/pulls/${input.pullRequestNumber}/comments?per_page=100&page=${page}`,
        {
          method: "GET",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${this.options.token}`,
            "user-agent": this.userAgent,
            "x-github-api-version": "2022-11-28"
          }
        }, this.fetchImpl
      );
      if (!response.ok) throw new Error("GitHub inline comment lookup failed (HTTP " + response.status + ").");
      const pageComments = (await response.json()) as GitHubPullRequestReviewComment[];
      if (!Array.isArray(pageComments)) throw new Error("Invalid GitHub inline comment listing response");
      comments.push(...pageComments);
      if (!response.headers.get("link")?.includes('rel="next"')) return comments;
    }
    throw new Error("GitHub inline comments exceed pagination safety limit");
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
      throw new Error("GitHub review API request failed (HTTP " + response.status + ").");
    }

    return (await response.json()) as GitHubPullRequestReview;
  }
}
