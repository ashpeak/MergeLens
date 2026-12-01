import { createServer, type Server } from "node:net";
import { type AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  checkRedisReadiness,
  createDependencyReadinessChecker
} from "./dependency-readiness.service.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) =>
    new Promise<void>((resolve) => server.close(() => resolve()))
  ));
});

async function startFakeRedis(requireAuth = false) {
  const received: string[] = [];
  const server = createServer((socket) => {
    socket.on("data", (data) => {
      const command = data.toString("utf8");
      received.push(command);
      if (command.includes("AUTH")) {
        socket.write("+OK\r\n");
      }
      if (command.includes("PING")) {
        socket.write(requireAuth && !received.some((text) => text.includes("AUTH"))
          ? "-NOAUTH Authentication required\r\n"
          : "+PONG\r\n");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { port, received };
}

describe("dependency readiness", () => {
  it("pings a local Redis-compatible endpoint without modifying its keyspace", async () => {
    const fakeRedis = await startFakeRedis();
    await expect(checkRedisReadiness(
      "redis://127.0.0.1:" + fakeRedis.port + "/0"
    )).resolves.toBeUndefined();
    expect(fakeRedis.received.join("")).toBe("*1\r\n$4\r\nPING\r\n");
  });

  it("authenticates with Redis ACL credentials before pinging", async () => {
    const fakeRedis = await startFakeRedis(true);
    await expect(checkRedisReadiness(
      "redis://reader:synthetic-secret@127.0.0.1:" + fakeRedis.port + "/0"
    )).resolves.toBeUndefined();
    expect(fakeRedis.received).toHaveLength(2);
    expect(fakeRedis.received[0]).toContain("AUTH");
    expect(fakeRedis.received[1]).toContain("PING");
  });

  it("fails promptly and generically without an available Redis service", async () => {
    await expect(checkRedisReadiness("redis://127.0.0.1:1/0"))
      .rejects.toThrow("redis_unavailable");
  });

  it("requires credentials when Redis ACL username was supplied", async () => {
    await expect(checkRedisReadiness("redis://readonly@127.0.0.1:6379"))
      .rejects.toThrow("REDIS_URL ACL username requires a password");
  });

  it("signals ready only when both checks succeed", async () => {
    const ready = createDependencyReadinessChecker({
      checkPostgresql: vi.fn().mockResolvedValue(undefined),
      checkRedis: vi.fn().mockResolvedValue(undefined)
    });
    await expect(ready()).resolves.toEqual({
      status: "ready",
      dependencies: { postgresql: "ok", redis: "ok" }
    });
  });

  it("redacts failures and coalesces concurrent checks until cache expiry", async () => {
    let currentTime = 1000;
    const checkPostgresql = vi.fn().mockResolvedValue(undefined);
    const checkRedis = vi.fn().mockRejectedValue(
      new Error("Redis failed: credentials=synthetic-secret")
    );
    const readiness = createDependencyReadinessChecker({
      checkPostgresql, checkRedis, now: () => currentTime, cacheMs: 2000
    });
    const [first, second] = await Promise.all([readiness(), readiness()]);
    expect(first).toEqual({
      status: "unavailable",
      dependencies: { postgresql: "ok", redis: "unavailable" }
    });
    expect(second).toEqual(first);
    expect(JSON.stringify(first)).not.toContain("synthetic-secret");
    await readiness();
    expect(checkRedis).toHaveBeenCalledOnce();
    currentTime = 4001;
    await readiness();
    expect(checkRedis).toHaveBeenCalledTimes(2);
  });

  it("reports unavailable rather than throwing if a probe fails synchronously", async () => {
    const readiness = createDependencyReadinessChecker({
      checkPostgresql: async () => undefined,
      checkRedis: () => { throw new Error("REDIS_URL credentials contained secret-data"); }
    });
    const result = await readiness();
    expect(result.status).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("secret-data");
  });
});
