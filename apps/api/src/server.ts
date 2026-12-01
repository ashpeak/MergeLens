import { env } from "./config/env.js";
import { buildApp } from "./app.js";
import {
  closeAnalysisQueue,
  startAnalysisOutboxRecovery
} from "./queues/analysis.queue.js";
import { startReviewFeedbackRecovery } from "./services/review-feedback-recovery.js";

const app = await buildApp();
// Recover committed enqueue intents even when no new webhook arrives.
const outboxRecovery = startAnalysisOutboxRecovery();
const feedbackRecovery = startReviewFeedbackRecovery();

const shutdown = async (signal: NodeJS.Signals) => {
  app.log.info({ signal }, "Shutting down API server");
  await outboxRecovery.stop();
  await feedbackRecovery.stop();
  await app.close();
  await closeAnalysisQueue();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try {
  await app.listen({
    host: "0.0.0.0",
    port: env.PORT
  });
} catch (error) {
  app.log.error(error);
  await outboxRecovery.stop();
  await feedbackRecovery.stop();
  await app.close();
  await closeAnalysisQueue();
  process.exit(1);
}
