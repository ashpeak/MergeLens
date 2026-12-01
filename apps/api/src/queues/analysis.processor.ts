import type { Job } from "bullmq";
import { env } from "../config/env.js";

import {
  createLlmProvider,
  generateMergeLensReport,
  type AiReportGenerationResult,
  type CreateLlmProviderOptions,
  type LlmProvider
} from "../ai/llm-client.js";
import type { ReportGenerationInput } from "../ai/prompt-builder.js";
import {
  resolveRepositoryByokCredential
} from "../services/byok-credentials.service.js";

import {
  PR_ANALYSIS_JOB_NAME,
  type PrAnalysisJobPayload
} from "./analysis.types.js";
import {
  processPrAnalysisJob,
  type ProcessPrAnalysisJobResult
} from "../services/analysis.service.js";
import { createInstallationAccessToken } from "../github/github-app-auth.js";
import {
  createGitHubPrCommentPoster,
  executeGitHubPrAnalysis
} from "../services/pr-analysis.executor.js";
import {
  GitHubRestCheckRunClient,
  publishMergeLensCheckRun,
  type PublishMergeLensCheckInput
} from "../github/pr-check.service.js";
import {
  withPrAnalysisAdvisoryLock,
  type PrAnalysisLockSession
} from "../services/pr-analysis-lock.service.js";

export type PrAnalysisQueueJob = Job<
  PrAnalysisJobPayload,
  ProcessPrAnalysisJobResult,
  typeof PR_ANALYSIS_JOB_NAME
>;

type RepositoryCredential = Awaited<ReturnType<typeof resolveRepositoryByokCredential>>;

/** Checks are an explicit opt-in; missing GitHub Checks:write must never break PR reviewing. */
export async function publishAnalysisCheckIfEnabled(input: {
  payload: PrAnalysisJobPayload;
  result: ProcessPrAnalysisJobResult;
  installationToken: string;
  enabled?: boolean;
  appId?: number;
  publish?: typeof publishMergeLensCheckRun;
  client?: PublishMergeLensCheckInput["client"];
}) {
  if (!input.enabled || !input.appId || !Number.isSafeInteger(input.appId)) {
    return { action: "skipped" as const, reason: "checks_not_enabled" as const };
  }
  // No check run is written for a stale/inactive repository or an analysis
  // that was already completed on a previous queue delivery.
  if (input.result.status === "skipped" ||
      input.result.status === "already_completed") {
    return { action: "skipped" as const, reason: "checks_not_enabled" as const };
  }
  const conclusion = input.result.status === "completed"
    ? "success" as const
    : "action_required" as const;
  const detailsBase = env.APP_BASE_URL;
  const detailsUrl = detailsBase.startsWith("https://")
    ? new URL("/analyses/" + encodeURIComponent(input.result.analysisRunId), detailsBase).href
    : undefined;
  const publisher = input.publish ?? publishMergeLensCheckRun;
  return publisher({
    owner: input.payload.owner,
    repo: input.payload.repo,
    repositoryId: input.payload.repositoryId,
    pullRequestNumber: input.payload.pullRequestNumber,
    headSha: input.payload.headSha,
    appId: input.appId,
    status: "completed",
    conclusion,
    title: conclusion === "success" ? "MergeLens review completed" : "MergeLens review publishing needs attention",
    summary: conclusion === "success"
      ? "The review pipeline completed. See the MergeLens PR discussion for findings and coverage."
      : "The review generated findings but could not publish every GitHub comment. Review the dashboard and retry.",
    detailsUrl,
    client: input.client ?? new GitHubRestCheckRunClient({ token: input.installationToken }),
    enabled: true
  });
}

/**
 * Resolve the selected provider server-side for the repository being reviewed.
 * A broken BYOK selection fails closed rather than silently sending source
 * code to another AI provider.
 */
