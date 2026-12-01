import type { RiskLevel } from "../generated/prisma/enums.js";
import type { MergeLensReport } from "../ai/report-schema.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
import { fetchWithRateLimitRetry } from "./rate-limit.js";

export const MERGELENS_COMMENT_MARKER_PREFIX = "<!-- mergelens:report";

export type GitHubIssueComment = {
  id: number;
  body?: string | null;
  user?: { login?: string; type?: string } | null;
};

export type GitHubIssueCommentClient = {
  listIssueComments(input: {
    owner: string;
    repo: string;
    issueNumber: number;
  }): Promise<GitHubIssueComment[]>;
  createIssueComment(input: {
    owner: string;
    repo: string;
    issueNumber: number;
    body: string;
  }): Promise<GitHubIssueComment>;
  updateIssueComment(input: {
    owner: string;
    repo: string;
    commentId: number;
    body: string;
  }): Promise<GitHubIssueComment>;
};

export type MergeLensPrCommentInput = {
  repositoryId: string;
  pullRequestNumber: number;
  headSha: string;
  riskScore: number;
  riskLevel: RiskLevel;
  report: MergeLensReport;
  evidenceFindings?: EvidenceFinding[];
  inlineEvidenceFindings?: EvidenceFinding[];
  requestedAction?: "review" | "autofix";
  autofixResult?: MergeLensAutofixResult;
};

export type MergeLensAutofixResult =
  | {
      status: "created";
      branchName: string;
      pullRequestUrl: string;
      appliedFixCount: number;
    }
  | {
      status: "skipped";
      reason: string;
      applicableFixCount: number;
    }
  | {
      status: "failed";
      reason: string;
      applicableFixCount: number;
    };

export type PostOrUpdateMergeLensCommentInput =
  MergeLensPrCommentInput & {
    owner: string;
    repo: string;
    client: GitHubIssueCommentClient;
  };

export type PostMergeLensCommentInput = PostOrUpdateMergeLensCommentInput;

export type PostOrUpdateMergeLensCommentResult = {
  action: "created" | "updated" | "unchanged";
  commentId: string;
};

export type PostMergeLensCommentResult = {
  action: "created";
  commentId: string;
};

export type GitHubRestIssueCommentClientOptions = {
  token: string;
  apiBaseUrl?: string;
  userAgent?: string;
  fetchImpl?: typeof fetch;
};

export function createMergeLensCommentMarker(input: {
  repositoryId: string;
  pullRequestNumber: number;
}) {
  return `${MERGELENS_COMMENT_MARKER_PREFIX} repositoryId=${input.repositoryId} pr=${input.pullRequestNumber} -->`;
}

function renderList(items: string[]) {
  if (items.length === 0) {
    return "- None identified.";
  }

  return items.map((item) => `- ${item}`).join("\n");
}

function renderEvidenceFindings(findings: EvidenceFinding[] | undefined) {
  if (!findings || findings.length === 0) {
    return "No source-anchored issues were found in the analyzed changes. This does not establish complete coverage.";
  }

  const aiNotice = findings.some((finding) => finding.source === "ai-line-validated")
    ? "_AI suggestions are matched to changed lines, but underlying bug claims still need independent confirmation._\n\n"
    : "";
  return aiNotice + findings
    .map(
      (finding) =>
        `- **${finding.severity.toUpperCase()} - ${finding.category} - ${finding.title}** (${finding.path}:${finding.line})\n  - Problem: ${finding.description}\n  - Impact: ${finding.impact}\n  - Evidence: \`${finding.evidence.replaceAll("`", "\\`")}\`\n  - Fix: ${finding.recommendation}`
    )
    .join("\n");
}

function renderAutofixResult(result: MergeLensAutofixResult | undefined) {
  if (!result) {
    return "";
  }

  if (result.status === "created") {
    return `\n### Autofix PR\nMergeLens applied ${result.appliedFixCount} safe fix${result.appliedFixCount === 1 ? "" : "es"} on branch \`${result.branchName}\`.\n\nAutofix PR: ${result.pullRequestUrl}\n`;
  }

  return `\n### Autofix Status\nMergeLens did not create an autofix branch: ${result.reason}\n`;
}

export function renderMergeLensPrComment(input: MergeLensPrCommentInput) {
  const marker = createMergeLensCommentMarker({
    repositoryId: input.repositoryId,
    pullRequestNumber: input.pullRequestNumber
  });
  const shortSha = input.headSha.slice(0, 12);
  const autofixNote =
    input.requestedAction === "autofix"
      ? "\n\n> Autofix requested, but remote autofix is disabled. MergeLens will not modify files, push branches, or open an autofix PR. Review the suggested fixes manually."
      : "";

  return `${marker}
## MergeLens PR Analysis

**Risk:** ${input.report.riskLevel} (${input.riskScore}/100)
**Commit:** \`${shortSha}\`
${autofixNote}

### Summary
${input.report.summary}

### Evidence-backed Findings
${renderEvidenceFindings(input.evidenceFindings)}

${renderAutofixResult(input.autofixResult)}

### Main Risks
${renderList(input.report.mainRisks)}

### Affected Modules
${renderList(input.report.affectedModules)}

### Suggested Tests
${renderList(input.report.suggestedTests)}

### Reviewer Checklist
${renderList(input.report.reviewerChecklist)}

### Possible Breaking Changes
${renderList(input.report.possibleBreakingChanges)}

### Suggested Improvements
${renderList(input.report.suggestedImprovements)}

### Final Recommendation
${input.report.finalRecommendation}

_Generated by MergeLens from deterministic risk signals and structured AI report output._`;
}

