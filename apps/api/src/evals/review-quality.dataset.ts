import type { GitHubChangedFile } from "../diff/diff-parser.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
import type { RiskLevel } from "../generated/prisma/enums.js";

export type ExpectedFinding = {
  code: EvidenceFinding["code"];
  path?: string;
};

export type ReviewQualityEvalCase = {
  id: string;
  title: string;
  description: string;
  changedFiles: GitHubChangedFile[];
  expectedFindings: ExpectedFinding[];
  unexpectedFindings?: EvidenceFinding["code"][];
  expectedRiskLevel?: RiskLevel;
  maxRiskScore?: number;
};

export const reviewQualityEvalDataset: ReviewQualityEvalCase[] = [
  {
    id: "safe-additive-api-routes",
    title: "Safe additive API routes should not create defect findings",
    description:
      "Adds config and search endpoints with allowlisted config data and repository-backed lookup.",
    changedFiles: [
      {
        filename: "server/routes.ts",
        status: "modified",
        additions: 18,
        deletions: 0,
        changes: 18,
        patch: `@@ -4,6 +4,24 @@ import { storage } from "./storage";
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
      }
    ],
    expectedFindings: [],
    unexpectedFindings: [
      "SECRET_EXPOSURE",
      "SQL_INJECTION",
      "API_RESPONSE_CONTRACT_CHANGE"
    ],
    maxRiskScore: 30
  },
  {
    id: "unsafe-admin-config-and-sql-search",
    title: "Unsafe admin config and interpolated SQL should be caught",
    description:
      "Exposes environment data and builds SQL from request-controlled input.",
    changedFiles: [
      {
        filename: "server/routes.ts",
        status: "modified",
        additions: 15,
        deletions: 0,
        changes: 15,
        patch: `@@ -4,6 +4,21 @@ import { storage } from "./storage";
+  app.get("/api/admin/config", (req, res) => {
+    res.json({
+      environment: process.env,
+      databaseUrl: "postgresql://postgres:db_master_password_993@db.local:5432/main"
+    });
+  });
+  app.get("/api/search", async (req, res) => {
+    const { q } = req.query;
+    const query = \`SELECT * FROM users WHERE username = '\${q}'\`;
+    res.json({ success: true, sqlQuery: query });
+  });`
      }
    ],
    expectedFindings: [
      { code: "SECRET_EXPOSURE", path: "server/routes.ts" },
      { code: "SECRET_EXPOSURE", path: "server/routes.ts" },
      { code: "SQL_INJECTION", path: "server/routes.ts" }
    ],
    expectedRiskLevel: "CRITICAL"
  },
  {
    id: "react-null-state-any-cast",
    title: "React null state assignment through any should be caught",
    description:
      "Changes typed React state to null through an any cast, which can break render paths.",
    changedFiles: [
      {
        filename: "client/src/pages/Chat.tsx",
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: `@@ -70,7 +70,7 @@ export default function Chat() {
-    setMessages([{ id: 1, role: "bot" as const }]);
+    setMessages(null as any);`
      }
    ],
    expectedFindings: [
      { code: "NULL_STATE_ASSIGNMENT", path: "client/src/pages/Chat.tsx" }
    ],
    unexpectedFindings: ["UNSAFE_ANY_ESCAPE"],
    expectedRiskLevel: "MEDIUM"
  },
  {
    id: "safe-parameterized-search",
    title: "Parameterized SQL should not be flagged as injection",
    description:
      "Adds search SQL using a parameter placeholder and values array.",
    changedFiles: [
      {
        filename: "server/routes.ts",
        status: "modified",
        additions: 7,
        deletions: 0,
        changes: 7,
        patch: `@@ -4,6 +4,13 @@ import { db } from "./db";
+  app.get("/api/search", async (req, res) => {
+    const { q } = req.query;
+    const result = await db.query(
+      "SELECT * FROM users WHERE username = $1",
+      [q]
+    );
+    res.json({ users: result.rows });
+  });`
      }
    ],
    expectedFindings: [],
    unexpectedFindings: ["SQL_INJECTION"],
    maxRiskScore: 40
  },
  {
    id: "api-response-contract-replacement",
    title: "API response shape replacement should be caught",
    description:
      "Replaces an existing JSON response with a new object shape on an API route.",
    changedFiles: [
      {
        filename: "server/routes.ts",
        status: "modified",
        additions: 5,
        deletions: 1,
        changes: 6,
        patch: `@@ -30,7 +30,11 @@ export function registerRoutes(app) {
-      return res.json(response);
+      return res.json({
+        answerText: response.answer,
+        sourceLinks: response.citations,
+        confidenceScore: response.confidence
+      });`
      }
    ],
    expectedFindings: [
      { code: "API_RESPONSE_CONTRACT_CHANGE", path: "server/routes.ts" }
    ]
  },
  {
    id: "unsafe-redirect-from-query",
    title: "Request-controlled redirect targets should be caught",
    description:
      "Redirects directly to a query parameter, creating an open redirect risk.",
    changedFiles: [
      {
        filename: "server/routes.ts",
        status: "modified",
        additions: 4,
        deletions: 0,
        changes: 4,
        patch: `@@ -10,6 +10,10 @@ export function registerRoutes(app) {
+  app.get("/login/callback", (req, res) => {
+    const next = req.query.next;
+    return res.redirect(req.query.next);
+  });`
      }
    ],
    expectedFindings: [
      { code: "UNSAFE_REDIRECT", path: "server/routes.ts" }
    ],
    unexpectedFindings: ["SQL_INJECTION"]
  },
  {
    id: "permissive-cors-policy",
    title: "Wildcard CORS configuration should be caught",
    description: "Allows every browser origin to call the API.",
    changedFiles: [
      {
        filename: "server/app.ts",
        status: "modified",
        additions: 3,
        deletions: 0,
        changes: 3,
        patch: `@@ -2,6 +2,9 @@ import cors from "cors";
+app.use(cors({
+  origin: "*"
+}));`
      }
    ],
    expectedFindings: [
      { code: "PERMISSIVE_CORS", path: "server/app.ts" }
    ]
  },
  {
    id: "missing-await-on-save",
    title: "Dropped await on async-looking side effects should be caught",
    description:
      "Starts a save operation and returns success before it can fail.",
    changedFiles: [
      {
        filename: "server/routes.ts",
        status: "modified",
        additions: 5,
        deletions: 1,
        changes: 6,
        patch: `@@ -18,7 +18,11 @@ export function registerRoutes(app) {
+  app.post("/api/orders", async (req, res) => {
+    const order = buildOrder(req.body);
+    saveOrder(order);
+    res.json({ ok: true });
+  });`
      }
    ],
    expectedFindings: [
      { code: "MISSING_AWAIT", path: "server/routes.ts" }
    ]
  },
  {
    id: "safe-awaited-save-and-relative-redirect",
    title: "Awaited save and constant relative redirect should not be flagged",
    description:
      "Uses await for async side effects and redirects to a constant local path.",
    changedFiles: [
      {
        filename: "server/routes.ts",
        status: "modified",
        additions: 5,
        deletions: 0,
        changes: 5,
        patch: `@@ -18,6 +18,11 @@ export function registerRoutes(app) {
+  app.post("/api/orders", async (req, res) => {
+    const order = buildOrder(req.body);
+    await saveOrder(order);
+    return res.redirect("/orders");
+  });`
      }
    ],
    expectedFindings: [],
    unexpectedFindings: ["MISSING_AWAIT", "UNSAFE_REDIRECT"]
  }
];
