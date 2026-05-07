import Fastify from "fastify";
import rawBody from "fastify-raw-body";

import { env } from "./config/env.js";
import {
  registerAuthRoutes,
  type AuthRouteOptions
} from "./routes/auth.routes.js";
import {
  registerDashboardRoutes,
  type DashboardRouteOptions
} from "./routes/dashboard.routes.js";
import {
  registerGithubWebhookRoutes,
  type GithubWebhookRouteOptions
} from "./routes/github-webhook.routes.js";
import { registerHealthRoutes } from "./routes/health.routes.js";

export type BuildAppOptions = {
  auth?: AuthRouteOptions;
  dashboard?: DashboardRouteOptions;
  githubWebhook?: GithubWebhookRouteOptions;
};

export async function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: env.NODE_ENV === "test" ? false : true
  });

  await app.register(rawBody, {
    encoding: "utf8",
    global: false,
    runFirst: true
  });

  app.register(registerHealthRoutes);
  app.register(registerAuthRoutes, options.auth ?? {});
  app.register(registerDashboardRoutes, options.dashboard ?? {});
  app.register(registerGithubWebhookRoutes, options.githubWebhook ?? {});

  return app;
}
