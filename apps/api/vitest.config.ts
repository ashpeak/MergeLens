import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Fastify route tests share substantial startup/transformation cost. Limit
    // worker contention so a busy developer machine does not cause false
    // 5-second timeouts during a whole-monorepo test run.
    maxWorkers: 2,
    testTimeout: 15_000,
    exclude: ["dist/**", "node_modules/**"],
    include: ["src/**/*.test.ts", "src/**/*.spec.ts"]
  }
});
