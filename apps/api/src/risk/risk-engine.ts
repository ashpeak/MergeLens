import { RiskFindingSeverity, RiskLevel } from "../generated/prisma/enums.js";
import type { ParsedFileChange, RiskTag } from "../diff/diff-parser.js";

export type RiskFindingCode =
  | "CHANGED_FILES_OVER_20"
  | "LINE_CHANGES_OVER_500"
  | "LINE_CHANGES_OVER_1000"
  | "AUTH_CHANGED"
  | "PAYMENT_CHANGED"
  | "MIGRATION_CHANGED"
  | "CONFIG_CHANGED"
  | "DEPENDENCY_CHANGED"
  | "API_ROUTE_CHANGED"
  | "SECURITY_CHANGED"
  | "NO_TESTS_CHANGED"
  | "CORE_SERVICE_CHANGED";

export type RiskFinding = {
  code: RiskFindingCode;
  severity: RiskFindingSeverity;
  points: number;
  message: string;
  metadata?: Record<string, unknown>;
};

export type RiskScoreMetrics = {
  changedFileCount: number;
  productionFileCount: number;
  testFileCount: number;
  totalLineChanges: number;
};

export type RiskAssessment = {
  score: number;
  rawScore: number;
  level: RiskLevel;
  findings: RiskFinding[];
  reasons: string[];
  metrics: RiskScoreMetrics;
};

type FindingInput = {
  code: RiskFindingCode;
  severity: RiskFindingSeverity;
  points: number;
  message: string;
  metadata?: Record<string, unknown>;
};

const maxScore = 100;
const maxMetadataPaths = 10;

function calculateRiskLevel(score: number): RiskLevel {
  if (score >= 80) {
    return RiskLevel.CRITICAL;
  }

  if (score >= 50) {
    return RiskLevel.HIGH;
  }

  if (score >= 25) {
    return RiskLevel.MEDIUM;
  }

  return RiskLevel.LOW;
}

function buildMetrics(fileChanges: ParsedFileChange[]): RiskScoreMetrics {
  return {
    changedFileCount: fileChanges.length,
    productionFileCount: fileChanges.filter((change) => !change.isTestFile)
      .length,
    testFileCount: fileChanges.filter((change) => change.isTestFile).length,
    totalLineChanges: fileChanges.reduce(
      (total, change) => total + change.totalChanges,
      0
    )
  };
}

function pathsFor(
  fileChanges: ParsedFileChange[],
  predicate: (change: ParsedFileChange) => boolean
) {
  return fileChanges
    .filter(predicate)
    .map((change) => change.path)
    .sort();
}

function hasTag(change: ParsedFileChange, tag: RiskTag) {
  return change.riskTags.includes(tag);
}

function createFinding(input: FindingInput): RiskFinding {
  return input;
}

function createTaggedFileFinding(input: {
  fileChanges: ParsedFileChange[];
  tag: RiskTag;
  code: RiskFindingCode;
  severity: RiskFindingSeverity;
  points: number;
  message: string;
}) {
  const paths = pathsFor(input.fileChanges, (change) =>
    hasTag(change, input.tag)
  );

  if (paths.length === 0) {
    return undefined;
  }

  return createFinding({
    code: input.code,
    severity: input.severity,
    points: input.points,
    message: input.message,
    metadata: {
      fileCount: paths.length,
      paths: paths.slice(0, maxMetadataPaths)
    }
  });
}

export function scoreRisk(fileChanges: ParsedFileChange[]): RiskAssessment {
  const metrics = buildMetrics(fileChanges);
  const findings: RiskFinding[] = [];

  if (metrics.changedFileCount > 20) {
    findings.push(
      createFinding({
        code: "CHANGED_FILES_OVER_20",
        severity: RiskFindingSeverity.MEDIUM,
        points: 15,
        message: "More than 20 files were changed.",
        metadata: {
          changedFileCount: metrics.changedFileCount,
          threshold: 20
        }
      })
    );
  }

  if (metrics.totalLineChanges > 1000) {
    findings.push(
      createFinding({
        code: "LINE_CHANGES_OVER_1000",
        severity: RiskFindingSeverity.HIGH,
        points: 25,
        message: "More than 1,000 lines were changed.",
        metadata: {
          totalLineChanges: metrics.totalLineChanges,
          threshold: 1000
        }
      })
    );
  } else if (metrics.totalLineChanges > 500) {
    findings.push(
      createFinding({
        code: "LINE_CHANGES_OVER_500",
        severity: RiskFindingSeverity.MEDIUM,
        points: 15,
        message: "More than 500 lines were changed.",
        metadata: {
          totalLineChanges: metrics.totalLineChanges,
          threshold: 500
        }
      })
    );
  }

  const taggedFindings = [
    createTaggedFileFinding({
      fileChanges,
      tag: "auth",
      code: "AUTH_CHANGED",
      severity: RiskFindingSeverity.HIGH,
      points: 20,
      message: "Auth-sensitive files were changed."
    }),
    createTaggedFileFinding({
      fileChanges,
      tag: "payment",
      code: "PAYMENT_CHANGED",
      severity: RiskFindingSeverity.HIGH,
      points: 25,
      message: "Payment-related files were changed."
    }),
    createTaggedFileFinding({
      fileChanges,
      tag: "migration",
      code: "MIGRATION_CHANGED",
      severity: RiskFindingSeverity.HIGH,
      points: 20,
      message: "Database migration files were changed."
    }),
    createTaggedFileFinding({
      fileChanges,
      tag: "config",
      code: "CONFIG_CHANGED",
      severity: RiskFindingSeverity.MEDIUM,
      points: 15,
      message: "Config or environment files were changed."
    }),
    createTaggedFileFinding({
      fileChanges,
      tag: "dependency",
      code: "DEPENDENCY_CHANGED",
      severity: RiskFindingSeverity.MEDIUM,
      points: 15,
      message: "Package or dependency files were changed."
    }),
    createTaggedFileFinding({
      fileChanges,
      tag: "api-route",
      code: "API_ROUTE_CHANGED",
      severity: RiskFindingSeverity.HIGH,
      points: 20,
      message: "Public API route files were changed."
    }),
    createTaggedFileFinding({
      fileChanges,
      tag: "security",
      code: "SECURITY_CHANGED",
      severity: RiskFindingSeverity.CRITICAL,
      points: 25,
      message: "Security-sensitive code was changed."
    }),
    createTaggedFileFinding({
      fileChanges,
      tag: "core-service",
      code: "CORE_SERVICE_CHANGED",
      severity: RiskFindingSeverity.MEDIUM,
      points: 15,
      message: "Core service files were changed."
    })
  ];

  findings.push(
    ...taggedFindings.filter(
      (finding): finding is RiskFinding => finding !== undefined
    )
  );

  if (metrics.productionFileCount > 0 && metrics.testFileCount === 0) {
    const productionPaths = pathsFor(
      fileChanges,
      (change) => !change.isTestFile
    );

    findings.push(
      createFinding({
        code: "NO_TESTS_CHANGED",
        severity: RiskFindingSeverity.HIGH,
        points: 20,
        message: "No test files were updated for production changes.",
        metadata: {
          productionFileCount: metrics.productionFileCount,
          paths: productionPaths.slice(0, maxMetadataPaths)
        }
      })
    );
  }

  const rawScore = findings.reduce(
    (total, finding) => total + finding.points,
    0
  );
  const score = Math.min(rawScore, maxScore);

  return {
    score,
    rawScore,
    level: calculateRiskLevel(score),
    findings,
    reasons: findings.map((finding) => finding.message),
    metrics
  };
}
