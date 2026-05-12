import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildAstReviewContext,
  parseChangedNewLines
} from "./ast-review-context.js";

describe("AST review context", () => {
  it("extracts changed new-file lines from unified diff patches", () => {
    expect(
      [...parseChangedNewLines(`@@ -1,3 +1,4 @@
 const oldValue = 1;
-const removed = true;
+const added = true;
 unchanged();
+const addedAgain = true;`)]
    ).toEqual([2, 4]);
  });

  it("extracts imports, symbols, and API endpoints from changed TypeScript files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "reviewforge-ast-"));

    try {
      await mkdir(path.join(root, "server"), { recursive: true });
      await writeFile(
        path.join(root, "server", "routes.ts"),
        `import express from "express";

export async function registerRoutes(app: express.Express) {
  app.get("/api/search", async (req, res) => {
    const { q } = req.query;
    res.json({ q });
  });
}
`,
        "utf8"
      );

      const context = await buildAstReviewContext({
        checkoutPath: root,
        fileChanges: [
          {
            path: "server/routes.ts",
            status: "modified",
            additions: 4,
            deletions: 0,
            totalChanges: 4,
            patch: `@@ -2,4 +2,8 @@
 export async function registerRoutes(app: express.Express) {
+  app.get("/api/search", async (req, res) => {
+    const { q } = req.query;
+    res.json({ q });
+  });
 }`,
            isTestFile: false,
            isConfigFile: false,
            isMigrationFile: false,
            isDependencyFile: false,
            riskTags: ["api-route"]
          }
        ]
      });

      expect(context).toMatchObject({
        parser: "tree-sitter",
        files: [
          {
            path: "server/routes.ts",
            language: "typescript",
            imports: ["express"],
            apiEndpoints: [
              {
                method: "GET",
                route: "/api/search",
                changed: true
              }
            ]
          }
        ]
      });
      expect(context.files[0]?.symbols).toContainEqual(
        expect.objectContaining({
          name: "registerRoutes",
          kind: "function",
          changed: true
        })
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
