import { describe, expect, it } from "vitest";

import {
  extractChangedFunctionNames,
  isConfigFile,
  isDependencyFile,
  isMigrationFile,
  isTestFile,
  normalizeGitHubFileStatus,
  parseGitHubChangedFile,
  parseGitHubChangedFiles
} from "./diff-parser.js";

describe("diff parser", () => {
  it("normalizes GitHub file statuses into supported change states", () => {
    expect(normalizeGitHubFileStatus("added")).toBe("added");
    expect(normalizeGitHubFileStatus("removed")).toBe("removed");
    expect(normalizeGitHubFileStatus("renamed")).toBe("renamed");
    expect(normalizeGitHubFileStatus("changed")).toBe("modified");
    expect(normalizeGitHubFileStatus("unknown")).toBe("modified");
  });

  it("classifies test, config, migration, and dependency files", () => {
    expect(isTestFile("src/payments/checkout.test.ts")).toBe(true);
    expect(isTestFile("src/__tests__/checkout-flow.ts")).toBe(true);
    expect(isConfigFile(".github/workflows/ci.yml")).toBe(true);
    expect(isConfigFile("apps/api/vitest.config.ts")).toBe(true);
    expect(isMigrationFile("prisma/migrations/20260710120000_init/migration.sql")).toBe(
      true
    );
    expect(isDependencyFile("package-lock.json")).toBe(true);
  });

  it("extracts likely changed function names from hunk headers and declarations", () => {
    expect(
      extractChangedFunctionNames(`@@ -10,6 +10,8 @@ validateCheckout(input)
+export async function verifyPayment() {
+const calculateRisk = () => 42;
`)
    ).toEqual(["calculateRisk", "validateCheckout", "verifyPayment"]);
  });

  it("parses GitHub changed files into structured file signals", () => {
    const parsed = parseGitHubChangedFile({
      filename: "apps/api/src/routes/payment.routes.ts",
      status: "modified",
      additions: 140,
      deletions: 70,
      changes: 210,
      patch: `@@ -1,4 +1,8 @@ createPaymentRoute()
+const stripeToken = request.headers.authorization;
+function chargeCustomer() {
+  return stripe.charges.create({});
+}`
    });

    expect(parsed).toMatchObject({
      path: "apps/api/src/routes/payment.routes.ts",
      status: "modified",
      additions: 140,
      deletions: 70,
      totalChanges: 210,
      isTestFile: false,
      isConfigFile: false,
      isMigrationFile: false,
      isDependencyFile: false
    });
    expect(parsed.riskTags).toEqual(
      expect.arrayContaining([
        "api-route",
        "auth",
        "large-change",
        "payment",
        "security"
      ])
    );
    expect(parsed.changedFunctions).toEqual(
      expect.arrayContaining(["chargeCustomer", "createPaymentRoute"])
    );
  });

  it("keeps rename metadata and adds database migration tags", () => {
    const parsed = parseGitHubChangedFile({
      filename: "apps/api/prisma/migrations/20260710120000_add_users/migration.sql",
      previous_filename: "apps/api/prisma/migrations/old/migration.sql",
      status: "renamed",
      additions: 8,
      deletions: 2
    });

    expect(parsed).toMatchObject({
      previousPath: "apps/api/prisma/migrations/old/migration.sql",
      status: "renamed",
      totalChanges: 10,
      isMigrationFile: true
    });
    expect(parsed.riskTags).toEqual(
      expect.arrayContaining(["database", "migration"])
    );
  });

  it("parses a collection of GitHub changed files", () => {
    const parsed = parseGitHubChangedFiles([
      {
        filename: "package.json",
        status: "modified",
        additions: 1,
        deletions: 1
      },
      {
        filename: "src/auth/session.ts",
        status: "added",
        additions: 20,
        deletions: 0
      }
    ]);

    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.riskTags).toContain("dependency");
    expect(parsed[1]?.riskTags).toContain("auth");
  });

  it("classifies common Express route files as API routes", () => {
    const parsed = parseGitHubChangedFile({
      filename: "server/routes.ts",
      status: "modified",
      additions: 12,
      deletions: 3
    });

    expect(parsed.riskTags).toContain("api-route");
  });

  it("does not tag safe explanatory SQL injection comments as security findings", () => {
    const parsed = parseGitHubChangedFile({
      filename: "server/routes.ts",
      status: "modified",
      additions: 12,
      deletions: 0,
      patch: `@@ -1,3 +1,8 @@
+  // Safe search endpoint using memory store lookup (prevents SQL Injection)
+  app.get("/api/search", async (req, res) => {
+    const user = await storage.getUserByUsername(String(req.query.q));
+    res.json({ success: true, userExists: !!user });
+  });`
    });

    expect(parsed.riskTags).toContain("api-route");
    expect(parsed.riskTags).not.toContain("security");
  });
});
