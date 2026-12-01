import { describe, expect, it, vi } from "vitest";

import {
  createByokCredential,
  ByokTestCooldown,
  decryptByokApiKey,
  deleteByokCredential,
  encryptByokApiKey,
  getByokCredential,
  getRepositoryByokSelection,
  isSafeByokBaseUrl,
  listByokCredentials,
  resolveRepositoryByokCredential,
  setRepositoryByokSelection,
  testByokCredential,
  updateByokCredential,
  type ByokPersistence,
  type ByokCredentialRecord
} from "./byok-credentials.service.js";

const secretKey = "a".repeat(64);
const userId = "11111111-1111-4111-8111-111111111111";
const otherUser = "22222222-2222-4222-8222-222222222222";
const credentialId = "33333333-3333-4333-8333-333333333333";
const repositoryId = "44444444-4444-4444-8444-444444444444";
const apiKey = "sk-private-can-never-leak-123";
const now = new Date("2026-10-25T15:00:00Z");
const inputValue = {
  label: "My private key",
  provider: "openai_compatible",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-6",
  apiKey
};

function credential(overrides: Partial<ByokCredentialRecord> = {}): ByokCredentialRecord {
  return {
    id: credentialId,
    userId,
    label: inputValue.label,
    provider: inputValue.provider,
    baseUrl: inputValue.baseUrl,
    model: inputValue.model,
    ...encryptByokApiKey({ apiKey, userId, credentialId, encryptionKey: secretKey }),
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function mockDb() {
  const row = credential();
  const byokCredential = {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...row, ...data })),
    findMany: vi.fn().mockResolvedValue([row]),
    findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
      where.id === credentialId && where.userId === userId ? row : null),
    updateMany: vi.fn(async ({ where }: { where: { id: string; userId: string } }) => ({
      count: where.id === credentialId && where.userId === userId ? 1 : 0
    })),
    deleteMany: vi.fn(async ({ where }: { where: { id: string; userId: string } }) => ({
      count: where.id === credentialId && where.userId === userId ? 1 : 0
    }))
  };
  const repository = {
    findFirst: vi.fn(async ({ where }: { where: { id: string; installation?: { userId: string; accountType: string } } }) =>
      where.id === repositoryId &&
        (!where.installation || (where.installation.userId === userId && where.installation.accountType === "User"))
        ? { id: repositoryId, installation: { userId, accountType: "User" } } : null)
  };
  const repositoryByokSelection = {
    findFirst: vi.fn().mockResolvedValue({
      userId, repositoryId, credentialId, credential: row
    }),
    upsert: vi.fn().mockResolvedValue({ userId, repositoryId, credentialId }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 })
  };
  return {
    db: { byokCredential, repository, repositoryByokSelection } as unknown as ByokPersistence,
    byokCredential, repository, repositoryByokSelection
  };
}

