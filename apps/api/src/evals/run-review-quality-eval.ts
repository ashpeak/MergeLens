import { runReviewQualityEval } from "./review-quality.eval.js";
import { runAiReviewVerifierEval } from "./ai-review-quality.eval.js";

const result = runReviewQualityEval();
const aiVerifier = runAiReviewVerifierEval();

console.log(
  JSON.stringify(
    {
      passed: result.passed,
      cases: `${result.passedCaseCount}/${result.caseCount}`,
      findingPrecision: Number(result.findingPrecision.toFixed(3)),
      findingRecall: Number(result.findingRecall.toFixed(3)),
      falsePositiveFindingCount: result.falsePositiveFindingCount,
      missingFindingCount: result.missingFindingCount,
      aiCandidateVerifier: {
        passed: aiVerifier.passed,
        cases: aiVerifier.cases.length,
        precision: Number(aiVerifier.precision.toFixed(3)),
        recall: Number(aiVerifier.recall.toFixed(3)),
        falsePositives: aiVerifier.falsePositives,
        falseNegatives: aiVerifier.falseNegatives,
        note: "Offline source anchoring only; NOT end-to-end model accuracy.",
        caseResults: aiVerifier.cases
      },
      caseResults: result.cases.map((evalCase) => ({
        id: evalCase.id,
        passed: evalCase.passed,
        risk: `${evalCase.riskLevel} (${evalCase.riskScore}/100)`,
        expectedFindingCount: evalCase.expectedFindingCount,
        actualFindingCount: evalCase.actualFindingCount,
        failures: evalCase.failures
      }))
    },
    null,
    2
  )
);

if (!result.passed || !aiVerifier.passed) {
  process.exitCode = 1;
}
