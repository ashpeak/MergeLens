import { describe, expect, it } from "vitest";

import type { SpecialistReviewPass } from "../ai/prompt-builder.js";
import type { ParsedFileChange } from "../diff/diff-parser.js";
import { verifyAiCandidateFindings } from "./ai-candidate-verifier.js";

const changedFile: ParsedFileChange = {
  path: "src/service.ts",
  status: "modified",
  additions: 2,
  deletions: 1,
  totalChanges: 3,
  patch: [
    "@@ -7,3 +7,4 @@",
    " function handler(input) {",
    "-  return oldCall(input)",
    "+  return sendResult(input.user.id)",
    " }",
    "+export const exposed = true"
  ].join("\n"),
  isTestFile: false,
  isConfigFile: false,
  isMigrationFile: false,
  isDependencyFile: false,
  riskTags: []
};

function passWithCandidate(overrides: Record<string, unknown> = {}): SpecialistReviewPass {
  return {
    pass: "correctness",
    summary: "Possible null input bug.",
    findings: [],
    confidence: "high",
    recommendation: "Check input constraints.",
    candidateFindings: [{
      title: "Input can be null",
      category: "correctness",
      severity: "high",
      path: "src/service.ts",
      line: 8,
      evidence: "return sendResult(input.user.id)",
      problem: "The user property is dereferenced without a null guard.",
      impact: "A null input can throw at runtime.",
      recommendation: "Validate input.user before accessing id.",
      confidence: 0.93,
      ...overrides
    }]
  };
}

describe("AI candidate changed-line verifier", () => {
  it("accepts an exact added-line candidate and never makes it autofixable", () => {
    const { accepted, rejected } = verifyAiCandidateFindings({
      fileChanges: [changedFile],
      passes: [passWithCandidate()]
    });
    expect(rejected).toEqual([]);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({
      path: "src/service.ts",
      line: 8,
      code: "AI_LINE_VALIDATED_ISSUE",
      source: "ai-line-validated"
    });
    expect(accepted[0]?.suggestedPatch).toBeUndefined();
  });

  it("rejects hallucinated, unchanged, unsupported and low-confidence candidates", () => {
    const passes = [
      passWithCandidate({ line: 7 }),
      passWithCandidate({ line: 10, evidence: "made up broken line" }),
      passWithCandidate({ path: "src/another.ts" }),
      passWithCandidate({ confidence: 0.7 }),
      passWithCandidate({ category: "security" })
    ];
    const result = verifyAiCandidateFindings({ fileChanges: [changedFile], passes });
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected.map((finding) => finding.reason)).toEqual([
      "not_an_added_line_in_diff",
      "evidence_does_not_match_added_line",
      "not_an_added_line_in_diff",
      "confidence_below_threshold",
      "category_does_not_match_reviewer"
    ]);
  });

  it("deduplicates against deterministic and repeated same-line claims", () => {
    const repeated = verifyAiCandidateFindings({
      fileChanges: [changedFile],
      passes: [passWithCandidate(), passWithCandidate()]
    });
    expect(repeated.accepted).toHaveLength(1);
    expect(repeated.rejected[0]?.reason).toBe("duplicate_changed_line");
  });

  it("does not accept candidates when a GitHub patch is unavailable", () => {
    expect(verifyAiCandidateFindings({
      fileChanges: [{ ...changedFile, patch: undefined }],
      passes: [passWithCandidate()]
    }).accepted).toEqual([]);
  });
});
