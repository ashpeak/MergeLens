import { describe, expect, it } from "vitest";

import { RiskLevel } from "../generated/prisma/enums.js";
import {
  createFallbackReport,
  toReportRiskLevel,
  validateReviewForgeReport
} from "./report-schema.js";

describe("report schema", () => {
  it("maps database risk levels to report risk labels", () => {
    expect(toReportRiskLevel(RiskLevel.LOW)).toBe("Low");
    expect(toReportRiskLevel(RiskLevel.MEDIUM)).toBe("Medium");
    expect(toReportRiskLevel(RiskLevel.HIGH)).toBe("High");
    expect(toReportRiskLevel(RiskLevel.CRITICAL)).toBe("Critical");
  });

  it("validates a structured ReviewForge report", () => {
    const report = validateReviewForgeReport({
      summary: "Payment API changed.",
      riskLevel: "High",
      mainRisks: ["Payment logic changed."],
      affectedModules: ["routes"],
      suggestedTests: ["payment.test.ts"],
      reviewerChecklist: ["Review payment flow."],
      possibleBreakingChanges: ["Checkout failures."],
      suggestedImprovements: ["Add regression tests."],
      finalRecommendation: "Run tests before merge."
    });

    expect(report.riskLevel).toBe("High");
  });

  it("creates a deterministic fallback report", () => {
    const report = createFallbackReport({
      riskLevel: RiskLevel.CRITICAL,
      riskReasons: ["Security-sensitive code was changed."],
      affectedModules: ["auth"],
      suggestedTests: ["auth.test.ts"],
      errorMessage: "provider timeout"
    });

    expect(report).toMatchObject({
      riskLevel: "Critical",
      mainRisks: ["Security-sensitive code was changed."],
      affectedModules: ["auth"],
      suggestedTests: ["auth.test.ts"]
    });
    expect(report.summary).toContain("provider timeout");
  });
});
