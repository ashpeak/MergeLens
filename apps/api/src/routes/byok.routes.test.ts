import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApp } from "../app.js";
import {
  ByokTestCooldown,
  encryptByokApiKey,
  type ByokPersistence
} from "../services/byok-credentials.service.js";
import type { ByokRouteOptions } from "./byok.routes.js";

const userId = "11111111-1111-4111-8111-111111111111";
const outsiderId = "22222222-2222-4222-8222-222222222222";
const credentialId = "33333333-3333-4333-8333-333333333333";
const repositoryId = "44444444-4444-4444-8444-444444444444";
const apiKey = "sk-extremely-confidential-98765";
const encryptionKey = "a".repeat(64);
const now = new Date("2026-10-25T15:00:00.000Z");
const origin = "http://localhost:3000";
const headers = {
  cookie: "mergelens_session=session-token",
  origin,
  "content-type": "application/json"
};

const value = {
  label: "Primary LLM",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-6",
  apiKey
};

function mocks() {
  const authDb = {
    session: {
      findUnique: vi.fn().mockResolvedValue({
        id: "session-uuid", tokenHash: "hash", userId,
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        user: { id: userId, githubUserId: BigInt(123), githubLogin: "owner" }
      }),
      update: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn()
    }
  };
  const record = {
    id: credentialId, userId, label: value.label,
    provider: "openai_compatible", baseUrl: value.baseUrl, model: value.model,
    encryptedApiKey: "encrypted-data", keyIv: "iv", keyTag: "tag",
    createdAt: now, updatedAt: now
  };
  const byokCredential = {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...record, ...data })),
    findMany: vi.fn().mockResolvedValue([record]),
    findFirst: vi.fn(async ({ where }: { where: { userId: string; id: string } }) =>
      where.userId === userId && where.id === credentialId ? record : null),
    updateMany: vi.fn(async ({ where }: { where: { userId: string; id: string } }) => ({
      count: where.userId === userId && where.id === credentialId ? 1 : 0
    })),
    deleteMany: vi.fn(async ({ where }: { where: { userId: string; id: string } }) => ({
      count: where.userId === userId && where.id === credentialId ? 1 : 0
    }))
  };
  const repository = {
    findFirst: vi.fn(async ({ where }: { where: { id: string; installation?: { userId: string; accountType: string } } }) =>
      where.id === repositoryId && (!where.installation ||
        (where.installation.userId === userId && where.installation.accountType === "User"))
        ? { id: repositoryId, installation: { userId, accountType: "User" } } : null)
  };
  const repositoryByokSelection = {
    findFirst: vi.fn().mockResolvedValue({ userId, repositoryId, credentialId }),
    upsert: vi.fn().mockResolvedValue({ userId, repositoryId, credentialId }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 })
  };
  return {
    authDb,
    db: { repository, repositoryByokSelection, byokCredential } as unknown as ByokPersistence,
    repository, repositoryByokSelection, byokCredential
  };
}

const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];

async function testApp(
  options = mocks(),
  testOverrides: Pick<ByokRouteOptions, "testCooldown" | "testProviderDependencies"> = {}
) {
  const app = await buildApp({
    byok: {
      authDb: options.authDb as never,
      db: options.db,
      encryptionKey,
      allowedOrigins: [origin],
      ...testOverrides
    }
  });
  apps.push(app);
  return app;
}

