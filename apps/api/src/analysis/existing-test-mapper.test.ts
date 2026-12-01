import { describe, expect, it, vi } from "vitest";

import type { ParsedFileChange } from "../diff/diff-parser.js";
import { recommendExistingTests } from "./existing-test-mapper.js";

function change(path: string): ParsedFileChange {
  return {
    path, status: "modified", additions: 2, deletions: 1, totalChanges: 3,
    isTestFile: false, isConfigFile: false, isMigrationFile: false,
    isDependencyFile: false, riskTags: []
  };
}

describe("existing test mapper", () => {
  it("returns only actually discovered test files, with direct companions first", async () => {
    const listFiles = vi.fn().mockResolvedValue([
      "src/account.test.ts",
      "tests/account.spec.ts",
      "src/payment.test.ts",
      "src/unrelated.test.ts",
      "node_modules/pkg/index.test.ts"
    ]);
    const suggested = await recommendExistingTests({
      checkoutPath: "unused",
      fileChanges: [change("src/account.ts")],
      listFiles
    });
    expect(suggested).toEqual(["src/account.test.ts", "tests/account.spec.ts"]);
    expect(listFiles).toHaveBeenCalledOnce();
  });

  it("never fabricates a test file when none were discovered", async () => {
    await expect(recommendExistingTests({
      checkoutPath: "unused",
      fileChanges: [change("src/checkout.ts")],
      listFiles: async () => ["src/other.test.ts"]
    })).resolves.toEqual([]);
  });

  it("deduplicates and limits actual recommended files", async () => {
    await expect(recommendExistingTests({
      checkoutPath: "unused",
      fileChanges: [change("src/api.ts"), change("src/api.ts")],
      listFiles: async () => ["src/api.test.ts", "src/api.test.ts", "tests/api.spec.ts"],
      maxSuggestions: 1
    })).resolves.toEqual(["src/api.test.ts"]);
  });
});
