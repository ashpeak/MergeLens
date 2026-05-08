import type { FastifyInstance, FastifyRequest } from "fastify";

import { getSessionUser } from "../auth/session.js";
import type { AuthPersistence } from "../services/auth.service.js";
import {
  getDashboardAnalysisDetail,
  getDashboardHome,
  listDashboardAnalyses,
  listDashboardPullRequests,
  listDashboardRepositories,
  type DashboardPersistence
} from "../services/dashboard.service.js";
import {
  getDemoAnalysisDetail,
  getDemoDashboardHome
} from "../services/demo-dashboard.service.js";

export type DashboardRouteOptions = {
  authDb?: AuthPersistence;
  db?: DashboardPersistence;
};

export async function registerDashboardRoutes(
  app: FastifyInstance,
  options: DashboardRouteOptions = {}
) {
  async function requireDashboardUser(request: FastifyRequest) {
    const user = await getSessionUser({
      request,
      db: options.authDb
    });

    return user;
  }

  app.get("/api/dashboard", async (request, reply) => {
    const user = await requireDashboardUser(request);

    if (!user) {
      return reply.code(401).send({
        error: "authentication_required"
      });
    }

    return getDashboardHome(options.db, {
      userId: user.id
    });
  });

  app.get("/api/dashboard/repositories", async (request, reply) => {
    const user = await requireDashboardUser(request);

    if (!user) {
      return reply.code(401).send({
        error: "authentication_required"
      });
    }

    return listDashboardRepositories(options.db, {
      userId: user.id
    });
  });

  app.get("/api/dashboard/pull-requests", async (request, reply) => {
    const user = await requireDashboardUser(request);

    if (!user) {
      return reply.code(401).send({
        error: "authentication_required"
      });
    }

    return listDashboardPullRequests(options.db, {
      userId: user.id
    });
  });

  app.get("/api/dashboard/analyses", async (request, reply) => {
    const user = await requireDashboardUser(request);

    if (!user) {
      return reply.code(401).send({
        error: "authentication_required"
      });
    }

    return listDashboardAnalyses(options.db, {
      userId: user.id
    });
  });

  app.get<{
    Params: {
      analysisId: string;
    };
  }>("/api/dashboard/analyses/:analysisId", async (request, reply) => {
    const user = await requireDashboardUser(request);

    if (!user) {
      return reply.code(401).send({
        error: "authentication_required"
      });
    }

    const analysis = await getDashboardAnalysisDetail(
      request.params.analysisId,
      options.db,
      {
        userId: user.id
      }
    );

    if (!analysis) {
      return reply.code(404).send({
        error: "analysis_not_found"
      });
    }

    return analysis;
  });

  app.get("/api/demo/dashboard", async () => getDemoDashboardHome());

  app.get<{
    Params: {
      analysisId: string;
    };
  }>("/api/demo/dashboard/analyses/:analysisId", async (request, reply) => {
    const analysis = getDemoAnalysisDetail(request.params.analysisId);

    if (!analysis) {
      return reply.code(404).send({
        error: "analysis_not_found"
      });
    }

    return analysis;
  });
}
