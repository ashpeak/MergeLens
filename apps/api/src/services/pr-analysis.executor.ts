import { parseGitHubChangedFiles } from "../diff/diff-parser.js";
import { createInstallationAccessToken } from "../github/github-app-auth.js";
import { GitHubClient } from "../github/github-client.js";
import {
  GitHubRestIssueCommentClient,
  postOrUpdateReviewForgeComment
} from "../github/pr-comment.service.js";
import type {
  AnalysisExecutionContext,
  CompletedAnalysisResult,
  GitHubPrCommentPoster
} from "./analysis.service.js";

function suggestTestsFromChangedFiles(
  fileChanges: ReturnType<typeof parseGitHubChangedFiles>
) {
  return [
    ...new Set(
      fileChanges
        .filter((change) => !change.isTestFile)
        .map((change) => {
          const extensionMatch = change.path.match(/\.[^.]+$/);
          const extension = extensionMatch?.[0] ?? ".test.ts";
          const withoutExtension = extensionMatch
            ? change.path.slice(0, -extension.length)
            : change.path;

          return `${withoutExtension}.test${extension}`;
        })
    )
  ].slice(0, 10);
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

  return {
    status: "completed",
    fileChanges,
    suggestedTests: suggestTestsFromChangedFiles(fileChanges)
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

    return postOrUpdateReviewForgeComment({
      ...input,
      client
    });
  };
}
