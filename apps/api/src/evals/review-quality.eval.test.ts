import { describe, expect, it } from "vitest";

import { runReviewQualityEval } from "./review-quality.eval.js";

describe("review quality eval dataset", () => {
  it("passes the deterministic review quality gates", () => {
    const result = runReviewQualityEval();

    expect(result.passed).toBe(true);
    expect(result.passedCaseCount).toBe(result.caseCount);
    expect(result.findingPrecision).toBe(1);
    expect(result.findingRecall).toBe(1);
    expect(result.falsePositiveFindingCount).toBe(0);
    expect(result.missingFindingCount).toBe(0);
  });
});
