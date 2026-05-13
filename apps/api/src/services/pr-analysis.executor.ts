import { buildAstReviewContext } from "../analysis/ast-review-context.js";
import { buildEvidenceFindings } from "../analysis/evidence-finding-engine.js";
import { parseGitHubChangedFiles } from "../diff/diff-parser.js";
import { createInstallationAccessToken } from "../github/github-app-auth.js";
import { GitHubClient } from "../github/github-client.js";
import {
  GitHubRestIssueCommentClient,
  postReviewForgeComment
} from "../github/pr-comment.service.js";
import {
  GitHubRestPullRequestReviewClient,
  postReviewForgeInlineReview
} from "../github/pr-review.service.js";
import { checkoutGitHubRepository } from "../repository/repo-checkout.service.js";
import type {
  AnalysisExecutionContext,
  CompletedAnalysisResult,
  GitHubPrCommentPoster
} from "./analysis.service.js";

export function suggestTestsFromChangedFiles(
  fileChanges: ReturnType<typeof parseGitHubChangedFiles>
) {
  const sourceFilePattern = /\.(c|m)?[jt]sx?$|\.py$|\.rb$|\.go$|\.rs$|\.java$|\.cs$/i;

  return [
    ...new Set(
      fileChanges
        .filter(
          (change) =>
            !change.isTestFile &&
            !change.isConfigFile &&
            !change.isDependencyFile &&
            !change.isMigrationFile &&
            sourceFilePattern.test(change.path) &&
            (change.totalChanges >= 15 ||
              change.riskTags.some((tag) =>
                [
                  "auth",
                  "payment",
                  "api-route",
                  "security",
                  "core-service"
                ].includes(tag)
              ))
        )
        .map((change) => {
          const extensionMatch = change.path.match(/\.[^.]+$/);
          const extension = extensionMatch?.[0] ?? ".test.ts";
          const withoutExtension = extensionMatch
            ? change.path.slice(0, -extension.length)
            : change.path;

          return `${withoutExtension}.test${extension}`;
        })
    )
  ].slice(0, 6);
}

export async function executeGitHubPrAnalysis(
  context: AnalysisExecutionContext
): Promise<CompletedAnalysisResult> {
  const installationToken = await createInstallationAccessToken({
    installationId: context.payload.installationId
  });
  const githubClient = new GitHubClient({
    token: installationToken.token
  });
  const changedFiles = await githubClient.listPullRequestFiles({
    owner: context.payload.owner,
    repo: context.payload.repo,
    pullRequestNumber: context.payload.pullRequestNumber
  });
  const fileChanges = parseGitHubChangedFiles(changedFiles);
  const astReviewContext = await checkoutGitHubRepository({
    owner: context.payload.owner,
    repo: context.payload.repo,
    headSha: context.payload.headSha,
    token: installationToken.token
  })
    .then((checkout) =>
      buildAstReviewContext({
        checkoutPath: checkout.checkoutPath,
        fileChanges
      })
    )
    .catch((error) => ({
      parser: "tree-sitter" as const,
      files: [],
      errorMessage:
        error instanceof Error
          ? error.message
          : "Unknown repository checkout or AST parsing error"
    }));
  const evidenceFindings = buildEvidenceFindings({
    fileChanges,
    astReviewContext
  });

  return {
    status: "completed",
    fileChanges,
    suggestedTests: suggestTestsFromChangedFiles(fileChanges),
    astReviewContext,
    evidenceFindings
  };
}

export async function createGitHubPrCommentPoster(
  installationId: number
): Promise<GitHubPrCommentPoster> {
  return async (input) => {
    const installationToken = await createInstallationAccessToken({
      installationId
    });
    const client = new GitHubRestIssueCommentClient({
      token: installationToken.token
    });
    const reviewClient = new GitHubRestPullRequestReviewClient({
      token: installationToken.token
    });
    const summaryComment = await postReviewForgeComment({
      ...input,
      client
    });

    try {
      await postReviewForgeInlineReview({
        ...input,
        client: reviewClient
      });
    } catch (error) {
      console.warn("ReviewForge inline PR review comments failed", {
        owner: input.owner,
        repo: input.repo,
        pullRequestNumber: input.pullRequestNumber,
        error: error instanceof Error ? error.message : "Unknown error"
      });
    }

    return summaryComment;
  };
}
