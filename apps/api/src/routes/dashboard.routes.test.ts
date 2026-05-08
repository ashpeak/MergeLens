import { describe, expect, it, vi } from "vitest";

import { buildApp } from "../app.js";

describe("dashboard routes", () => {
  const authDb = {
    user: {
      upsert: vi.fn()
    },
    session: {
      create: vi.fn(),
      findUnique: vi.fn().mockResolvedValue({
        id: "session-uuid",
        userId: "user-uuid",
        tokenHash: "token-hash",
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        user: {
          id: "user-uuid",
          githubUserId: BigInt(123),
          githubLogin: "octocat",
          name: "Octo Cat",
          email: "octocat@example.com",
          avatarUrl: null
        }
      }),
      update: vi.fn().mockResolvedValue({
        id: "session-uuid",
        userId: "user-uuid",
        tokenHash: "token-hash",
        expiresAt: new Date("2099-01-01T00:00:00.000Z")
      }),
      deleteMany: vi.fn()
    }
  };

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

  it("requires authentication for real dashboard data", async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: "GET",
      url: "/api/dashboard"
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: "authentication_required"
    });

    await app.close();
  });

  it("returns 404 for missing analysis detail", async () => {
    const app = await buildApp({
      dashboard: {
        authDb: authDb as never,
        db: {
          analysisRun: {
            findFirst: vi.fn().mockResolvedValue(null)
          }
        } as never
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/dashboard/analyses/missing",
      headers: {
        cookie: "reviewforge_session=test-token"
      }
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "analysis_not_found"
    });

    await app.close();
  });
});
