import type { FastifyInstance } from "fastify";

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
  db?: DashboardPersistence;
};

export async function registerDashboardRoutes(
  app: FastifyInstance,
  options: DashboardRouteOptions = {}
) {
  app.get("/api/dashboard", async () => getDashboardHome(options.db));

  app.get("/api/dashboard/repositories", async () =>
    listDashboardRepositories(options.db)
  );

  app.get("/api/dashboard/pull-requests", async () =>
    listDashboardPullRequests(options.db)
  );

  app.get("/api/dashboard/analyses", async () =>
    listDashboardAnalyses(options.db)
  );

  app.get<{
    Params: {
      analysisId: string;
    };
  }>("/api/dashboard/analyses/:analysisId", async (request, reply) => {
    const analysis = await getDashboardAnalysisDetail(
      request.params.analysisId,
      options.db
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
