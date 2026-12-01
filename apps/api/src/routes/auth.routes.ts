import type { FastifyInstance, FastifyRequest } from "fastify";

import { env } from "../config/env.js";
import { parseCookies, serializeCookie } from "../auth/cookies.js";
import { getSessionToken, SESSION_COOKIE_NAME } from "../auth/session.js";
import {
  buildGitHubOAuthAuthorizeUrl,
  createOAuthState,
  createSession,
  deleteSession,
  exchangeGitHubOAuthCode,
  fetchGitHubUserProfile,
  findSessionUser,
  upsertGitHubUser,
  verifyOAuthState,
  type AuthPersistence
} from "../services/auth.service.js";
import {
  synchronizePersonalGitHubInstallations,
  type PersonalInstallationSyncStore
} from "../services/github-installation-sync.service.js";

const OAUTH_STATE_COOKIE_NAME = "mergelens_oauth_state";

export type AuthRouteOptions = {
  db?: AuthPersistence;
  installationSyncDb?: PersonalInstallationSyncStore;
  syncPersonalInstallations?: typeof synchronizePersonalGitHubInstallations;
  fetchImpl?: typeof fetch;
  githubClientId?: string;
  githubClientSecret?: string;
  sessionSecret?: string;
};

function getCookie(request: FastifyRequest, name: string) {
  return parseCookies(request.headers.cookie).get(name);
}

function shouldUseSecureCookies(request: FastifyRequest) {
  const forwardedProto = request.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;

  return env.NODE_ENV === "production" || proto === "https";
}

function clearCookie(name: string, secure: boolean) {
  return serializeCookie(name, "", {
    maxAge: 0,
    secure
  });
}

function publicUser(user: Awaited<ReturnType<typeof findSessionUser>>) {
  if (!user) {
    return null;
  }

  return {
    id: user.id,
    githubUserId: user.githubUserId?.toString() ?? null,
    githubLogin: user.githubLogin ?? null,
    name: user.name ?? null,
    email: user.email ?? null,
    avatarUrl: user.avatarUrl ?? null
  };
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  options: AuthRouteOptions = {}
) {
  app.get("/api/auth/github/login", async (request, reply) => {
    const secure = shouldUseSecureCookies(request);

    try {
      const signedState = createOAuthState(options.sessionSecret);
      const authorizeUrl = buildGitHubOAuthAuthorizeUrl({
        clientId: options.githubClientId,
        state: signedState
      });

      reply.header(
        "set-cookie",
        serializeCookie(OAUTH_STATE_COOKIE_NAME, signedState, {
          maxAge: 60 * 10,
          secure
        })
      );

      return reply.redirect(authorizeUrl);
    } catch (error) {
      request.log.error({ error }, "GitHub OAuth login failed to start");

      return reply.code(500).send({
        error: "github_oauth_not_configured"
      });
    }
  });

  app.get<{
    Querystring: {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
      installation_id?: string;
      setup_action?: string;
    };
  }>("/api/auth/github/callback", async (request, reply) => {
    const secure = shouldUseSecureCookies(request);
    const signedState = getCookie(request, OAUTH_STATE_COOKIE_NAME);

    if (request.query.error) {
      reply.header("set-cookie", clearCookie(OAUTH_STATE_COOKIE_NAME, secure));
      return reply.redirect(
        `${env.APP_BASE_URL}/login?error=${encodeURIComponent(request.query.error)}`
      );
    }

    if (!request.query.code) {
      return reply.code(400).send({
        error: "missing_oauth_code"
      });
    }

    const isValidState = verifyOAuthState({
      signedState,
      returnedState: request.query.state,
      secret: options.sessionSecret
    });

    if (!isValidState) {
      reply.header("set-cookie", clearCookie(OAUTH_STATE_COOKIE_NAME, secure));

      if (request.query.installation_id || request.query.setup_action) {
        const params = new URLSearchParams({
          installed: "1"
        });

        if (request.query.installation_id) {
          params.set("installation_id", request.query.installation_id);
        }

        return reply.redirect(`${env.APP_BASE_URL}/login?${params.toString()}`);
      }

      return reply.redirect(`${env.APP_BASE_URL}/login?error=invalid_oauth_state`);
    }

    try {
      const accessToken = await exchangeGitHubOAuthCode({
        code: request.query.code,
        clientId: options.githubClientId,
        clientSecret: options.githubClientSecret,
        fetchImpl: options.fetchImpl
      });
      const profile = await fetchGitHubUserProfile({
        accessToken,
        fetchImpl: options.fetchImpl
      });
      const user = await upsertGitHubUser({
        profile,
        db: options.db
      });
      try {
        await (options.syncPersonalInstallations ?? synchronizePersonalGitHubInstallations)({
          profile,
          userId: user.id,
          db: options.installationSyncDb
        });
      } catch {
        // A temporary GitHub outage must not prevent OAuth login. A later
        // login retries discovery; never expose GitHub tokens/errors in logs.
        request.log.warn("Personal GitHub App installation synchronization deferred.");
      }
      const session = await createSession({
        userId: user.id,
        db: options.db
      });

      reply.header("set-cookie", [
        clearCookie(OAUTH_STATE_COOKIE_NAME, secure),
        serializeCookie(SESSION_COOKIE_NAME, session.token, {
          maxAge: session.maxAge,
          secure
        })
      ]);

      return reply.redirect(env.APP_BASE_URL);
    } catch (error) {
      request.log.error({ error }, "GitHub OAuth callback failed");
      reply.header("set-cookie", clearCookie(OAUTH_STATE_COOKIE_NAME, secure));

      return reply.redirect(
        `${env.APP_BASE_URL}/login?error=github_oauth_failed`
      );
    }
  });

  app.get("/api/auth/me", async (request) => {
    const user = await findSessionUser({
      token: getSessionToken(request),
      db: options.db
    });

    return {
      authenticated: Boolean(user),
      user: publicUser(user)
    };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const secure = shouldUseSecureCookies(request);

    await deleteSession({
      token: getSessionToken(request),
      db: options.db
    });

    reply.header("set-cookie", clearCookie(SESSION_COOKIE_NAME, secure));

    return {
      ok: true
    };
  });

  app.get("/api/auth/logout", async (request, reply) => {
    const secure = shouldUseSecureCookies(request);

    await deleteSession({
      token: getSessionToken(request),
      db: options.db
    });

    reply.header("set-cookie", clearCookie(SESSION_COOKIE_NAME, secure));

    return reply.redirect(`${env.APP_BASE_URL}/login`);
  });
}
