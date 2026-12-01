import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

import { getSessionUser } from "../auth/session.js";
import { env } from "../config/env.js";
import type { AuthPersistence } from "../services/auth.service.js";
import type { OpenAiCompatibleDependencies } from "../ai/openai-compatible.provider.js";
import {
  ByokSettingsError,
  ByokTestCooldown,
  clearRepositoryByokSelection,
  createByokCredential,
  deleteByokCredential,
  getByokCredential,
  getRepositoryByokSelection,
  listByokCredentials,
  setRepositoryByokSelection,
  testByokCredential,
  updateByokCredential,
  type ByokPersistence
} from "../services/byok-credentials.service.js";

export type ByokRouteOptions = {
  authDb?: AuthPersistence;
  db?: ByokPersistence;
  encryptionKey?: string;
  allowedOrigins?: string[];
  testCooldown?: ByokTestCooldown;
  testProviderDependencies?: OpenAiCompatibleDependencies;
};

export function isAllowedByokMutation(request: FastifyRequest, allowedOrigins: string[]) {
  const origin = request.headers.origin;
  if (typeof origin !== "string" || origin === "null") return false;
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin && allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

function isJsonRequest(request: FastifyRequest) {
  const contentType = request.headers["content-type"];
  return typeof contentType === "string" &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType);
}

/** Only safe, static error codes leave these settings handlers. */
async function respond<T>(reply: FastifyReply, operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ByokSettingsError) {
      if (error.retryAfterSeconds !== undefined) {
        reply.header("retry-after", String(error.retryAfterSeconds));
      }
      return reply.code(error.status).send({
        error: error.code,
        ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {})
      });
    }
    // DB, validation and encryption errors may contain secrets or user-supplied URLs.
    return reply.code(500).send({ error: "byok_request_failed" });
  }
}

export async function registerByokRoutes(app: FastifyInstance, options: ByokRouteOptions = {}) {
  const allowedOrigins = options.allowedOrigins ?? [
    new URL(env.APP_BASE_URL).origin,
    new URL(env.API_BASE_URL).origin
  ];

  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/byok")) return;
    reply.header("cache-control", "no-store");
  });

  const authorize = async (request: FastifyRequest, reply: FastifyReply, needsJson = false) => {
    const user = await getSessionUser({ request, db: options.authDb });
    if (!user) {
      reply.code(401).send({ error: "authentication_required" });
      return null;
    }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      if (!isAllowedByokMutation(request, allowedOrigins)) {
        reply.code(403).send({ error: "invalid_request_origin" });
        return null;
      }
      if (needsJson && !isJsonRequest(request)) {
        reply.code(415).send({ error: "json_required" });
        return null;
      }
    }
    return user.id;
  };

  app.get("/api/byok/credentials", async (request, reply) => {
    const userId = await authorize(request, reply);
    if (!userId) return;
    return respond(reply, () => listByokCredentials({ userId, db: options.db }));
  });

  app.get<{ Params: { credentialId: string } }>(
    "/api/byok/credentials/:credentialId",
    async (request, reply) => {
      const userId = await authorize(request, reply);
      if (!userId) return;
      return respond(reply, () => getByokCredential({
        userId, credentialId: request.params.credentialId, db: options.db
      }));
    }
  );

  app.post<{ Params: { credentialId: string } }>(
    "/api/byok/credentials/:credentialId/test",
    async (request, reply) => {
      const userId = await authorize(request, reply, true);
      if (!userId) return;
      // The client must not supply code, prompt text or configuration overrides.
      if (!request.body || typeof request.body !== "object" ||
          Array.isArray(request.body) || Object.keys(request.body).length !== 0) {
        return reply.code(400).send({ error: "invalid_configuration" });
      }
      return respond(reply, () => testByokCredential({
        userId, credentialId: request.params.credentialId,
        db: options.db, encryptionKey: options.encryptionKey,
        cooldown: options.testCooldown,
        providerDependencies: options.testProviderDependencies
      }));
    }
  );

  app.post("/api/byok/credentials", async (request, reply) => {
    const userId = await authorize(request, reply, true);
    if (!userId) return;
    const result = await respond(reply, () => createByokCredential({
      userId, value: request.body, db: options.db, encryptionKey: options.encryptionKey
    }));
    if (!reply.sent) reply.code(201);
    return result;
  });

  app.put<{ Params: { credentialId: string } }>(
    "/api/byok/credentials/:credentialId",
    async (request, reply) => {
      const userId = await authorize(request, reply, true);
      if (!userId) return;
      return respond(reply, () => updateByokCredential({
        userId, credentialId: request.params.credentialId,
        value: request.body, db: options.db, encryptionKey: options.encryptionKey
      }));
    }
  );

  app.delete<{ Params: { credentialId: string } }>(
    "/api/byok/credentials/:credentialId",
    async (request, reply) => {
      const userId = await authorize(request, reply);
      if (!userId) return;
      return respond(reply, () => deleteByokCredential({
        userId, credentialId: request.params.credentialId, db: options.db
      }));
    }
  );

  app.get<{ Params: { repositoryId: string } }>(
    "/api/byok/repositories/:repositoryId/selection",
    async (request, reply) => {
      const userId = await authorize(request, reply);
      if (!userId) return;
      return respond(reply, () => getRepositoryByokSelection({
        userId, repositoryId: request.params.repositoryId, db: options.db
      }));
    }
  );

  app.put<{ Params: { repositoryId: string } }>(
    "/api/byok/repositories/:repositoryId/selection",
    async (request, reply) => {
      const userId = await authorize(request, reply, true);
      if (!userId) return;
      return respond(reply, () => setRepositoryByokSelection({
        userId, repositoryId: request.params.repositoryId, value: request.body, db: options.db
      }));
    }
  );

  app.delete<{ Params: { repositoryId: string } }>(
    "/api/byok/repositories/:repositoryId/selection",
    async (request, reply) => {
      const userId = await authorize(request, reply);
      if (!userId) return;
      return respond(reply, () => clearRepositoryByokSelection({
        userId, repositoryId: request.params.repositoryId, db: options.db
      }));
    }
  );
}
