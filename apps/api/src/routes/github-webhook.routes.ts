import type { FastifyInstance, FastifyRequest } from "fastify";

import { env } from "../config/env.js";
import {
  processGitHubWebhook,
  type GitHubWebhookServiceDependencies
} from "../services/github-webhook.service.js";
import { verifyGitHubWebhookSignature } from "../github/webhook-verifier.js";

export type GithubWebhookRouteOptions = GitHubWebhookServiceDependencies & {
  webhookSecret?: string;
};

function readHeader(request: FastifyRequest, name: string) {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export async function registerGithubWebhookRoutes(
  app: FastifyInstance,
  options: GithubWebhookRouteOptions = {}
) {
  app.post(
    "/api/github/webhooks",
    {
      config: {
        rawBody: true
      }
    },
    async (request, reply) => {
      const webhookSecret = options.webhookSecret ?? env.GITHUB_WEBHOOK_SECRET;

      if (!webhookSecret) {
        request.log.error("GITHUB_WEBHOOK_SECRET is not configured");
        return reply.code(500).send({
          error: "webhook_secret_not_configured"
        });
      }

      const rawBody = request.rawBody;

      if (!rawBody) {
        return reply.code(400).send({
          error: "missing_raw_body"
        });
      }

      const signature = readHeader(request, "x-hub-signature-256");
      const deliveryId = readHeader(request, "x-github-delivery");
      const eventName = readHeader(request, "x-github-event");

      if (!deliveryId || !eventName) {
        return reply.code(400).send({
          error: "missing_github_headers"
        });
      }

      const isValidSignature = verifyGitHubWebhookSignature({
        rawBody,
        signature,
        secret: webhookSecret
      });

      if (!isValidSignature) {
        return reply.code(401).send({
          error: "invalid_signature"
        });
      }

      const result = await processGitHubWebhook({
        deliveryId,
        eventName,
        payload: request.body,
        db: options.db,
        queue: options.queue,
        verifyCommentPermission: options.verifyCommentPermission
      });

      return reply.code(202).send(result);
    }
  );
}