export function findExistingMergeLensComment(
  comments: GitHubIssueComment[],
  marker: string
) {
  // Untrusted PR commenters can copy the hidden marker into their own text.
  // Never attempt to PATCH a user-authored comment as the GitHub App.
  const appComments = comments.filter((comment) =>
    comment.user?.type === "Bot" &&
    /mergelens[^/]*\[bot\]$/i.test(comment.user?.login ?? "") &&
    comment.body?.startsWith(marker)
  );
  // Multiple legacy bot comments may exist after retried creates. Update only
  // the latest matching one rather than reviving an obsolete older report.
  return appComments.sort((left, right) => right.id - left.id)[0];
}

export async function postOrUpdateMergeLensComment({
  owner,
  repo,
  client,
  ...commentInput
}: PostOrUpdateMergeLensCommentInput): Promise<PostOrUpdateMergeLensCommentResult> {
  const marker = createMergeLensCommentMarker({
    repositoryId: commentInput.repositoryId,
    pullRequestNumber: commentInput.pullRequestNumber
  });
  const body = renderMergeLensPrComment(commentInput);
  const comments = await client.listIssueComments({
    owner,
    repo,
    issueNumber: commentInput.pullRequestNumber
  });
  const existingComment = findExistingMergeLensComment(comments, marker);

  if (existingComment) {
    if (existingComment.body === body) {
      return { action: "unchanged", commentId: String(existingComment.id) };
    }
    const updatedComment = await client.updateIssueComment({
      owner,
      repo,
      commentId: existingComment.id,
      body
    });

    return {
      action: "updated",
      commentId: String(updatedComment.id)
    };
  }

  const createdComment = await client.createIssueComment({
    owner,
    repo,
    issueNumber: commentInput.pullRequestNumber,
    body
  });

  return {
    action: "created",
    commentId: String(createdComment.id)
  };
}

export async function postMergeLensComment({
  owner,
  repo,
  client,
  ...commentInput
}: PostMergeLensCommentInput): Promise<PostMergeLensCommentResult> {
  const createdComment = await client.createIssueComment({
    owner,
    repo,
    issueNumber: commentInput.pullRequestNumber,
    body: renderMergeLensPrComment(commentInput)
  });

  return {
    action: "created",
    commentId: String(createdComment.id)
  };
}

export class GitHubRestIssueCommentClient implements GitHubIssueCommentClient {
  private readonly apiBaseUrl: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GitHubRestIssueCommentClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl ?? "https://api.github.com";
    this.userAgent = options.userAgent ?? "MergeLens";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async listIssueComments(input: {
    owner: string;
    repo: string;
    issueNumber: number;
  }) {
    const comments: GitHubIssueComment[] = [];
    let page = 1;

    while (true) {
      const response = await this.request<GitHubIssueComment[]>({
        method: "GET",
        path: `/repos/${input.owner}/${input.repo}/issues/${input.issueNumber}/comments?per_page=100&page=${page}`
      });

      comments.push(...response.data);

      if (!response.hasNextPage) {
        return comments;
      }

      page += 1;
    }
  }

  async createIssueComment(input: {
    owner: string;
    repo: string;
    issueNumber: number;
    body: string;
  }) {
    const response = await this.request<GitHubIssueComment>({
      method: "POST",
      path: `/repos/${input.owner}/${input.repo}/issues/${input.issueNumber}/comments`,
      body: {
        body: input.body
      }
    });

    return response.data;
  }

  async updateIssueComment(input: {
    owner: string;
    repo: string;
    commentId: number;
    body: string;
  }) {
    const response = await this.request<GitHubIssueComment>({
      method: "PATCH",
      path: `/repos/${input.owner}/${input.repo}/issues/comments/${input.commentId}`,
      body: {
        body: input.body
      }
    });

    return response.data;
  }

  private async request<T>(input: {
    method: "GET" | "POST" | "PATCH";
    path: string;
    body?: unknown;
  }) {
    const response = await fetchWithRateLimitRetry(
      `${this.apiBaseUrl}${input.path}`,
      {
        method: input.method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.options.token}`,
          "content-type": "application/json",
          "user-agent": this.userAgent,
          "x-github-api-version": "2022-11-28"
        },
        body: input.body === undefined ? undefined : JSON.stringify(input.body)
      },
      this.fetchImpl
    );

    if (!response.ok) {
      // GitHub error bodies may echo submitted comment text or token-bearing URLs.
      throw new Error("GitHub comment API request failed (HTTP " + response.status + ").");
    }

    return {
      data: (await response.json()) as T,
      hasNextPage: response.headers.get("link")?.includes('rel="next"') ?? false
    };
  }
}