export function createRepositoryReportGenerator(
  repositoryId: string,
  dependencies: {
    resolveCredential?: (id: string) => Promise<RepositoryCredential>;
    makeProvider?: (name: "openai", options: CreateLlmProviderOptions) => LlmProvider;
    generateReport?: (
      input: ReportGenerationInput,
      provider?: LlmProvider
    ) => Promise<AiReportGenerationResult>;
  } = {}
) {
  const resolveCredential = dependencies.resolveCredential ??
    ((id: string) => resolveRepositoryByokCredential({ repositoryId: id }));
  const generateReport = dependencies.generateReport ?? generateMergeLensReport;
  const makeProvider = dependencies.makeProvider ?? createLlmProvider;
  let providerPromise: Promise<LlmProvider | undefined> | undefined;

  return async (input: ReportGenerationInput) => {
    providerPromise ??= resolveCredential(repositoryId).then((selection) =>
      selection
        ? makeProvider("openai", {
            openAiCompatible: {
              baseUrl: selection.baseUrl,
              model: selection.model,
              apiKey: selection.apiKey
            }
          })
        : undefined
    );
    const provider = await providerPromise;
    return provider ? generateReport(input, provider) : generateReport(input);
  };
}

/** The PostgreSQL lock is held before obtaining GitHub tokens and through publication. */
export async function processPrAnalysisQueueJob(
  job: PrAnalysisQueueJob,
  // BullMQ supplies an optional job lock token as its second argument.
  // Accept that token without changing the registered worker signature.
  tokenOrDependencies?: string | {
    /** Test-only: substitute a dedicated PostgreSQL session. */
    createLockClient?: () => PrAnalysisLockSession;
    /** Test-only: replace external analysis and GitHub effects. */
    processUnlocked?: (job: PrAnalysisQueueJob) => Promise<ProcessPrAnalysisJobResult>;
    acquireTimeoutMs?: number;
    pollIntervalMs?: number;
  }
): Promise<ProcessPrAnalysisJobResult> {
  const dependencies = typeof tokenOrDependencies === "object" ? tokenOrDependencies : {};
  return withPrAnalysisAdvisoryLock({
    repositoryId: job.data.repositoryId,
    pullRequestNumber: job.data.pullRequestNumber,
    createClient: dependencies.createLockClient,
    acquireTimeoutMs: dependencies.acquireTimeoutMs,
    pollIntervalMs: dependencies.pollIntervalMs,
    // All the original job execution, retries and GitHub publish happen
    // under this *session*-level lock (not a DB transaction).
    run: () => dependencies.processUnlocked
      ? dependencies.processUnlocked(job)
      : processPrAnalysisQueueJobUnlocked(job)
  });
}

async function processPrAnalysisQueueJobUnlocked(job: PrAnalysisQueueJob) {
  const installationToken = await createInstallationAccessToken({
    installationId: job.data.installationId
  });

  const result = await processPrAnalysisJob({
    payload: job.data,
    reportGenerator: createRepositoryReportGenerator(job.data.repositoryId),
    executor: (context) =>
      executeGitHubPrAnalysis(context, installationToken.token),
    commentPoster: await createGitHubPrCommentPoster(
      job.data.installationId,
      installationToken.token
    )
  });
  try {
    await publishAnalysisCheckIfEnabled({
      payload: job.data,
      result,
      installationToken: installationToken.token,
      enabled: process.env.MERGELENS_ENABLE_GITHUB_CHECKS === "true",
      appId: Number(env.GITHUB_APP_ID)
    });
  } catch {
    // A network/checks permission error cannot trigger another PR review or
    // turn a successful analysis into a failed queue job.
    console.warn("MergeLens check-run publication failed (details redacted).");
  }
  if (result.status === "comment_failed") {
    // BullMQ must retry a failed/leased GitHub publication instead of
    // acknowledging and deleting the only delivery attempt.
    throw new Error("GitHub review publication failed; retry required.");
  }
  return result;
}
