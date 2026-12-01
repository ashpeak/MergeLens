import { isIP, createConnection } from "node:net";
import { connect as tlsConnect } from "node:tls";

import { Client } from "pg";

import { env } from "../config/env.js";
import { createRedisConnectionOptions } from "../queues/analysis.queue.js";

const probeTimeoutMs = 3_000;
const redisReplyLimit = 4096;

export type DependencyReadiness = {
  status: "ready" | "unavailable";
  dependencies: {
    postgresql: "ok" | "unavailable";
    redis: "ok" | "unavailable";
  };
};

/** Fresh bounded connection and read-only query; no jobs or schema writes. */
export async function checkPostgresReadiness() {
  const client = new Client({
    connectionString: env.DATABASE_URL,
    connectionTimeoutMillis: probeTimeoutMs,
    query_timeout: probeTimeoutMs,
    application_name: "mergelens_readiness"
  });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } finally {
    await client.end().catch(() => undefined);
  }
}

function encodeRedisCommand(...parts: string[]) {
  return "*" + parts.length + "\r\n" + parts.map((part) =>
    "$" + Buffer.byteLength(part, "utf8") + "\r\n" + part + "\r\n"
  ).join("");
}

/**
 * Bounded Redis AUTH/PING only. No BullMQ jobs, retry loops, source code or
 * credentials are emitted in status messages.
 */
export async function checkRedisReadiness(redisUrl = env.REDIS_URL) {
  const connection = createRedisConnectionOptions(redisUrl);
  const useTls = Boolean(connection.tls);
  const host = connection.host!;
  const port = connection.port!;
  const password = connection.password;
  const username = connection.username;
  if (username && !password) throw new Error("redis_unavailable");

  await new Promise<void>((resolve, reject) => {
    let done = false;
    let stage: "auth" | "ping" = password ? "auth" : "ping";
    let buffered = "";
    const socket = useTls
      ? tlsConnect({
          host,
          port,
          rejectUnauthorized: true,
          ...(isIP(host) ? {} : { servername: host })
        })
      : createConnection({ host, port });
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (ok) resolve();
      else reject(new Error("redis_unavailable"));
    };
    const timer = setTimeout(() => finish(false), probeTimeoutMs);
    const begin = () => {
      if (password) {
        socket.write(username
          ? encodeRedisCommand("AUTH", username, password)
          : encodeRedisCommand("AUTH", password));
      } else {
        socket.write(encodeRedisCommand("PING"));
      }
    };
    socket.once(useTls ? "secureConnect" : "connect", begin);
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
    socket.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      if (buffered.length > redisReplyLimit) {
        finish(false);
        return;
      }
      let terminator = buffered.indexOf("\r\n");
      while (!done && terminator >= 0) {
        const reply = buffered.slice(0, terminator);
        buffered = buffered.slice(terminator + 2);
        if (stage === "auth" && reply === "+OK") {
          stage = "ping";
          socket.write(encodeRedisCommand("PING"));
        } else if (stage === "ping" && reply === "+PONG") {
          finish(true);
        } else {
          finish(false);
        }
        terminator = buffered.indexOf("\r\n");
      }
    });
  });
}

/** Coalesce/cache anonymous readiness polls; never disclose upstream errors. */
export function createDependencyReadinessChecker(input: {
  checkPostgresql?: () => Promise<void>;
  checkRedis?: () => Promise<void>;
  now?: () => number;
  cacheMs?: number;
} = {}) {
  const checkPostgresql = input.checkPostgresql ?? checkPostgresReadiness;
  const checkRedis = input.checkRedis ?? (() => checkRedisReadiness());
  const now = input.now ?? Date.now;
  const cacheMs = Math.max(1000, input.cacheMs ?? 5000);
  let cached: DependencyReadiness | undefined;
  let expiresAt = 0;
  let running: Promise<DependencyReadiness> | undefined;

  return async (): Promise<DependencyReadiness> => {
    if (cached && now() < expiresAt) return cached;
    if (running) return running;
    running = (async () => {
      // A malformed URL/probe can throw synchronously. Treat that exactly
      // like a rejected probe; never turn a readiness query into HTTP 500.
      const results = await Promise.allSettled([
        Promise.resolve().then(checkPostgresql),
        Promise.resolve().then(checkRedis)
      ]);
      const postgresql = results[0]?.status === "fulfilled" ? "ok" : "unavailable";
      const redis = results[1]?.status === "fulfilled" ? "ok" : "unavailable";
      cached = {
        status: postgresql === "ok" && redis === "ok" ? "ready" : "unavailable",
        dependencies: { postgresql, redis }
      };
      expiresAt = now() + cacheMs;
      return cached;
    })().finally(() => {
      running = undefined;
    });
    return running;
  };
}
