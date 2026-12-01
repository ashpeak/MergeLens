import { buildEvidenceFindings } from "../analysis/evidence-finding-engine.js";
import { parseGitHubChangedFiles } from "../diff/diff-parser.js";
import { scoreRisk } from "../risk/risk-engine.js";
import {
  reviewQualityEvalDataset,
  type ExpectedFinding,
  type ReviewQualityEvalCase
} from "./review-quality.dataset.js";

export type ReviewQualityEvalCaseResult = {
  id: string;
  title: string;
  passed: boolean;
  expectedFindingCount: number;
  actualFindingCount: number;
  matchedFindingCount: number;
  missingFindings: ExpectedFinding[];
  unexpectedFindings: string[];
  riskScore: number;
  riskLevel: string;
  failures: string[];
};

export type ReviewQualityEvalResult = {
  passed: boolean;
  caseCount: number;
  passedCaseCount: number;
  findingPrecision: number;
  findingRecall: number;
  falsePositiveFindingCount: number;
  missingFindingCount: number;
  cases: ReviewQualityEvalCaseResult[];
};

function findingKey(finding: ExpectedFinding) {
  return `${finding.code}:${finding.path ?? "*"}`;
}

function decrementCount(counts: Map<string, number>, key: string) {
  const current = counts.get(key) ?? 0;

  if (current <= 0) {
    return false;
  }

  if (current === 1) {
    counts.delete(key);
  } else {
    counts.set(key, current - 1);
  }

  return true;
}

function incrementCount(counts: Map<string, number>, key: string) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function evaluateCase(evalCase: ReviewQualityEvalCase): ReviewQualityEvalCaseResult {
  const fileChanges = parseGitHubChangedFiles(evalCase.changedFiles);
  const evidenceFindings = buildEvidenceFindings({ fileChanges });
  const risk = scoreRisk(fileChanges, { evidenceFindings });
  const expectedCounts = new Map<string, number>();
  const missingFindings: ExpectedFinding[] = [];
  const unexpectedFindings: string[] = [];
  const failures: string[] = [];
  let matchedFindingCount = 0;

  for (const expectedFinding of evalCase.expectedFindings) {
    incrementCount(expectedCounts, findingKey(expectedFinding));
  }

  for (const finding of evidenceFindings) {
    const exactKey = findingKey({
      code: finding.code,
      path: finding.path
    });
    const wildcardKey = findingKey({
      code: finding.code
    });

    if (
      decrementCount(expectedCounts, exactKey) ||
      decrementCount(expectedCounts, wildcardKey)
    ) {
      matchedFindingCount += 1;
      continue;
    }

    unexpectedFindings.push(`${finding.code}:${finding.path}:${finding.line}`);
  }

  for (const [key, count] of expectedCounts.entries()) {
    const [code, path] = key.split(":");

    for (let index = 0; index < count; index += 1) {
      missingFindings.push({
        code: code as ExpectedFinding["code"],
        path: path === "*" ? undefined : path
      });
    }
  }

  for (const unexpectedCode of evalCase.unexpectedFindings ?? []) {
    for (const finding of evidenceFindings) {
      if (finding.code === unexpectedCode) {
        unexpectedFindings.push(
          `${finding.code}:${finding.path}:${finding.line}`
        );
      }
    }
  }

  if (missingFindings.length > 0) {
    failures.push(
      `Missing expected findings: ${missingFindings
        .map((finding) => findingKey(finding))
        .join(", ")}`
    );
  }

  if (unexpectedFindings.length > 0) {
    failures.push(`Unexpected findings: ${unexpectedFindings.join(", ")}`);
  }

  if (
    evalCase.expectedRiskLevel !== undefined &&
    risk.level !== evalCase.expectedRiskLevel
  ) {
    failures.push(
      `Expected risk level ${evalCase.expectedRiskLevel}, got ${risk.level}`
    );
  }

  if (
    evalCase.maxRiskScore !== undefined &&
    risk.score > evalCase.maxRiskScore
  ) {
    failures.push(
      `Expected risk score <= ${evalCase.maxRiskScore}, got ${risk.score}`
    );
  }

  return {
    id: evalCase.id,
    title: evalCase.title,
    passed: failures.length === 0,
    expectedFindingCount: evalCase.expectedFindings.length,
    actualFindingCount: evidenceFindings.length,
    matchedFindingCount,
    missingFindings,
    unexpectedFindings,
    riskScore: risk.score,
    riskLevel: risk.level,
    failures
  };
}

function ratio(numerator: number, denominator: number) {
  if (denominator === 0) {
    return 1;
  }

  return numerator / denominator;
}

export function runReviewQualityEval(
  dataset: ReviewQualityEvalCase[] = reviewQualityEvalDataset
): ReviewQualityEvalResult {
  const cases = dataset.map(evaluateCase);
  const matchedFindingCount = cases.reduce(
    (total, result) => total + result.matchedFindingCount,
    0
  );
  const actualFindingCount = cases.reduce(
    (total, result) => total + result.actualFindingCount,
    0
  );
  const expectedFindingCount = cases.reduce(
    (total, result) => total + result.expectedFindingCount,
    0
  );
  const falsePositiveFindingCount = cases.reduce(
    (total, result) => total + result.unexpectedFindings.length,
    0
  );
  const missingFindingCount = cases.reduce(
    (total, result) => total + result.missingFindings.length,
    0
  );
  const passedCaseCount = cases.filter((result) => result.passed).length;

  return {
    passed: passedCaseCount === cases.length,
    caseCount: cases.length,
    passedCaseCount,
    findingPrecision: ratio(matchedFindingCount, actualFindingCount),
    findingRecall: ratio(matchedFindingCount, expectedFindingCount),
    falsePositiveFindingCount,
    missingFindingCount,
    cases
  };
}
