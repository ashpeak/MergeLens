import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import { registerHealthRoutes } from "./health.routes.js";

describe("health and readiness routes", () => {
  it("keeps liveness healthy but marks a missing Redis dependency not ready", async () => {
    const app = Fastify();
    const readiness = vi.fn().mockResolvedValue({
      status: "unavailable",
      dependencies: { postgresql: "ok", redis: "unavailable" }
    });
    await app.register(registerHealthRoutes, { readiness });
    try {
      const live = await app.inject({ method: "GET", url: "/api/health" });
      expect(live.statusCode).toBe(200);
      expect(live.json()).toMatchObject({ status: "ok" });
      const ready = await app.inject({ method: "GET", url: "/api/ready" });
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toEqual({
        status: "unavailable",
        dependencies: { postgresql: "ok", redis: "unavailable" }
      });
      expect(readiness).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("responds 200 when both PostgreSQL and Redis are available", async () => {
    const app = Fastify();
    await app.register(registerHealthRoutes, {
      readiness: async () => ({
        status: "ready",
        dependencies: { postgresql: "ok", redis: "ok" }
      })
    });
    try {
      const response = await app.inject({ method: "GET", url: "/api/ready" });
      expect(response.statusCode).toBe(200);
      expect(response.json().dependencies).toEqual({
        postgresql: "ok",
        redis: "ok"
      });
    } finally {
      await app.close();
    }
  });
});
