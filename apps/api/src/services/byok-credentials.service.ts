import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";

import { z } from "zod";

import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import {
  OpenAiCompatibleLlmProvider,
  OpenAiCompatibleProviderError,
  type OpenAiCompatibleDependencies
} from "../ai/openai-compatible.provider.js";

export type ByokSettingsErrorCode =
  | "invalid_configuration" | "encryption_unavailable" | "not_found" | "decryption_failed"
  | "test_cooldown" | "provider_auth_failed" | "provider_rate_limited"
  | "provider_endpoint_not_found" | "provider_rejected_request"
  | "provider_unavailable" | "provider_timeout" | "provider_invalid_response"
  | "provider_unreachable" | "unsafe_endpoint";

export class ByokSettingsError extends Error {
  constructor(
    readonly code: ByokSettingsErrorCode,
    readonly status: number,
    readonly retryAfterSeconds?: number
  ) {
    super(code);
    this.name = "ByokSettingsError";
  }
}

/** Single-process safety throttle. Multiple API replicas require shared limiting. */
export class ByokTestCooldown {
  private readonly nextAllowed = new Map<string, number>();
  readonly seconds = 60;

  consume(userId: string, nowMs = Date.now()) {
    const next = this.nextAllowed.get(userId) ?? 0;
    if (nowMs < next) {
      throw new ByokSettingsError("test_cooldown", 429, Math.max(1, Math.ceil((next - nowMs) / 1000)));
    }
    // Bound memory even under many distinct authenticated users. Fail closed if full.
    if (this.nextAllowed.size >= 10_000) {
      for (const [id, nextAttempt] of this.nextAllowed) {
        if (nextAttempt <= nowMs) this.nextAllowed.delete(id);
      }
      if (this.nextAllowed.size >= 10_000) throw new ByokSettingsError("test_cooldown", 429, this.seconds);
    }
    // Consume before decryption/provider await, preventing concurrent bursts.
    this.nextAllowed.set(userId, nowMs + this.seconds * 1000);
  }
}

const defaultTestCooldown = new ByokTestCooldown();

function connectionTestError(error: unknown): ByokSettingsError {
  if (error instanceof ByokSettingsError) return error;
  if (error instanceof OpenAiCompatibleProviderError) {
    if (error.code === "HTTP_ERROR") {
      switch (error.httpStatus) {
        case 401:
        case 403: return new ByokSettingsError("provider_auth_failed", 422);
        case 429: return new ByokSettingsError("provider_rate_limited", 429);
        case 404: return new ByokSettingsError("provider_endpoint_not_found", 422);
        case 400:
        case 422: return new ByokSettingsError("provider_rejected_request", 422);
        default: return new ByokSettingsError("provider_unavailable", 502);
      }
    }
    switch (error.code) {
      case "REQUEST_TIMEOUT": return new ByokSettingsError("provider_timeout", 504);
      case "UNSAFE_ENDPOINT": return new ByokSettingsError("unsafe_endpoint", 400);
      case "INVALID_CONFIGURATION": return new ByokSettingsError("invalid_configuration", 400);
      case "INVALID_RESPONSE": return new ByokSettingsError("provider_invalid_response", 502);
      default: return new ByokSettingsError("provider_unreachable", 502);
    }
  }
  // No upstream error message, model output or token may leave this boundary.
  return new ByokSettingsError("provider_unavailable", 502);
}

const modelSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:\-]{0,199}$/);
const apiKeySchema = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
const labelSchema = z.string().trim().min(1).max(100);
const baseUrlSchema = z.string().min(1).max(2048).refine(isSafeByokBaseUrl);

export const createByokCredentialSchema = z.object({
  label: labelSchema,
  provider: z.literal("openai_compatible").optional().default("openai_compatible"),
  baseUrl: baseUrlSchema,
  model: modelSchema,
  apiKey: apiKeySchema
}).strict();

export const updateByokCredentialSchema = z.object({
  label: labelSchema.optional(),
  baseUrl: baseUrlSchema.optional(),
  model: modelSchema.optional(),
  apiKey: apiKeySchema.optional()
}).strict().refine((value) => Object.keys(value).length > 0);

export const byokRepositorySelectionSchema = z.object({
  credentialId: z.string().uuid()
}).strict();

