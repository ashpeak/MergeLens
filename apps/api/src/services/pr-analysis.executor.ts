import { createHash } from "node:crypto";

import { buildAstReviewContext, type AstReviewContext } from "../analysis/ast-review-context.js";
import { buildEvidenceFindings } from "../analysis/evidence-finding-engine.js";
import { recommendExistingTests } from "../analysis/existing-test-mapper.js";
import {
  applyReviewInstructionsToFindings,
  applyReviewPathFilters,
  defaultMergeLensReviewConfig,
  loadMergeLensReviewConfig
} from "../analysis/review-config.js";
import { parseGitHubChangedFiles } from "../diff/diff-parser.js";
import { createMergeLensAutofixPullRequest } from "../github/autofix.service.js";
import { createInstallationAccessToken } from "../github/github-app-auth.js";
import { GitHubClient, type GitHubPullRequestSnapshot } from "../github/github-client.js";
import {
  GitHubRestIssueCommentClient,
  createMergeLensCommentMarker,
  findExistingMergeLensComment,
  renderMergeLensPrComment,
  postOrUpdateMergeLensComment,
  type GitHubIssueCommentClient
} from "../github/pr-comment.service.js";
import {
  buildMergeLensInlineComments,
  findMissingMergeLensInlineComments,
  GitHubRestPullRequestReviewClient,
  postMergeLensInlineReview,
  type GitHubPullRequestReviewClient
} from "../github/pr-review.service.js";
import { publishGitHubArtifactWithLease } from "./github-publication-lease.service.js";
import { checkoutGitHubRepository } from "../repository/repo-checkout.service.js";
import type {
  AnalysisExecutionContext,
  AnalysisExecutionResult,
  GitHubPrCommentPoster
} from "./analysis.service.js";

export function isPrSnapshotCurrent(
  snapshot: GitHubPullRequestSnapshot,
  payload: { headSha: string; baseSha?: string }
) {
  return snapshot.state === "open" &&
    snapshot.head.sha === payload.headSha &&
    (!payload.baseSha || snapshot.base.sha === payload.baseSha);
}

export function isRemoteAutofixEnabled(
  value: string | undefined = process.env.MERGELENS_ENABLE_REMOTE_AUTOFIX
) {
  return value === "true";
}

