import { runReviewQualityEval } from "./review-quality.eval.js";

const result = runReviewQualityEval();

console.log(
  JSON.stringify(
    {
      passed: result.passed,
      cases: `${result.passedCaseCount}/${result.caseCount}`,
      findingPrecision: Number(result.findingPrecision.toFixed(3)),
      findingRecall: Number(result.findingRecall.toFixed(3)),
      falsePositiveFindingCount: result.falsePositiveFindingCount,
      missingFindingCount: result.missingFindingCount,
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

if (!result.passed) {
  process.exitCode = 1;
}