function mockSavedKey(options: ReturnType<typeof mocks>) {
  options.byokCredential.findFirst.mockResolvedValue({
    id: credentialId,
    userId,
    label: value.label,
    provider: "openai_compatible",
    baseUrl: value.baseUrl,
    model: value.model,
    ...encryptByokApiKey({ apiKey, userId, credentialId, encryptionKey }),
    createdAt: now,
    updatedAt: now
  });
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

describe("authenticated BYOK settings API", () => {
  it("requires a session to list or mutate credentials", async () => {
    const options = mocks();
    options.authDb.session.findUnique.mockResolvedValue(null);
    const app = await testApp(options);

    const list = await app.inject({ method: "GET", url: "/api/byok/credentials" });
    const create = await app.inject({
      method: "POST", url: "/api/byok/credentials", headers,
      payload: value
    });
    expect(list.statusCode).toBe(401);
    expect(create.statusCode).toBe(401);
    expect(options.byokCredential.create).not.toHaveBeenCalled();
  });

  it("encrypts API key during POST and returns only public metadata", async () => {
    const options = mocks();
    const app = await testApp(options);

    const response = await app.inject({
      method: "POST", url: "/api/byok/credentials", headers,
      payload: value
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      label: value.label, baseUrl: value.baseUrl, model: value.model, hasApiKey: true
    });
    expect(response.body).not.toContain(apiKey);
    expect(response.body).not.toContain("encryptedApiKey");
    expect(response.body).not.toContain("keyIv");
    const stored = options.byokCredential.create.mock.calls[0]?.[0].data;
    expect(stored).not.toHaveProperty("apiKey");
    expect(String(stored?.encryptedApiKey)).not.toContain(apiKey);
    expect(response.headers["cache-control"]).toBe("no-store");

    const list = await app.inject({
      method: "GET", url: "/api/byok/credentials", headers: { cookie: headers.cookie }
    });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(apiKey);
    expect(list.body).not.toContain("keyTag");
    expect(options.byokCredential.findMany).toHaveBeenCalledWith({
      where: { userId }, orderBy: { createdAt: "desc" }
    });
  });

  it.each([
    { origin: "https://attacker.example" },
    { origin: undefined },
    { origin: "null" },
    { origin, "sec-fetch-site": "cross-site" }
  ])("blocks cross-site or missing-origin mutation %j", async (change) => {
    const options = mocks();
    const app = await testApp(options);
    const response = await app.inject({
      method: "POST", url: "/api/byok/credentials",
      headers: Object.fromEntries(
        Object.entries({ ...headers, ...change }).filter(([, headerValue]) => headerValue !== undefined)
      ),
      payload: value
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "invalid_request_origin" });
    expect(options.byokCredential.create).not.toHaveBeenCalled();
  });

  it("requires JSON for credential mutations and rejects invalid schema", async () => {
    const options = mocks();
    const app = await testApp(options);
    const wrongContent = await app.inject({
      method: "POST", url: "/api/byok/credentials",
      headers: { ...headers, "content-type": "text/plain" },
      payload: "not-json"
    });
    expect(wrongContent.statusCode).toBe(415);

    const invalid = await app.inject({
      method: "POST", url: "/api/byok/credentials", headers,
      payload: { ...value, baseUrl: "http://127.0.0.1/secret", extra: "not allowed" }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain("127.0.0.1");
    expect(options.byokCredential.create).not.toHaveBeenCalled();
  });

  it("denies cross-user credential read/update/delete without disclosing secret", async () => {
    const options = mocks();
    options.authDb.session.findUnique.mockResolvedValue({
      user: { id: outsiderId }, expiresAt: new Date("2099-01-01"), tokenHash: "hash"
    });
    const app = await testApp(options);

    const base = `/api/byok/credentials/${credentialId}`;
    const read = await app.inject({ method: "GET", url: base, headers });
    const update = await app.inject({
      method: "PUT", url: base, headers, payload: { label: "takeover" }
    });
    const remove = await app.inject({
      method: "DELETE", url: base, headers: { cookie: headers.cookie, origin }
    });
    expect([read.statusCode, update.statusCode, remove.statusCode]).toEqual([404, 404, 404]);
    expect(read.body).not.toContain(apiKey);
    expect(options.byokCredential.updateMany).toHaveBeenCalledWith({
      where: { id: credentialId, userId: outsiderId }, data: { label: "takeover" }
    });
    expect(options.byokCredential.deleteMany).toHaveBeenCalledWith({
      where: { id: credentialId, userId: outsiderId }
    });
  });

  it("checks installation owner and key owner when selecting credentials for a repo", async () => {
    const options = mocks();
    const app = await testApp(options);
    const url = `/api/byok/repositories/${repositoryId}/selection`;
    const chosen = await app.inject({
      method: "PUT", url, headers, payload: { credentialId }
    });
    expect(chosen.statusCode).toBe(200);
    expect(chosen.json()).toEqual({ repositoryId, credentialId });
    expect(options.repository.findFirst).toHaveBeenCalledWith({
      where: { id: repositoryId, isActive: true, installation: { userId, accountType: "User" } }
    });

    const different = mocks();
    different.authDb.session.findUnique.mockResolvedValue({
      user: { id: outsiderId }, expiresAt: new Date("2099-01-01"), tokenHash: "hash"
    });
    const otherApp = await testApp(different);
    const denied = await otherApp.inject({
      method: "PUT", url, headers, payload: { credentialId }
    });
    expect(denied.statusCode).toBe(404);
    expect(different.repositoryByokSelection.upsert).not.toHaveBeenCalled();
  });

  it("does not expose raw provider configuration when DB throws", async () => {
    const options = mocks();
    options.byokCredential.create.mockRejectedValueOnce(new Error(`DB error: ${apiKey} https://private.invalid`));
    const app = await testApp(options);
    const response = await app.inject({
      method: "POST", url: "/api/byok/credentials", headers, payload: value
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "byok_request_failed" });
    expect(response.body).not.toContain(apiKey);
    expect(response.body).not.toContain("private.invalid");
  });

  it("requires session, trusted Origin, JSON and fixed empty body before any connection test", async () => {
    const options = mocks();
    mockSavedKey(options);
    const fetchImpl = vi.fn();
    const app = await testApp(options, {
      testCooldown: new ByokTestCooldown(),
      testProviderDependencies: { fetchImpl: fetchImpl as typeof fetch }
    });
    const url = `/api/byok/credentials/${credentialId}/test`;
    const unauthenticated = mocks();
    unauthenticated.authDb.session.findUnique.mockResolvedValue(null);
    const unauthApp = await testApp(unauthenticated);
    const noAuth = await unauthApp.inject({ method: "POST", url, headers, payload: {} });
    const badOrigin = await app.inject({ method: "POST", url, headers: { ...headers, origin: "https://evil.example" }, payload: {} });
    const badType = await app.inject({ method: "POST", url, headers: { ...headers, "content-type": "text/plain" }, payload: "{}" });
    const customPrompt = await app.inject({ method: "POST", url, headers, payload: { messages: [{ content: "secret" }] } });
    expect([noAuth.statusCode, badOrigin.statusCode, badType.statusCode, customPrompt.statusCode]).toEqual([401, 403, 415, 400]);
    expect(options.byokCredential.findFirst).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("tests only its owner's stored key, returns static result, then enforces per-user cooldown", async () => {
    const options = mocks();
    mockSavedKey(options);
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: `model output contains ${apiKey}` } }]
    })));
    const app = await testApp(options, {
      testCooldown: new ByokTestCooldown(),
      testProviderDependencies: { fetchImpl: fetchImpl as typeof fetch, resolveHostname: async () => ["8.8.8.8"] }
    });
    const url = `/api/byok/credentials/${credentialId}/test`;
    const first = await app.inject({ method: "POST", url, headers, payload: {} });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ status: "connected" });
    expect(first.body).not.toContain(apiKey);
    expect(first.headers["cache-control"]).toBe("no-store");
    const second = await app.inject({ method: "POST", url, headers, payload: {} });
    expect(second.statusCode).toBe(429);
    expect(second.json()).toMatchObject({ error: "test_cooldown", retryAfterSeconds: 60 });
    expect(second.headers["retry-after"]).toBe("60");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const outsider = mocks();
    outsider.authDb.session.findUnique.mockResolvedValue({
      user: { id: outsiderId }, expiresAt: new Date("2099-01-01"), tokenHash: "hash"
    });
    const outsideApp = await testApp(outsider, {
      testCooldown: new ByokTestCooldown(),
      testProviderDependencies: { fetchImpl: fetchImpl as typeof fetch, resolveHostname: async () => ["8.8.8.8"] }
    });
    const denied = await outsideApp.inject({ method: "POST", url, headers, payload: {} });
    expect(denied.statusCode).toBe(404);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, "provider_auth_failed", 422],
    [429, "provider_rate_limited", 429]
  ] as const)("sanitizes provider HTTP %i as %s", async (http, code, status) => {
    const options = mocks();
    mockSavedKey(options);
    const fetchImpl = vi.fn().mockResolvedValue(new Response(`server secret ${apiKey}`, { status: http }));
    const app = await testApp(options, {
      testCooldown: new ByokTestCooldown(),
      testProviderDependencies: { fetchImpl: fetchImpl as typeof fetch, resolveHostname: async () => ["8.8.8.8"] }
    });
    const response = await app.inject({
      method: "POST", url: `/api/byok/credentials/${credentialId}/test`, headers, payload: {}
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({ error: code });
    expect(response.body).not.toContain(apiKey);
    expect(response.headers["cache-control"]).toBe("no-store");
  });
});
