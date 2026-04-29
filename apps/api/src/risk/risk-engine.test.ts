import { describe, expect, it } from "vitest";

import { RiskFindingSeverity, RiskLevel } from "../generated/prisma/enums.js";
import type { ParsedFileChange, RiskTag } from "../diff/diff-parser.js";
import { scoreRisk } from "./risk-engine.js";

function change(overrides: Partial<ParsedFileChange>): ParsedFileChange {
  return {
    path: "src/components/button.ts",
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

function taggedChange(path: string, riskTags: RiskTag[], totalChanges = 10) {
  return change({
    path,
    riskTags,
    totalChanges,
    additions: totalChanges,
    deletions: 0
  });
}

describe("risk engine", () => {
  it("scores a small PR with tests as low risk", () => {
    const result = scoreRisk([
      change({
        path: "src/components/button.ts",
        totalChanges: 12
      }),
      change({
        path: "src/components/button.test.ts",
        totalChanges: 8,
        isTestFile: true
      })
    ]);

    expect(result).toEqual({
      score: 0,
      rawScore: 0,
      level: RiskLevel.LOW,
      findings: [],
      reasons: [],
      metrics: {
        changedFileCount: 2,
        productionFileCount: 1,
        testFileCount: 1,
        totalLineChanges: 20
      }
    });
  });

  it("scores security-sensitive payment API changes without tests as critical risk", () => {
    const result = scoreRisk([
      taggedChange(
        "apps/api/src/routes/payment.routes.ts",
        ["api-route", "payment", "security"],
        550
      )
    ]);

    expect(result.score).toBe(100);
    expect(result.rawScore).toBe(105);
    expect(result.level).toBe(RiskLevel.CRITICAL);
    expect(result.findings.map((finding) => finding.code)).toEqual([
      "LINE_CHANGES_OVER_500",
      "PAYMENT_CHANGED",
      "API_ROUTE_CHANGED",
      "SECURITY_CHANGED",
      "NO_TESTS_CHANGED"
    ]);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: "SECURITY_CHANGED",
        severity: RiskFindingSeverity.CRITICAL,
        points: 25
      })
    );
  });

  it("uses the highest line-change threshold instead of stacking both thresholds", () => {
    const result = scoreRisk([
      change({
        path: "src/large-module.ts",
        totalChanges: 1001
      }),
      change({
        path: "src/large-module.test.ts",
        totalChanges: 2,
        isTestFile: true
      })
    ]);

    expect(result.findings.map((finding) => finding.code)).toEqual([
      "LINE_CHANGES_OVER_1000"
    ]);
    expect(result.score).toBe(25);
    expect(result.level).toBe(RiskLevel.MEDIUM);
  });

  it("adds one finding per risk signal and includes affected paths", () => {
    const result = scoreRisk([
      taggedChange("src/auth/session.ts", ["auth"]),
      taggedChange("prisma/migrations/20260710120000_add_user.sql", [
        "database",
        "migration"
      ]),
      taggedChange("package-lock.json", ["dependency"]),
      taggedChange("src/services/user.service.ts", ["core-service"]),
      change({
        path: ".github/workflows/ci.yml",
        isConfigFile: true,
        riskTags: ["config"]
      }),
      change({
        path: "src/auth/session.test.ts",
        isTestFile: true,
        riskTags: []
      })
    ]);

    expect(result.findings.map((finding) => finding.code)).toEqual([
      "AUTH_CHANGED",
      "MIGRATION_CHANGED",
      "CONFIG_CHANGED",
      "DEPENDENCY_CHANGED",
      "CORE_SERVICE_CHANGED"
    ]);
    expect(
      result.findings.find((finding) => finding.code === "AUTH_CHANGED")
        ?.metadata
    ).toEqual({
      fileCount: 1,
      paths: ["src/auth/session.ts"]
    });
    expect(result.score).toBe(85);
    expect(result.level).toBe(RiskLevel.CRITICAL);
  });

  it("does not add a missing-tests finding for test-only changes", () => {
    const result = scoreRisk([
      change({
        path: "src/services/user.service.test.ts",
        isTestFile: true,
        totalChanges: 25
      })
    ]);

    expect(result.findings).toEqual([]);
    expect(result.score).toBe(0);
  });

  it("adds changed-file-count risk when a PR touches more than 20 files", () => {
    const changes = Array.from({ length: 21 }, (_, index) =>
      change({
        path: `src/module-${index}.ts`,
        totalChanges: 1
      })
    );

    const result = scoreRisk(changes);

    expect(result.findings.map((finding) => finding.code)).toEqual([
      "CHANGED_FILES_OVER_20",
      "NO_TESTS_CHANGED"
    ]);
    expect(result.score).toBe(35);
    expect(result.level).toBe(RiskLevel.MEDIUM);
  });
});
