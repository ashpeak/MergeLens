import { describe, expect, it, vi } from "vitest";

import { buildApp } from "../app.js";

function cookieValue(setCookie: string | string[] | undefined, name: string) {
  const cookies = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  const cookie = cookies.find((value) => value.startsWith(`${name}=`));
  const rawValue = cookie?.split(";")[0]?.split("=").slice(1).join("=");

  return rawValue ? decodeURIComponent(rawValue) : undefined;
}

describe("auth routes", () => {
  it("starts GitHub OAuth with a signed state cookie", async () => {
    const app = await buildApp({
      auth: {
        githubClientId: "client-id",
        sessionSecret: "test-session-secret"
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/auth/github/login"
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toContain(
      "https://github.com/login/oauth/authorize"
    );
    expect(response.headers.location).toContain("client_id=client-id");
    expect(
      cookieValue(response.headers["set-cookie"], "mergelens_oauth_state")
    ).toContain(".");

    await app.close();
  });

  it("creates a user session from the GitHub OAuth callback", async () => {
    const user = {
      id: "user-id",
      githubUserId: BigInt(123),
      githubLogin: "octocat",
      name: "Octo Cat",
      email: "octocat@example.com",
      avatarUrl: "https://avatars.githubusercontent.com/u/123"
    };
    const db = {
      user: {
        upsert: vi.fn().mockResolvedValue(user)
      },
      session: {
        create: vi.fn().mockResolvedValue({
          id: "session-id",
          userId: user.id,
          tokenHash: "hash",
          expiresAt: new Date()
        }),
        findUnique: vi.fn(),
        update: vi.fn(),
        deleteMany: vi.fn()
      }
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "github-token" }), {
          status: 200
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 123,
            login: "octocat",
            name: "Octo Cat",
            email: "octocat@example.com",
            avatar_url: "https://avatars.githubusercontent.com/u/123"
          }),
          {
            status: 200
          }
        )
      );
    const syncPersonalInstallations = vi.fn().mockResolvedValue({
      syncedInstallations: 1, syncedRepositories: 2
    });
    const app = await buildApp({
      auth: {
        db,
        fetchImpl,
        syncPersonalInstallations,
        githubClientId: "client-id",
        githubClientSecret: "client-secret",
        sessionSecret: "test-session-secret"
      }
    });
    const loginResponse = await app.inject({
      method: "GET",
      url: "/api/auth/github/login"
    });
    const signedState = cookieValue(
      loginResponse.headers["set-cookie"],
      "mergelens_oauth_state"
    );
    const returnedState = signedState?.split(".")[0];
    const callbackResponse = await app.inject({
      method: "GET",
      url: `/api/auth/github/callback?code=code&state=${returnedState}`,
      headers: {
        cookie: `mergelens_oauth_state=${encodeURIComponent(signedState ?? "")}`
      }
    });

    expect(callbackResponse.statusCode).toBe(302);
    expect(callbackResponse.headers.location).toBe("http://localhost:3000");
    expect(db.user.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          githubUserId: BigInt(123)
        }
      })
    );
    expect(syncPersonalInstallations).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-id",
      profile: expect.objectContaining({ id: 123, login: "octocat" })
    }));
    expect(db.session.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: "user-id"
        })
      })
    );
    expect(
      cookieValue(callbackResponse.headers["set-cookie"], "mergelens_session")
    ).toBeTruthy();

    await app.close();
  });

  it("redirects GitHub App installation callbacks without accepting missing OAuth state", async () => {
    const app = await buildApp({
      auth: {
        sessionSecret: "test-session-secret"
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/auth/github/callback?code=code&installation_id=123&setup_action=install"
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(
      "http://localhost:3000/login?installed=1&installation_id=123"
    );

    await app.close();
  });

  it("returns the current authenticated user", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const db = {
      user: {
        upsert: vi.fn()
      },
      session: {
        create: vi.fn(),
        findUnique: vi.fn().mockResolvedValue({
          id: "session-id",
          userId: "user-id",
          tokenHash:
            "a7c0ee01cf4bbd5237f8d4b36f2f41277a7e219e9f017a9f2f10ef238ea056f2",
          expiresAt,
          user: {
            id: "user-id",
            githubUserId: BigInt(123),
            githubLogin: "octocat",
            name: "Octo Cat",
            email: "octocat@example.com",
            avatarUrl: null
          }
        }),
        update: vi.fn().mockResolvedValue({
          id: "session-id",
          userId: "user-id",
          tokenHash: "hash",
          expiresAt
        }),
        deleteMany: vi.fn()
      }
    };
    const app = await buildApp({
      auth: {
        db
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: {
        cookie: "mergelens_session=test-token"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      authenticated: true,
      user: {
        githubLogin: "octocat"
      }
    });

    await app.close();
  });

  it("clears the session cookie on logout", async () => {
    const db = {
      user: {
        upsert: vi.fn()
      },
      session: {
        create: vi.fn(),
        findUnique: vi.fn(),
        update: vi.fn(),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 })
      }
    };
    const app = await buildApp({
      auth: {
        db
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        cookie: "mergelens_session=test-token"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(response.headers["set-cookie"]).toContain("Max-Age=0");

    await app.close();
  });
});
