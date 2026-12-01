import { describe, expect, it } from "vitest";

import { runAiReviewVerifierEval } from "./ai-review-quality.eval.js";

describe("AI changed-line review acceptance corpus", () => {
  it("accepts changed source evidence and rejects unsupported model assertions", () => {
    const evaluation = runAiReviewVerifierEval();
    expect(evaluation.passed).toBe(true);
    expect(evaluation.cases).toHaveLength(7);
    expect(evaluation.truePositives).toBe(2);
    expect(evaluation.falsePositives).toBe(0);
    expect(evaluation.falseNegatives).toBe(0);
  });
});
