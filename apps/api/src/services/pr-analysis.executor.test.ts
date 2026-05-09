import { describe, expect, it } from "vitest";

import type { ParsedFileChange } from "../diff/diff-parser.js";
import { suggestTestsFromChangedFiles } from "./pr-analysis.executor.js";

function change(overrides: Partial<ParsedFileChange>): ParsedFileChange {
  return {
    path: "src/components/button.tsx",
    status: "modified",
    additions: 4,
    deletions: 2,
    totalChanges: 6,
    isTestFile: false,
    isConfigFile: false,
    isMigrationFile: false,
    isDependencyFile: false,
    riskTags: [],
    ...overrides
  };
}

describe("PR analysis executor", () => {
  it("suggests targeted tests only for behavior-sensitive source changes", () => {
    expect(
      suggestTestsFromChangedFiles([
        change({
          path: "client/src/pages/Chat.tsx",
          totalChanges: 18
        }),
        change({
          path: "server/routes.ts",
          totalChanges: 8,
          riskTags: ["api-route"]
        }),
        change({
          path: "package-lock.json",
          isDependencyFile: true,
          riskTags: ["dependency"]
        }),
        change({
          path: ".github/workflows/ci.yml",
          isConfigFile: true,
          riskTags: ["config"]
        }),
        change({
          path: "src/components/button.test.tsx",
          isTestFile: true
        })
      ])
    ).toEqual([
      "client/src/pages/Chat.test.tsx",
      "server/routes.test.ts"
    ]);
  });
});
