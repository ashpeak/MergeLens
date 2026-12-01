import { describe, expect, it } from "vitest";

import type { ParsedFileChange } from "../diff/diff-parser.js";
import { buildEvidenceFindings } from "./evidence-finding-engine.js";

function change(overrides: Partial<ParsedFileChange>): ParsedFileChange {
  return {
    path: "server/routes.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
    totalChanges: 1,
    isTestFile: false,
    isConfigFile: false,
    isMigrationFile: false,
    isDependencyFile: false,
    riskTags: ["api-route"],
    ...overrides
  };
}

describe("evidence finding engine", () => {
  it("detects concrete security and contract findings from vulnerable patches", () => {
    const findings = buildEvidenceFindings({
      fileChanges: [
        change({
          path: "server/routes.ts",
          riskTags: ["api-route", "security"],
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
        }),
        change({
          path: "client/src/pages/Chat.tsx",
          riskTags: [],
          patch: `@@ -70,14 +70,12 @@ export default function Chat() {
-    setMessages([{ id: 1, role: "bot" as const }]);
+    setMessages(null as any);`
        })
      ]
    });

    expect(findings.map((finding) => finding.code).sort()).toEqual([
      "SECRET_EXPOSURE",
      "SECRET_EXPOSURE",
      "SQL_INJECTION",
      "NULL_STATE_ASSIGNMENT",
      "API_RESPONSE_CONTRACT_CHANGE"
    ].sort());
    expect(findings).toContainEqual(
      expect.objectContaining({
        code: "SQL_INJECTION",
        severity: "critical",
        path: "server/routes.ts",
        evidence: expect.stringContaining("SELECT * FROM users")
      })
    );
    expect(findings).toContainEqual(
      expect.objectContaining({
        code: "NULL_STATE_ASSIGNMENT",
        path: "client/src/pages/Chat.tsx",
        evidence: "setMessages(null as any);"
      })
    );
  });

  it("does not flag safe in-memory search or allowlisted config responses", () => {
    const findings = buildEvidenceFindings({
      fileChanges: [
        change({
          riskTags: ["api-route", "security"],
          patch: `@@ -4,6 +4,26 @@ import { storage } from "./storage";
+  app.get("/api/admin/config", (req, res) => {
+    res.json({
+      status: "active",
+      version: "1.0.0"
+    });
+  });
+  app.get("/api/search", async (req, res) => {
+    const { q } = req.query;
+    if (!q || typeof q !== "string") {
+      return res.status(400).json({ error: "Query parameter q is required" });
+    }
+    const user = await storage.getUserByUsername(q);
+    res.json({ success: true, userExists: !!user });
+  });`
        })
      ]
    });

    expect(findings).toEqual([]);
  });

  it("does not offer an unsafe await autofix for an async-looking call", () => {
    const findings = buildEvidenceFindings({
      fileChanges: [
        change({
          path: "src/tasks.ts",
          patch: [
            "@@ -1,2 +1,3 @@",
            " function run() {",
            "+  saveOrder(order);",
            " }"
          ].join("\n")
        })
      ]
    });

    expect(findings).toEqual([
      expect.objectContaining({
        code: "MISSING_AWAIT"
      })
    ]);
    expect(findings[0]?.suggestedPatch).toBeUndefined();
  });

  it("uses stable opaque command-safe IDs instead of raw code or changing line numbers", () => {
    const find = (line: number) => buildEvidenceFindings({
      fileChanges: [change({
        path: "src/tasks.ts",
        patch: [
          "@@ -" + line + ",2 +" + line + ",3 @@",
          " function run() {",
          "+  saveOrder(order);",
          " }"
        ].join("\n")
      })]
    }).find((finding) => finding.code === "MISSING_AWAIT");
    const initial = find(1);
    const shifted = find(90);
    expect(initial).toBeDefined();
    expect(shifted).toBeDefined();
    expect(initial?.fingerprint).toMatch(/^mld_[0-9a-f]{64}$/);
    expect(initial?.fingerprint).toBe(shifted?.fingerprint);
    expect(initial?.fingerprint).not.toContain("saveOrder");
    expect(initial?.fingerprint).not.toContain(":");
    expect(initial?.line).not.toBe(shifted?.line);
  });

  it("does not mislabel unrelated environment reads as API response leaks", () => {
    const findings = buildEvidenceFindings({
      fileChanges: [change({
        path: "server/routes.ts",
        patch: [
          "@@ -1,3 +1,10 @@",
          "+app.get('/status', (req, res) => {",
          "+  res.json({",
          "+    status: 'healthy'",
          "+  });",
          "+});",
          "+function makeClient() {",
          "+  const token = process.env.API_KEY;",
          "+  return createClient(token);",
          "+}"
        ].join("\n")
      })]
    });

    expect(findings.some((finding) => finding.code === "SECRET_EXPOSURE")).toBe(false);
  });

  it("does not claim critical SQL injection from a trusted interpolated value", () => {
    const findings = buildEvidenceFindings({
      fileChanges: [change({
        path: "server/query.ts",
        patch: [
          "@@ -1,2 +1,4 @@",
          "+const internalNumericId = 42;",
          "+const sql = `SELECT * FROM audit WHERE id = ${internalNumericId}`;",
          "+return database.prepare(sql);"
        ].join("\n")
      })]
    });
    expect(findings.some((finding) => finding.code === "SQL_INJECTION")).toBe(false);
  });

  it("detects SQL interpolation of request parameters", () => {
    const findings = buildEvidenceFindings({
      fileChanges: [change({
        path: "server/query.ts",
        patch: [
          "@@ -1,2 +1,3 @@",
          "+const sql = `SELECT * FROM users WHERE id = ${request.params.id}`;",
          "+return database.query(sql);"
        ].join("\n")
      })]
    });
    expect(findings.some((finding) => finding.code === "SQL_INJECTION")).toBe(true);
  });
});
