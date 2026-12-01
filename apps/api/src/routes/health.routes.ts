import type { FastifyInstance } from "fastify";

import { MERGELENS_APP_NAME } from "@mergelens/shared";

import { env } from "../config/env.js";
import {
  createDependencyReadinessChecker,
  type DependencyReadiness
} from "../services/dependency-readiness.service.js";

function healthResponse() {
  return {
    status: "ok",
    service: `${MERGELENS_APP_NAME} API`,
    environment: env.NODE_ENV
  };
}

export async function registerHealthRoutes(
  app: FastifyInstance,
  options: { readiness?: () => Promise<DependencyReadiness> } = {}
) {
  app.get("/health", async () => healthResponse());
  app.get("/api/health", async () => healthResponse());
  const readiness = options.readiness ?? createDependencyReadinessChecker();
  app.get("/api/ready", async (_request, reply) => {
    const status = await readiness();
    return reply.code(status.status === "ready" ? 200 : 503).send(status);
  });
}
