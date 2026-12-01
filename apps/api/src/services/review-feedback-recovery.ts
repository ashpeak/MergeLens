import { createInstallationAccessToken } from "../github/github-app-auth.js";
import { GitHubRestIssueCommentClient } from "../github/pr-comment.service.js";
import { recoverReviewFeedbackReplies } from "./review-feedback.service.js";

export type FeedbackRecoveryDependencies = {
  recover?: typeof recoverReviewFeedbackReplies;
  getInstallationToken?: (installationId: number) => Promise<string>;
  intervalMs?: number;
  onError?: () => void;
};

/**
 * Fire-and-forget at startup, then a bounded periodic scan. The DB dispatcher
 * has lease-token CAS so API/worker replicas may safely scan concurrently.
 * Nothing makes network requests before the caller explicitly starts this.
 */
export function startReviewFeedbackRecovery(
  dependencies: FeedbackRecoveryDependencies = {}
) {
  const recover = dependencies.recover ?? recoverReviewFeedbackReplies;
  const getToken = dependencies.getInstallationToken ??
    (async (installationId: number) =>
      (await createInstallationAccessToken({ installationId })).token);
  const intervalMs = Math.min(600_000, Math.max(10_000, dependencies.intervalMs ?? 60_000));
  let stopped = false;
  let inFlight: Promise<void> | undefined;

  const sweep = () => {
    if (stopped || inFlight) return;
    inFlight = Promise.resolve().then(async () => {
      const result = await recover({
        createClient: async (installationId) =>
          new GitHubRestIssueCommentClient({ token: await getToken(installationId) }),
        batchSize: 25
      });
      if (result.failed > 0) {
        console.warn("MergeLens feedback reply recovery had failed items", {
          failedCount: result.failed
        });
      }
    }).catch(() => {
      // Never include sensitive GitHub errors, tokens, or comment text in logs.
      dependencies.onError?.();
      console.warn("MergeLens feedback reply recovery will retry (details redacted).");
    }).finally(() => {
      inFlight = undefined;
    });
  };

  const timer = setInterval(sweep, intervalMs);
  timer.unref?.();
  sweep();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    }
  };
}