const deniedHostnameSuffixes = [
  "localhost", ".localhost", ".local", ".internal", ".lan", ".home",
  ".home.arpa", ".test", ".invalid", ".example", ".onion"
];

/** Syntax gate; the provider must independently validate DNS and block unsafe destinations. */
export function isSafeByokBaseUrl(value: string): boolean {
  if (/[\u0000-\u0020\u007f]/.test(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.port && !url.search && !url.hash && !host.endsWith(".") &&
      isIP(host.replace(/^\[|\]$/g, "")) === 0 &&
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) &&
      !deniedHostnameSuffixes.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

/** A single 32-byte key encoded as 64 hex characters or canonical base64. */
function requireEncryptionKey(input?: string): Buffer {
  const secret = input ?? env.BYOK_ENCRYPTION_KEY;
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(secret)) {
    key = Buffer.from(secret, "hex");
  } else if (/^[A-Za-z0-9+/]{43}=$/.test(secret)) {
    key = Buffer.from(secret, "base64");
    if (key.toString("base64") !== secret) {
      throw new ByokSettingsError("encryption_unavailable", 503);
    }
  } else {
    throw new ByokSettingsError("encryption_unavailable", 503);
  }
  if (key.length !== 32) throw new ByokSettingsError("encryption_unavailable", 503);
  return key;
}

function associatedData(userId: string, credentialId: string) {
  return Buffer.from(`mergelens:byok:v1:${userId}:${credentialId}`);
}

export function encryptByokApiKey(input: {
  apiKey: string;
  userId: string;
  credentialId: string;
  encryptionKey?: string;
}) {
  const key = requireEncryptionKey(input.encryptionKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(associatedData(input.userId, input.credentialId));
  const encrypted = Buffer.concat([cipher.update(input.apiKey, "utf8"), cipher.final()]);
  return {
    encryptedApiKey: encrypted.toString("base64"),
    keyIv: iv.toString("base64"),
    keyTag: cipher.getAuthTag().toString("base64")
  };
}

export function decryptByokApiKey(input: {
  encryptedApiKey: string;
  keyIv: string;
  keyTag: string;
  userId: string;
  credentialId: string;
  encryptionKey?: string;
}) {
  const key = requireEncryptionKey(input.encryptionKey);
  try {
    const iv = Buffer.from(input.keyIv, "base64");
    const authTag = Buffer.from(input.keyTag, "base64");
    if (iv.length !== 12 || authTag.length !== 16) throw new Error("invalid ciphertext");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(associatedData(input.userId, input.credentialId));
    decipher.setAuthTag(authTag);
    return Buffer.concat([
      decipher.update(Buffer.from(input.encryptedApiKey, "base64")),
      decipher.final()
    ]).toString("utf8");
  } catch {
    throw new ByokSettingsError("decryption_failed", 503);
  }
}

export type ByokCredentialRecord = {
  id: string;
  userId: string;
  label: string;
  provider: string;
  baseUrl: string;
  model: string;
  encryptedApiKey: string;
  keyIv: string;
  keyTag: string;
  createdAt: Date;
  updatedAt: Date;
};

export type ByokSelectionRecord = {
  userId: string;
  repositoryId: string;
  credentialId: string;
  credential?: ByokCredentialRecord;
};

export type ByokPersistence = {
  byokCredential: {
    create(args: { data: Record<string, unknown> }): Promise<ByokCredentialRecord>;
    findMany(args: { where: { userId: string }; orderBy: { createdAt: "desc" } }): Promise<ByokCredentialRecord[]>;
    findFirst(args: { where: { id: string; userId: string } }): Promise<ByokCredentialRecord | null>;
    updateMany(args: { where: { id: string; userId: string }; data: Record<string, unknown> }): Promise<{ count: number }>;
    deleteMany(args: { where: { id: string; userId: string } }): Promise<{ count: number }>;
  };
  repository: {
    findFirst(args: { where: Record<string, unknown>; include?: { installation: true } }): Promise<{
      id: string;
      installation: { userId: string | null; accountType: string | null };
    } | null>;
  };
  repositoryByokSelection: {
    findFirst(args: {
      where: { userId: string; repositoryId: string };
      include?: { credential: true };
    }): Promise<ByokSelectionRecord | null>;
    upsert(args: {
      where: { userId_repositoryId: { userId: string; repositoryId: string } };
      update: { credentialId: string };
      create: { userId: string; repositoryId: string; credentialId: string };
    }): Promise<ByokSelectionRecord>;
    deleteMany(args: { where: { userId: string; repositoryId: string } }): Promise<{ count: number }>;
  };
};

const defaultDb = prisma as unknown as ByokPersistence;

function publicCredential(record: ByokCredentialRecord) {
  return {
    id: record.id,
    label: record.label,
    provider: record.provider,
    baseUrl: record.baseUrl,
    model: record.model,
    hasApiKey: true,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString()
  };
}

function invalidConfiguration(): never {
  throw new ByokSettingsError("invalid_configuration", 400);
}

function scopedCredentialId(id: string): string {
  if (!z.string().uuid().safeParse(id).success) invalidConfiguration();
  return id;
}

export async function listByokCredentials(input: { userId: string; db?: ByokPersistence }) {
  const records = await (input.db ?? defaultDb).byokCredential.findMany({
    where: { userId: input.userId },
    orderBy: { createdAt: "desc" }
  });
  return records.map(publicCredential);
}

export async function getByokCredential(input: { userId: string; credentialId: string; db?: ByokPersistence }) {
  const record = await (input.db ?? defaultDb).byokCredential.findFirst({
    where: { id: scopedCredentialId(input.credentialId), userId: input.userId }
  });
  if (!record) throw new ByokSettingsError("not_found", 404);
  return publicCredential(record);
}

/** A user-requested synthetic probe of one saved credential; no PR content is sent. */
export async function testByokCredential(input: {
  userId: string;
  credentialId: string;
  db?: ByokPersistence;
  encryptionKey?: string;
  cooldown?: ByokTestCooldown;
  providerDependencies?: OpenAiCompatibleDependencies;
}): Promise<{ status: "connected" }> {
  // Ownership is checked before decryption, rate-limit consumption or network I/O.
  const record = await (input.db ?? defaultDb).byokCredential.findFirst({
    where: { id: scopedCredentialId(input.credentialId), userId: input.userId }
  });
  if (!record) throw new ByokSettingsError("not_found", 404);
  if (record.provider !== "openai_compatible") invalidConfiguration();

  (input.cooldown ?? defaultTestCooldown).consume(input.userId);

  try {
    const apiKey = decryptByokApiKey({
      encryptedApiKey: record.encryptedApiKey,
      keyIv: record.keyIv,
      keyTag: record.keyTag,
      credentialId: record.id,
      userId: input.userId,
      encryptionKey: input.encryptionKey
    });

    const provider = new OpenAiCompatibleLlmProvider({
      baseUrl: record.baseUrl,
      model: record.model,
      apiKey,
      timeoutMs: 12_000
    }, input.providerDependencies);
    return await provider.testConnection();
  } catch (error) {
    throw connectionTestError(error);
  }
}

export async function createByokCredential(input: {
  userId: string;
  value: unknown;
  db?: ByokPersistence;
  encryptionKey?: string;
}) {
  const parsed = createByokCredentialSchema.safeParse(input.value);
  if (!parsed.success) invalidConfiguration();
  const credentialId = randomUUID();
  const encrypted = encryptByokApiKey({
    apiKey: parsed.data.apiKey,
    credentialId,
    userId: input.userId,
    encryptionKey: input.encryptionKey
  });
  const record = await (input.db ?? defaultDb).byokCredential.create({
    data: {
      id: credentialId,
      userId: input.userId,
      label: parsed.data.label,
      provider: parsed.data.provider,
      baseUrl: parsed.data.baseUrl,
      model: parsed.data.model,
      ...encrypted
    }
  });
  return publicCredential(record);
}

export async function updateByokCredential(input: {
  userId: string;
  credentialId: string;
  value: unknown;
  db?: ByokPersistence;
  encryptionKey?: string;
}) {
  const parsed = updateByokCredentialSchema.safeParse(input.value);
  if (!parsed.success) invalidConfiguration();
  requireEncryptionKey(input.encryptionKey);
  const id = scopedCredentialId(input.credentialId);
  const data: Record<string, unknown> = { ...parsed.data };
  if (parsed.data.apiKey !== undefined) {
    delete data.apiKey;
    Object.assign(data, encryptByokApiKey({
      apiKey: parsed.data.apiKey,
      credentialId: id,
      userId: input.userId,
      encryptionKey: input.encryptionKey
    }));
  }
  const db = input.db ?? defaultDb;
  const result = await db.byokCredential.updateMany({ where: { id, userId: input.userId }, data });
  if (!result.count) throw new ByokSettingsError("not_found", 404);
  return getByokCredential({ userId: input.userId, credentialId: id, db });
}

export async function deleteByokCredential(input: {
  userId: string;
  credentialId: string;
  db?: ByokPersistence;
}) {
  const result = await (input.db ?? defaultDb).byokCredential.deleteMany({
    where: { id: scopedCredentialId(input.credentialId), userId: input.userId }
  });
  if (!result.count) throw new ByokSettingsError("not_found", 404);
  return { deleted: true };
}

async function requireOwnedRepository(db: ByokPersistence, userId: string, repositoryId: string) {
  if (!z.string().uuid().safeParse(repositoryId).success) invalidConfiguration();
  const repo = await db.repository.findFirst({
    // Current OAuth installation linking does not verify organization ownership.
    // Restrict BYOK selection to verified personal installation account types.
    where: { id: repositoryId, isActive: true, installation: { userId, accountType: "User" } }
  });
  if (!repo) throw new ByokSettingsError("not_found", 404);
  return repo;
}

export async function getRepositoryByokSelection(input: {
  userId: string;
  repositoryId: string;
  db?: ByokPersistence;
}) {
  const db = input.db ?? defaultDb;
  await requireOwnedRepository(db, input.userId, input.repositoryId);
  const selection = await db.repositoryByokSelection.findFirst({
    where: { userId: input.userId, repositoryId: input.repositoryId }
  });
  return { repositoryId: input.repositoryId, credentialId: selection?.credentialId ?? null };
}

export async function setRepositoryByokSelection(input: {
  userId: string;
  repositoryId: string;
  value: unknown;
  db?: ByokPersistence;
}) {
  const parsed = byokRepositorySelectionSchema.safeParse(input.value);
  if (!parsed.success) invalidConfiguration();
  const db = input.db ?? defaultDb;
  await requireOwnedRepository(db, input.userId, input.repositoryId);
  const credential = await db.byokCredential.findFirst({
    where: { id: parsed.data.credentialId, userId: input.userId }
  });
  if (!credential) throw new ByokSettingsError("not_found", 404);
  const selection = await db.repositoryByokSelection.upsert({
    where: { userId_repositoryId: { userId: input.userId, repositoryId: input.repositoryId } },
    update: { credentialId: credential.id },
    create: { userId: input.userId, repositoryId: input.repositoryId, credentialId: credential.id }
  });
  return { repositoryId: selection.repositoryId, credentialId: selection.credentialId };
}

export async function clearRepositoryByokSelection(input: {
  userId: string;
  repositoryId: string;
  db?: ByokPersistence;
}) {
  const db = input.db ?? defaultDb;
  await requireOwnedRepository(db, input.userId, input.repositoryId);
  await db.repositoryByokSelection.deleteMany({
    where: { userId: input.userId, repositoryId: input.repositoryId }
  });
  return { repositoryId: input.repositoryId, credentialId: null };
}

/** Trusted worker-only resolver. Never call from public HTTP handlers or log its result. */
export async function resolveRepositoryByokCredential(input: {
  repositoryId: string;
  db?: ByokPersistence;
  encryptionKey?: string;
}): Promise<{ provider: "openai_compatible"; baseUrl: string; model: string; apiKey: string } | null> {
  const db = input.db ?? defaultDb;
  const repo = await db.repository.findFirst({
    where: { id: input.repositoryId, isActive: true },
    include: { installation: true }
  });
  const userId = repo?.installation?.userId;
  if (!userId || repo?.installation.accountType !== "User") return null;
  const selection = await db.repositoryByokSelection.findFirst({
    where: { userId, repositoryId: input.repositoryId },
    include: { credential: true }
  });
  const credential = selection?.credential;
  if (!credential || credential.userId !== userId || credential.provider !== "openai_compatible") return null;
  return {
    provider: "openai_compatible",
    baseUrl: credential.baseUrl,
    model: credential.model,
    apiKey: decryptByokApiKey({
      encryptedApiKey: credential.encryptedApiKey,
      keyIv: credential.keyIv,
      keyTag: credential.keyTag,
      userId,
      credentialId: credential.id,
      encryptionKey: input.encryptionKey
    })
  };
}