describe("BYOK encrypted credential persistence", () => {
  it("encrypts per credential with GCM, never stores or responds with a plaintext key", async () => {
    const { db, byokCredential } = mockDb();
    const result = await createByokCredential({ userId, value: inputValue, db, encryptionKey: secretKey });
    const data = byokCredential.create.mock.calls[0]?.[0].data;
    expect(data?.encryptedApiKey).not.toContain(apiKey);
    expect(data?.keyIv).toEqual(expect.any(String));
    expect(data?.keyTag).toEqual(expect.any(String));
    expect(data).not.toHaveProperty("apiKey");
    expect(JSON.stringify(result)).not.toContain(apiKey);
    expect(JSON.stringify(result)).not.toContain("encryptedApiKey");
    expect(result).toMatchObject({ label: inputValue.label, hasApiKey: true });

    const decrypted = decryptByokApiKey({
      ...(data as { encryptedApiKey: string; keyIv: string; keyTag: string }),
      userId,
      credentialId: String(data?.id),
      encryptionKey: secretKey
    });
    expect(decrypted).toBe(apiKey);
  });

  it("fails closed on key save without valid encryption key", async () => {
    const { db, byokCredential } = mockDb();
    await expect(createByokCredential({ userId, value: inputValue, db, encryptionKey: "" }))
      .rejects.toMatchObject({ code: "encryption_unavailable", status: 503 });
    await expect(updateByokCredential({
      userId, credentialId, value: { label: "updated" }, db, encryptionKey: "invalid"
    })).rejects.toMatchObject({ code: "encryption_unavailable" });
    expect(byokCredential.create).not.toHaveBeenCalled();
    expect(byokCredential.updateMany).not.toHaveBeenCalled();
  });

  it("authenticates both owner and credential identity via AES-GCM AAD", () => {
    const encrypted = encryptByokApiKey({ apiKey, userId, credentialId, encryptionKey: secretKey });
    expect(() => decryptByokApiKey({
      ...encrypted, userId: otherUser, credentialId, encryptionKey: secretKey
    })).toThrow("decryption_failed");
    expect(() => decryptByokApiKey({
      ...encrypted, userId, credentialId: repositoryId, encryptionKey: secretKey
    })).toThrow("decryption_failed");
  });

  it.each([
    "http://api.openai.com/v1",
    "https://127.0.0.1/v1",
    "https://localhost/v1",
    "https://10.0.0.5/v1",
    "https://api.openai.com:8443/v1",
    "https://user:secret@api.openai.com/v1",
    "https://api.openai.com/v1?api_key=secret"
  ])("rejects unsafe OpenAI-compatible endpoint %s", async (baseUrl) => {
    const { db, byokCredential } = mockDb();
    expect(isSafeByokBaseUrl(baseUrl)).toBe(false);
    await expect(createByokCredential({
      userId, value: { ...inputValue, baseUrl }, db, encryptionKey: secretKey
    })).rejects.toMatchObject({ code: "invalid_configuration", status: 400 });
    expect(byokCredential.create).not.toHaveBeenCalled();
  });

  it("rejects unrecognized fields and malformed secret before persistence", async () => {
    const { db, byokCredential } = mockDb();
    await expect(createByokCredential({
      userId, value: { ...inputValue, extra: "forbidden" }, db, encryptionKey: secretKey
    })).rejects.toMatchObject({ code: "invalid_configuration" });
    await expect(createByokCredential({
      userId, value: { ...inputValue, apiKey: "has spaces or\nnewlines" }, db, encryptionKey: secretKey
    })).rejects.toMatchObject({ code: "invalid_configuration" });
    expect(byokCredential.create).not.toHaveBeenCalled();
  });

  it("scopes credential list/read/update/delete to authenticated user ID", async () => {
    const { db, byokCredential } = mockDb();
    expect(JSON.stringify(await listByokCredentials({ userId, db }))).not.toContain(apiKey);
    await expect(getByokCredential({ userId: otherUser, credentialId, db }))
      .rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(updateByokCredential({
      userId: otherUser, credentialId, value: { model: "gpt-6" }, db,
      encryptionKey: secretKey
    })).rejects.toMatchObject({ code: "not_found" });
    await expect(deleteByokCredential({ userId: otherUser, credentialId, db }))
      .rejects.toMatchObject({ code: "not_found" });
    expect(byokCredential.findMany).toHaveBeenCalledWith({
      where: { userId }, orderBy: { createdAt: "desc" }
    });
    expect(byokCredential.updateMany).toHaveBeenCalledWith({
      where: { id: credentialId, userId: otherUser }, data: { model: "gpt-6" }
    });
    expect(byokCredential.deleteMany).toHaveBeenCalledWith({
      where: { id: credentialId, userId: otherUser }
    });
  });

  it("requires linked installation ownership before changing repo selection", async () => {
    const { db, repositoryByokSelection } = mockDb();
    await expect(setRepositoryByokSelection({
      userId: otherUser, repositoryId, value: { credentialId }, db
    })).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(getRepositoryByokSelection({ userId: otherUser, repositoryId, db }))
      .rejects.toMatchObject({ code: "not_found" });
    expect(repositoryByokSelection.upsert).not.toHaveBeenCalled();
  });

  it("rejects selecting a credential belonging to another user", async () => {
    const { db, byokCredential, repositoryByokSelection } = mockDb();
    byokCredential.findFirst.mockResolvedValueOnce(null);
    await expect(setRepositoryByokSelection({
      userId, repositoryId, value: { credentialId: otherUser }, db
    })).rejects.toMatchObject({ code: "not_found" });
    expect(repositoryByokSelection.upsert).not.toHaveBeenCalled();
  });

  it("returns secrets only through the trusted worker resolver with matching owner", async () => {
    const { db, repository, repositoryByokSelection } = mockDb();
    await expect(resolveRepositoryByokCredential({ repositoryId, db, encryptionKey: secretKey }))
      .resolves.toEqual({
        provider: "openai_compatible", baseUrl: inputValue.baseUrl,
        model: inputValue.model, apiKey
      });
    repositoryByokSelection.findFirst.mockResolvedValueOnce({
      userId, repositoryId, credentialId, credential: credential({ userId: otherUser })
    });
    await expect(resolveRepositoryByokCredential({ repositoryId, db, encryptionKey: secretKey }))
      .resolves.toBeNull();
    repository.findFirst.mockResolvedValueOnce(null);
    await expect(resolveRepositoryByokCredential({ repositoryId, db, encryptionKey: secretKey }))
      .resolves.toBeNull();
    repository.findFirst.mockResolvedValueOnce({
      id: repositoryId, installation: { userId, accountType: "Organization" }
    });
    await expect(resolveRepositoryByokCredential({ repositoryId, db, encryptionKey: secretKey }))
      .resolves.toBeNull();
  });

  it("allows one connection check per user per minute and prevents concurrent repeat costs", async () => {
    const { db } = mockDb();
    const cooldown = new ByokTestCooldown();
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }]
    })));
    const params = {
      userId, credentialId, db, cooldown, encryptionKey: secretKey,
      providerDependencies: {
        fetchImpl: fetchImpl as typeof fetch,
        resolveHostname: async () => ["8.8.8.8"]
      }
    };
    await expect(testByokCredential(params)).resolves.toEqual({ status: "connected" });
    await expect(testByokCredential(params)).rejects.toMatchObject({
      code: "test_cooldown", status: 429, retryAfterSeconds: 60
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body));
    expect(JSON.stringify(payload)).not.toContain(apiKey);
    expect(payload.messages[1].content).toBe("Ping.");
  });

  it("blocks tests of another user's saved key without DNS resolution, decryption or fetch", async () => {
    const { db, byokCredential } = mockDb();
    const fetchImpl = vi.fn();
    const resolveHostname = vi.fn();
    const cooldown = new ByokTestCooldown();
    await expect(testByokCredential({
      userId: otherUser, credentialId, db, encryptionKey: secretKey, cooldown,
      providerDependencies: { fetchImpl: fetchImpl as typeof fetch, resolveHostname }
    })).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(byokCredential.findFirst).toHaveBeenCalledWith({ where: { id: credentialId, userId: otherUser } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolveHostname).not.toHaveBeenCalled();
  });

  it.each([
    [401, "provider_auth_failed", 422],
    [403, "provider_auth_failed", 422],
    [404, "provider_endpoint_not_found", 422],
    [429, "provider_rate_limited", 429],
    [400, "provider_rejected_request", 422],
    [500, "provider_unavailable", 502]
  ] as const)("classifies provider HTTP %i without exposing its body", async (status, code, httpStatus) => {
    const { db } = mockDb();
    const fetchImpl = vi.fn().mockResolvedValue(new Response(`server-${apiKey}`, { status }));
    const error = await testByokCredential({
      userId, credentialId, db, encryptionKey: secretKey, cooldown: new ByokTestCooldown(),
      providerDependencies: { fetchImpl: fetchImpl as typeof fetch, resolveHostname: async () => ["8.8.8.8"] }
    }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code, status: httpStatus });
    expect(String(error)).not.toContain(apiKey);
  });

  it("tracks distinct authenticated users independently with an exact 60-second window", () => {
    const cooldown = new ByokTestCooldown();
    cooldown.consume(userId, 100_000);
    cooldown.consume(otherUser, 100_000);
    expect(() => cooldown.consume(userId, 159_000)).toThrowError("test_cooldown");
    cooldown.consume(userId, 160_000);
    expect(() => cooldown.consume(otherUser, 159_000)).toThrowError("test_cooldown");
  });
});
