import { describe, expect, it, vi } from "vitest";

import { buildApp } from "../app.js";

describe("dashboard routes", () => {
  it("serves demo dashboard data", async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: "GET",
      url: "/api/demo/dashboard"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      demo: true,
      repositories: [
        {
          fullName: "acme/checkout-service"
        }
      ],
      analyses: [
        {
          id: "demo-analysis-checkout-risk"
        }
      ]
    });

    await app.close();
  });

  it("returns 404 for missing analysis detail", async () => {
    const app = await buildApp({
      dashboard: {
        db: {
          analysisRun: {
            findUnique: vi.fn().mockResolvedValue(null)
          }
        } as never
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/dashboard/analyses/missing"
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "analysis_not_found"
    });

    await app.close();
  });
});