/** Fail closed: requesting an autofix cannot write to GitHub without an explicit opt-in. */
export async function createRemoteAutofixWhenAllowed(
  input: Parameters<typeof createMergeLensAutofixPullRequest>[0],
  options: {
    enabled?: boolean;
    createPullRequest?: typeof createMergeLensAutofixPullRequest;
  } = {}
) {
  if (!(options.enabled ?? isRemoteAutofixEnabled())) {
    return {
      status: "skipped" as const,
      reason: "remote_autofix_disabled",
      applicableFixCount: (input.evidenceFindings ?? []).filter(
        (finding) => Boolean(finding.suggestedPatch) && finding.line > 0
      ).length
    };
  }

  return (options.createPullRequest ?? createMergeLensAutofixPullRequest)(input);
}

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
  context: AnalysisExecutionContext,
  installationToken?: string
): Promise<AnalysisExecutionResult> {
  const token =
    installationToken ??
    (
      await createInstallationAccessToken({
        installationId: context.payload.installationId
      })
    ).token;
  const githubClient = new GitHubClient({
    token
  });
  const prRef = {
    owner: context.payload.owner,
    repo: context.payload.repo,
    pullRequestNumber: context.payload.pullRequestNumber
  };
  const beforeDiff = await githubClient.getPullRequest(prRef);
  if (!isPrSnapshotCurrent(beforeDiff, context.payload)) {
    return { status: "skipped", reason: "pr_sha_changed_before_diff" };
  }
  const changedFiles = await githubClient.listPullRequestFiles({
    ...prRef
  });
  // GitHub's pull file-list endpoint is not SHA-pinned. Refuse to analyze
  // files fetched while the head/base changed between API reads.
  const afterDiff = await githubClient.getPullRequest(prRef);
  if (!isPrSnapshotCurrent(afterDiff, context.payload)) {
    return { status: "skipped", reason: "pr_sha_changed_during_diff" };
  }
  const parsedFileChanges = parseGitHubChangedFiles(changedFiles);
  const checkoutResult = await checkoutGitHubRepository({
    owner: context.payload.owner,
    repo: context.payload.repo,
    headSha: context.payload.headSha,
    token
  })
    .catch((error) => ({
      checkoutPath: undefined,
      parser: "tree-sitter" as const,
      files: [],
      errorMessage:
        error instanceof Error
          ? error.message
          : "Unknown repository checkout or AST parsing error"
    }));

  const reviewConfig = checkoutResult.checkoutPath
    ? await loadMergeLensReviewConfig({
        checkoutPath: checkoutResult.checkoutPath
      }).catch(() => defaultMergeLensReviewConfig)
    : defaultMergeLensReviewConfig;
  const fileChanges = applyReviewPathFilters(parsedFileChanges, reviewConfig);
  const checkoutErrorMessage =
    "errorMessage" in checkoutResult ? checkoutResult.errorMessage : undefined;
  const astReviewContext: AstReviewContext = checkoutResult.checkoutPath
    ? await buildAstReviewContext({
        checkoutPath: checkoutResult.checkoutPath,
        fileChanges
      }).catch((error) => ({
        parser: "tree-sitter" as const,
        files: [],
        errorMessage:
          error instanceof Error
            ? error.message
            : "Unknown AST parsing error"
      }))
    : {
        parser: "tree-sitter" as const,
        files: [],
        errorMessage: checkoutErrorMessage
      };
  const evidenceFindings = applyReviewInstructionsToFindings(
    buildEvidenceFindings({
      fileChanges,
      astReviewContext
    }),
    reviewConfig
  );
  // Only suggest existing test files that were actually found in the
  // checked-out repository; do not invent paths based on source filenames.
  const namedTests = checkoutResult.checkoutPath
    ? await recommendExistingTests({
        checkoutPath: checkoutResult.checkoutPath,
        fileChanges
      }).catch(() => [])
    : [];
  // Actual test modules importing changed source are stronger evidence than a
  // guessed matching filename. They were discovered in the bounded checkout.
  const impactedTests = (astReviewContext.repositoryImpact?.relatedFiles ?? [])
    .filter((related) => related.relationship === "test")
    .map((related) => related.path);
  const suggestedTests = [...new Set([...impactedTests, ...namedTests])].slice(0, 8);
  const autofixResult =
    context.payload.requestedAction === "autofix" && checkoutResult.checkoutPath
      ? await createRemoteAutofixWhenAllowed({
          owner: context.payload.owner,
          repo: context.payload.repo,
          pullRequestNumber: context.payload.pullRequestNumber,
          baseBranch: context.pullRequest.baseBranch,
          headSha: context.payload.headSha,
          checkoutPath: checkoutResult.checkoutPath,
          token,
          evidenceFindings
        })
      : undefined;

  return {
    status: "completed",
    fileChanges,
    suggestedTests,
    reviewConfig,
    astReviewContext,
    evidenceFindings,
    autofixResult
  };
}

