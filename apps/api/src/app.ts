import Fastify from "fastify";

import { env } from "./config/env.js";
import { registerHealthRoutes } from "./routes/health.routes.js";

export function buildApp() {
  const app = Fastify({
    logger: env.NODE_ENV === "test" ? false : true
  });

  app.register(registerHealthRoutes);

  return app;
}
