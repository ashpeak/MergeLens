import { describe, expect, it } from "vitest";

import { generateMergeLensReport, type LlmProvider } from "../ai/llm-client.js";
import { buildReportGenerationInput } from "../ai/prompt-builder.js";
import { verifyAiCandidateFindings } from "../analysis/ai-candidate-verifier.js";
import { buildEvidenceFindings } from "../analysis/evidence-finding-engine.js";
import type { ParsedFileChange } from "../diff/diff-parser.js";
import { scoreRisk } from "../risk/risk-engine.js";

const file: ParsedFileChange = {
  path: "src/user.ts", status: "modified", additions: 1, deletions: 1,
  totalChanges: 2, isTestFile: false, isConfigFile: false,
  isMigrationFile: false, isDependencyFile: false, riskTags: [],
  patch: [
    "@@ -1 +1 @@",
    "-export const format = (user) => user?.name ?? 'Unknown';",
    "+export const format = (user) => user.name.toUpperCase();"
  ].join("\n")
};

const candidate = {
  title: "Null user is dereferenced",
  category: "correctness" as const,
  severity: "high" as const,
  path: "src/user.ts",
  line: 1,
  evidence: "export const format = (user) => user.name.toUpperCase();",
  problem: "When user is null, accessing user.name throws a TypeError.",
  impact: "The account view can crash for nullable callers.",
  recommendation: "Preserve the existing optional access or validate user.",
  confidence: 0.94
};

function inputWithCallerContext() {
  const risk = scoreRisk([file], { evidenceFindings: [] });
  return buildReportGenerationInput({
    repository: {
      owner: "acme", name: "shop", fullName: "acme/shop"
    } as never,
    pullRequest: {
      title: "Change formatter", body: "Refactor format",
      authorLogin: "author", baseBranch: "main", headBranch: "format"
    } as never,
    fileChanges: [file],
    risk,
    astReviewContext: {
      parser: "tree-sitter",
      files: [],
      repositoryImpact: {
        scannedSourceFiles: 1,
        scanLimitReached: false,
        relatedFiles: [{
          path: "src/view.ts",
          changedPath: "src/user.ts",
          relationship: "caller",
          symbols: ["format"],
          line: 4,
          excerpt: "return format(null);"
        }]
      }
    }
  });
}

function modelProvider(input: {
  candidatePath?: string;
  corroborates: boolean;
  containsCandidate?: boolean;
}) {
  const calls = { critic: 0 };
  const provider: LlmProvider = {
    name: "mock",
    generateReport: async () => {
      throw new Error("The multi-pass reviewer is expected.");
    },
    generateReview: async (reportInput) => ({
      report: {
        summary: "Changed formatter behavior.",
        riskLevel: reportInput.risk.level,
        mainRisks: [], affectedModules: [],
        suggestedTests: [], reviewerChecklist: [],
        possibleBreakingChanges: [], suggestedImprovements: [],
        finalRecommendation: "Review result."
      },
      specialistReviewPasses: [{
        pass: "correctness", summary: "Potential null error.", findings: [],
        confidence: "high", recommendation: "Review the nullable caller.",
        candidateFindings: input.containsCandidate === false
          ? []
          : [{ ...candidate, path: input.candidatePath ?? candidate.path }]
      }]
    }),
    verifyCandidates: async (reportInput, candidates) => {
      calls.critic++;
      expect(reportInput.astReviewContext?.repositoryImpact?.relatedFiles[0]?.excerpt)
        .toContain("format(null)");
      return candidates.map((reported) => ({
        path: reported.path,
        line: reported.line,
        category: reported.category,
        supported: input.corroborates,
        reason: input.corroborates
          ? "Unchanged caller passes null directly to the changed formatter."
          : "The proposed failure is not supported by the available evidence."
      }));
    }
  };
  return { calls, provider };
}

describe("offline full review gating flow", () => {
  it("passes a corroborated cross-file semantic regression through exact-line validation", async () => {
    const reportInput = inputWithCallerContext();
    const { calls, provider } = modelProvider({ corroborates: true });
    const report = await generateMergeLensReport(reportInput, provider);
    expect(report.isFallback).toBe(false);
    expect(report.candidateCritic).toMatchObject({
      proposed: 1, retained: 1, completed: true
    });
    const findings = verifyAiCandidateFindings({
      fileChanges: [file],
      passes: report.specialistReviewPasses,
      deterministicFindings: buildEvidenceFindings({ fileChanges: [file] })
    });
    expect(findings.accepted).toMatchObject([{
      source: "ai-line-validated",
      path: "src/user.ts",
      line: 1
    }]);
    expect(findings.accepted[0]?.suggestedPatch).toBeUndefined();
    expect(calls.critic).toBe(1);
  });

  it("withholds unsupported or mislocated AI reports rather than manufacturing defects", async () => {
    const reportInput = inputWithCallerContext();
    for (const scenario of [
      { corroborates: false },
      { corroborates: true, candidatePath: "src/not-changed.ts" },
      { corroborates: true, containsCandidate: false }
    ]) {
      const report = await generateMergeLensReport(
        reportInput, modelProvider(scenario).provider
      );
      expect(verifyAiCandidateFindings({
        fileChanges: [file],
        passes: report.specialistReviewPasses
      }).accepted).toHaveLength(0);
    }
  });
});