export async function createGitHubPrCommentPoster(
  installationId: number,
  existingToken?: string,
  dependencies: {
    issueClient?: GitHubIssueCommentClient;
    reviewClient?: GitHubPullRequestReviewClient;
    publisher?: typeof publishGitHubArtifactWithLease;
    getCurrentPrSnapshot?: (input: {
      owner: string;
      repo: string;
      pullRequestNumber: number;
    }) => Promise<GitHubPullRequestSnapshot>;
  } = {}
): Promise<GitHubPrCommentPoster> {
  return async (input) => {
    const token =
      existingToken ??
      (
        await createInstallationAccessToken({
          installationId
        })
      ).token;
    const client = dependencies.issueClient ?? new GitHubRestIssueCommentClient({
      token
    });
    const reviewClient = dependencies.reviewClient ?? new GitHubRestPullRequestReviewClient({
      token
    });
    const ensureCurrentHead = async () => {
      const getSnapshot = dependencies.getCurrentPrSnapshot ??
        ((ref: { owner: string; repo: string; pullRequestNumber: number }) =>
          new GitHubClient({ token }).getPullRequest(ref));
      const snapshot = await getSnapshot({
        owner: input.owner,
        repo: input.repo,
        pullRequestNumber: input.pullRequestNumber
      });
      if (!isPrSnapshotCurrent(snapshot, { headSha: input.headSha })) {
        throw new Error("pr_head_changed_before_github_write");
      }
    };
    // GitHub pushes can happen after our DB head check, including while the
    // summary and inline lookup are in flight. Revalidate the live PR head
    // immediately before each GitHub mutation, not only before analysis.
    const guardedIssueClient: GitHubIssueCommentClient = {
      listIssueComments: (args) => client.listIssueComments(args),
      createIssueComment: async (args) => {
        await ensureCurrentHead();
        return client.createIssueComment(args);
      },
      updateIssueComment: async (args) => {
        await ensureCurrentHead();
        return client.updateIssueComment(args);
      }
    };
    const guardedReviewClient: GitHubPullRequestReviewClient = {
      listPullRequestReviews: (args) => reviewClient.listPullRequestReviews(args),
      listPullRequestReviewComments: (args) => reviewClient.listPullRequestReviewComments(args),
      createPullRequestReview: async (args) => {
        await ensureCurrentHead();
        return reviewClient.createPullRequestReview(args);
      }
    };
    const inlineEvidenceFindings =
      input.inlineEvidenceFindings ?? input.evidenceFindings;
    const publication = await (dependencies.publisher ?? publishGitHubArtifactWithLease)({
      key: {
        repositoryId: input.repositoryId,
        pullRequestNumber: input.pullRequestNumber,
        headSha: input.headSha,
        // One publication claim per accepted GitHub delivery, not forever per
        // commit: /mergelens recheck must be able to refresh the same SHA.
        kind: input.deliveryId
          ? "review_" + createHash("sha256").update(input.deliveryId)
              .digest("hex").slice(0, 24)
          : "review"
      },
      leaseMs: 300_000,
      lookupRemoteArtifact: async () => {
        const comments = await client.listIssueComments({
          owner: input.owner,
          repo: input.repo,
          issueNumber: input.pullRequestNumber
        });
        const summary = findExistingMergeLensComment(
          comments,
          createMergeLensCommentMarker({
            repositoryId: input.repositoryId,
            pullRequestNumber: input.pullRequestNumber
          })
        );
        // The latest comment must exactly match this review, not merely show
        // the same SHA. An authorized recheck may improve the explanation or
        // findings without changing the commit.
        if (!summary || summary.body !== renderMergeLensPrComment(input)) return null;
        const expectedInline = buildMergeLensInlineComments({
          repositoryId: input.repositoryId,
          pullRequestNumber: input.pullRequestNumber,
          headSha: input.headSha,
          evidenceFindings: inlineEvidenceFindings
        });
        if (expectedInline.length > 0) {
          const inline = await findMissingMergeLensInlineComments({
            owner: input.owner,
            repo: input.repo,
            client: reviewClient,
            repositoryId: input.repositoryId,
            pullRequestNumber: input.pullRequestNumber,
            headSha: input.headSha,
            expected: expectedInline
          });
          if (!inline.fullyPublished) return null;
        }
        return String(summary.id);
      },
      createRemoteArtifact: async () => {
        const summary = await postOrUpdateMergeLensComment({
          ...input,
          client: guardedIssueClient
        });
        try {
          await postMergeLensInlineReview({
            ...input,
            evidenceFindings: inlineEvidenceFindings,
            client: guardedReviewClient
          });
        } catch {
          throw new Error("GitHub inline review publication failed.");
        }
        return summary.commentId;
      }
    });

    if (!("remoteArtifactId" in publication) || !publication.remoteArtifactId ||
        publication.status === "lease_lost") {
      throw new Error("GitHub publication busy or lease ownership lost.");
    }
    return { action: "unchanged" as const, commentId: publication.remoteArtifactId };
  };
}
