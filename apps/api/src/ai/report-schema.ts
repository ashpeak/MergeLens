import { z } from "zod";

import { RiskLevel } from "../generated/prisma/enums.js";

export const mergeLensReportRiskLevels = [
  "Low",
  "Medium",
  "High",
  "Critical"
] as const;

export const mergeLensReportSchema = z.object({
  summary: z.string().min(1),
  riskLevel: z.enum(mergeLensReportRiskLevels),
  mainRisks: z.array(z.string().min(1)),
  affectedModules: z.array(z.string().min(1)),
  suggestedTests: z.array(z.string().min(1)),
  reviewerChecklist: z.array(z.string().min(1)),
  possibleBreakingChanges: z.array(z.string().min(1)),
  suggestedImprovements: z.array(z.string().min(1)),
  finalRecommendation: z.string().min(1)
});

export type MergeLensReport = z.infer<typeof mergeLensReportSchema>;
export type MergeLensReportRiskLevel = MergeLensReport["riskLevel"];

export function toReportRiskLevel(level: RiskLevel): MergeLensReportRiskLevel {
  switch (level) {
    case RiskLevel.LOW:
      return "Low";
    case RiskLevel.MEDIUM:
      return "Medium";
    case RiskLevel.HIGH:
      return "High";
    case RiskLevel.CRITICAL:
      return "Critical";
  }
}

export function fromReportRiskLevel(level: string): RiskLevel {
  switch (level) {
    case "Critical":
      return RiskLevel.CRITICAL;
    case "High":
      return RiskLevel.HIGH;
    case "Medium":
      return RiskLevel.MEDIUM;
    case "Low":
    default:
      return RiskLevel.LOW;
  }
}

export function validateMergeLensReport(
  report: unknown
): MergeLensReport {
  return mergeLensReportSchema.parse(report);
}

export function createFallbackReport(input: {
  riskLevel: RiskLevel;
  riskReasons: string[];
  affectedModules: string[];
  suggestedTests: string[];
  errorMessage?: string;
}): MergeLensReport {
  const mainRisks =
    input.riskReasons.length > 0
      ? input.riskReasons
      : ["No deterministic risk findings were produced."];

  const affectedModules =
    input.affectedModules.length > 0
      ? input.affectedModules
      : ["No specific modules identified."];

  const suggestedTests =
    input.suggestedTests.length > 0
      ? input.suggestedTests
      : ["Run the repository's standard test suite for the changed areas."];

  return {
    summary: input.errorMessage
      ? `MergeLens generated a deterministic fallback report because AI report generation failed: ${input.errorMessage}`
      : "MergeLens generated a deterministic fallback report from parsed diff and risk signals.",
    riskLevel: toReportRiskLevel(input.riskLevel),
    mainRisks,
    affectedModules,
    suggestedTests,
    reviewerChecklist: [
      "Review the deterministic risk findings.",
      "Confirm the changed files match the intended PR scope.",
      "Run or update tests for each affected production path."
    ],
    possibleBreakingChanges: mainRisks,
    suggestedImprovements: [
      "Keep the PR focused on a single behavior change where possible.",
      "Add targeted regression tests for the highest-risk changed files."
    ],
    finalRecommendation:
      input.riskLevel === RiskLevel.CRITICAL || input.riskLevel === RiskLevel.HIGH
        ? "Do not merge until the highlighted risk areas have been reviewed and relevant tests have passed."
        : "Merge after normal review and successful test execution."
  };
}
