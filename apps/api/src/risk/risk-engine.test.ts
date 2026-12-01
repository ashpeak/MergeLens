import { describe, expect, it } from "vitest";

import { RiskFindingSeverity, RiskLevel } from "../generated/prisma/enums.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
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

function evidenceFinding(
  overrides: Partial<EvidenceFinding> = {}
): EvidenceFinding {
  return {
    code: "NULL_STATE_ASSIGNMENT",
    severity: "high",
    category: "correctness",
    title: "State setter assigns null through an any cast",
    description: "Changed code assigns null through an any cast.",
    impact: "Render paths can crash when they receive null state.",
    path: "client/src/pages/Chat.tsx",
    line: 72,
    evidence: "setMessages(null as any);",
    recommendation: "Reset state to a valid value instead of null.",
    agentPrompt: "Fix the null state assignment.",
    fingerprint: "null-state-assignment:client/src/pages/chat.tsx:72",
    confidence: 0.9,
    ...overrides
  };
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

    expect(result.score).toBe(80);
    expect(result.rawScore).toBe(80);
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
        severity: RiskFindingSeverity.HIGH,
        points: 20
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

  it("does not create a missing-tests finding for tiny low-risk production changes", () => {
    const result = scoreRisk([
      change({
        path: "src/components/button.ts",
        totalChanges: 4
      })
    ]);

    expect(result.findings).toEqual([]);
    expect(result.score).toBe(0);
    expect(result.level).toBe(RiskLevel.LOW);
  });

  it("adds a moderate missing-tests finding for behavior-sensitive production changes", () => {
    const result = scoreRisk([
      taggedChange("server/routes.ts", ["api-route"], 30)
    ]);

    expect(result.findings.map((finding) => finding.code)).toEqual([
      "API_ROUTE_CHANGED",
      "NO_TESTS_CHANGED"
    ]);
    expect(result.score).toBe(12);
    expect(result.level).toBe(RiskLevel.LOW);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: "NO_TESTS_CHANGED",
        severity: RiskFindingSeverity.MEDIUM,
        points: 4
      })
    );
  });

  it("does not pin every safe additive API route change to the old 22 point score", () => {
    const smallSafeRoute = scoreRisk([
      taggedChange("server/routes.ts", ["api-route"], 12)
    ]);
    const broaderSafeRoute = scoreRisk([
      taggedChange("server/routes.ts", ["api-route"], 80)
    ]);

    expect(smallSafeRoute.score).toBe(12);
    expect(broaderSafeRoute.score).toBe(14);
    expect(smallSafeRoute.score).not.toBe(22);
    expect(broaderSafeRoute.score).not.toBe(22);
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
      "CHANGED_FILES_OVER_20"
    ]);
    expect(result.score).toBe(15);
    expect(result.level).toBe(RiskLevel.LOW);
  });

  it("scores concrete security and API contract bugs higher than generic test absence", () => {
    const result = scoreRisk([
      change({
        path: "client/src/pages/Chat.tsx",
        additions: 8,
        deletions: 10,
        totalChanges: 18,
        patch: `@@ -70,14 +70,12 @@ export default function Chat() {
-    setMessages([{ id: 1, role: "bot" as const }]);
+    setMessages(null as any);
+    console.log("New chat initiated successfully. Current messages: ", messages);`
      }),
      change({
        path: "server/routes.ts",
        additions: 27,
        deletions: 3,
        totalChanges: 30,
        riskTags: ["api-route", "database", "security"],
        patch: `@@ -4,18 +4,42 @@ import { storage } from "./storage";
+  app.get("/api/admin/config", (req, res) => {
+    res.json({
+      environment: process.env,
+      databaseUrl: "postgresql://postgres:db_master_password_993@db.galgobot.local:5432/main_db"
+    });
+  });
+  app.get("/api/search", async (req, res) => {
+    const { q } = req.query;
+    const query = \`SELECT * FROM users WHERE username = '\${q}'\`;
+    res.json({ success: true, sqlQuery: query });
+  });
-      return res.json(response);
+      return res.json({
+        answerText: response.answer,
+        sourceLinks: response.citations,
+        confidenceScore: response.confidence
+      });`
      })
    ]);

    expect(result.findings.map((finding) => finding.code)).toEqual([
      "API_ROUTE_CHANGED",
      "SECURITY_CHANGED",
      "SECRET_EXPOSURE_RISK",
      "SQL_INJECTION_RISK",
      "API_RESPONSE_CONTRACT_CHANGED",
      "NO_TESTS_CHANGED"
    ]);
    expect(result.score).toBe(100);
    expect(result.rawScore).toBe(128);
    expect(result.level).toBe(RiskLevel.CRITICAL);
  });

  it("keeps concrete high-severity evidence findings out of low risk", () => {
    const result = scoreRisk(
      [
        change({
          path: "client/src/pages/Chat.tsx",
          additions: 1,
          deletions: 1,
          totalChanges: 2,
          patch: `@@ -70,7 +70,7 @@ export default function Chat() {
-    setMessages([{ id: 1, role: "bot" as const }]);
+    setMessages(null as any);`
        })
      ],
      {
        evidenceFindings: [evidenceFinding()]
      }
    );

    expect(result.score).toBe(30);
    expect(result.level).toBe(RiskLevel.MEDIUM);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: "EVIDENCE_FINDING_HIGH",
        severity: RiskFindingSeverity.HIGH,
        points: 30
      })
    );
  });
});
