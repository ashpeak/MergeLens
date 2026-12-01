import { verifyAiCandidateFindings } from "../analysis/ai-candidate-verifier.js";
import type { SpecialistReviewPass } from "../ai/prompt-builder.js";
import type { ParsedFileChange } from "../diff/diff-parser.js";

export type AiReviewEvalCase = {
  id: string;
  fileChanges: ParsedFileChange[];
  passes: SpecialistReviewPass[];
  expectedAcceptedLocations: string[];
};

function file(patch: string, path = "src/checkout.ts"): ParsedFileChange {
  return {
    path, patch, status: "modified", additions: 1, deletions: 1,
    totalChanges: 2, riskTags: [],
    isTestFile: false, isDependencyFile: false,
    isConfigFile: false, isMigrationFile: false
  };
}

function pass(input: {
  path?: string;
  line?: number;
  evidence?: string;
  confidence?: number;
  category?: "correctness" | "security" | "api-contract";
} = {}): SpecialistReviewPass {
  const category = input.category ?? "correctness";
  return {
    pass: category, summary: "Labeled test candidate", findings: [],
    confidence: "high", recommendation: "Investigate",
    candidateFindings: [{
      path: input.path ?? "src/checkout.ts",
      line: input.line ?? 2,
      evidence: input.evidence ?? "return user.name.toUpperCase();",
      confidence: input.confidence ?? 0.94,
      category, title: "Possible crash", severity: "high",
      problem: "The user may be null and the dereference may throw.",
      impact: "Handler returns an error for null input.",
      recommendation: "Guard the input or prove non-null callers."
    }]
  };
}

export const aiReviewEvalDataset: AiReviewEvalCase[] = [
  {
    id: "anchored-risk",
    fileChanges: [file("@@ -1,3 +1,3 @@\n function handler(user) {\n-  return user.name;\n+  return user.name.toUpperCase();\n }")],
    passes: [pass()],
    expectedAcceptedLocations: ["src/checkout.ts:2"]
  },
  {
    id: "unchanged-line-hallucination",
    fileChanges: [file("@@ -1,3 +1,3 @@\n function handler(user) {\n-  return user.name;\n+  return user.name.toUpperCase();\n }")],
    passes: [pass({ line: 1 })],
    expectedAcceptedLocations: []
  },
  {
    id: "fabricated-code-evidence",
    fileChanges: [file("@@ -1,3 +1,3 @@\n function handler(user) {\n-  return user.name;\n+  return user.name.toUpperCase();\n }")],
    passes: [pass({ evidence: "return process.env.SECRET;" })],
    expectedAcceptedLocations: []
  },
  {
    id: "below-precision-gate",
    fileChanges: [file("@@ -1,3 +1,3 @@\n function handler(user) {\n-  return user.name;\n+  return user.name.toUpperCase();\n }")],
    passes: [pass({ confidence: 0.65 })],
    expectedAcceptedLocations: []
  },
  {
    id: "unreviewed-file",
    fileChanges: [file("@@ -1,3 +1,3 @@\n function handler(user) {\n-  return user.name;\n+  return user.name.toUpperCase();\n }")],
    passes: [pass({ path: "src/other.ts" })],
    expectedAcceptedLocations: []
  },
  {
    id: "duplicate-claims",
    fileChanges: [file("@@ -1,3 +1,3 @@\n function handler(user) {\n-  return user.name;\n+  return user.name.toUpperCase();\n }")],
    passes: [pass(), pass()],
    expectedAcceptedLocations: ["src/checkout.ts:2"]
  },
  {
    id: "patch-missing",
    fileChanges: [{ ...file("", "src/checkout.ts"), patch: undefined }],
    passes: [pass()],
    expectedAcceptedLocations: []
  }
];

export function runAiReviewVerifierEval(
  dataset: AiReviewEvalCase[] = aiReviewEvalDataset
) {
  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  const cases = dataset.map((caseItem) => {
    const accepted = verifyAiCandidateFindings({
      fileChanges: caseItem.fileChanges,
      passes: caseItem.passes
    }).accepted.map((finding) => finding.path + ":" + finding.line);
    const expected = new Set(caseItem.expectedAcceptedLocations);
    const actual = new Set(accepted);
    const tp = [...actual].filter((item) => expected.has(item)).length;
    const fp = [...actual].filter((item) => !expected.has(item)).length;
    const fn = [...expected].filter((item) => !actual.has(item)).length;
    truePositives += tp;
    falsePositives += fp;
    falseNegatives += fn;
    return { id: caseItem.id, passed: fp === 0 && fn === 0, accepted };
  });
  return {
    cases,
    precision: truePositives + falsePositives === 0
      ? 1
      : truePositives / (truePositives + falsePositives),
    recall: truePositives + falseNegatives === 0
      ? 1
      : truePositives / (truePositives + falseNegatives),
    truePositives,
    falsePositives,
    falseNegatives,
    passed: cases.every((result) => result.passed)
  };
}
