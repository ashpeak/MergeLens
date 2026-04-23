import type { FastifyInstance } from "fastify";

import { REVIEWFORGE_APP_NAME } from "@reviewforge/shared";

import { env } from "../config/env.js";

function healthResponse() {
  return {
    status: "ok",
    service: `${REVIEWFORGE_APP_NAME} API`,
    environment: env.NODE_ENV
  };
}

export async function registerHealthRoutes(app: FastifyInstance) {
  app.get("/health", async () => healthResponse());
  app.get("/api/health", async () => healthResponse());
}
