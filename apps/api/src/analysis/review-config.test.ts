import { describe, expect, it } from "vitest";

import type { ParsedFileChange } from "../diff/diff-parser.js";
import {
  applyReviewInstructionsToFindings,
  applyReviewPathFilters,
  matchesReviewPathPattern
} from "./review-config.js";

function change(path: string): ParsedFileChange {
  return {
    path,
    status: "modified",
    additions: 1,
    deletions: 0,
    totalChanges: 1,
    isTestFile: false,
    isConfigFile: false,
    isMigrationFile: false,
    isDependencyFile: false,
    riskTags: []
  };
}

describe("review config", () => {
  it("matches simple glob patterns against normalized paths", () => {
    expect(matchesReviewPathPattern("src/routes/user.ts", "src/**/*.ts")).toBe(
      true
    );
    expect(matchesReviewPathPattern("src/user.ts", "src/**/*.ts")).toBe(true);
    expect(matchesReviewPathPattern("src\\user.ts", "src/**/*.ts")).toBe(true);
    expect(matchesReviewPathPattern("src/deep/nested/user.ts", "src/**/*.ts")).toBe(
      true
    );
    expect(matchesReviewPathPattern("src/deep/nested/user.js", "src/**/*.ts")).toBe(
      false
    );
    expect(matchesReviewPathPattern("src/deep/user.ts", "src/*.ts")).toBe(false);
    expect(matchesReviewPathPattern("src/user.ts", "src/*.ts")).toBe(true);
    expect(matchesReviewPathPattern("dist/routes/user.js", "src/**/*.ts")).toBe(
      false
    );
  });

  it("applies include and exclude path filters", () => {
    expect(
      applyReviewPathFilters(
        [
          change("src/routes/user.ts"),
          change("src/user.ts"),
          change("src/generated/client.ts"),
          change("README.md")
        ],
        {
          pathFilters: ["src/**/*.ts", "!src/generated/**"],
          pathInstructions: []
        }
      ).map((fileChange) => fileChange.path)
    ).toEqual(["src/routes/user.ts", "src/user.ts"]);
  });

  it("adds path-specific instructions to finding prompts", () => {
    const [finding] = applyReviewInstructionsToFindings(
      [
        {
          code: "SQL_INJECTION",
          severity: "critical",
          category: "security",
          title: "SQL query is built from interpolated input",
          description: "Interpolated SQL.",
          impact: "Request-controlled SQL can expose data.",
          path: "src/routes/user.ts",
          line: 18,
          evidence: "SELECT * FROM users",
          recommendation: "Use parameterized queries.",
          agentPrompt: "Fix this finding.",
          fingerprint: "fingerprint",
          confidence: 0.92
        }
      ],
      {
        pathFilters: [],
        pathInstructions: [
          {
            path: "src/routes/**",
            instructions: "Preserve public API compatibility."
          }
        ]
      }
    );

    expect(finding?.reviewInstructions).toEqual([
      "Preserve public API compatibility."
    ]);
    expect(finding?.agentPrompt).toContain("Preserve public API compatibility.");
  });
});
