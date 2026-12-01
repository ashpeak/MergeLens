import { RiskFindingSeverity, RiskLevel } from "../generated/prisma/enums.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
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
  | "SECRET_EXPOSURE_RISK"
  | "SQL_INJECTION_RISK"
  | "API_RESPONSE_CONTRACT_CHANGED"
  | "EVIDENCE_FINDING_CRITICAL"
  | "EVIDENCE_FINDING_HIGH"
  | "EVIDENCE_FINDING_MEDIUM"
  | "EVIDENCE_FINDING_LOW"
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

export type ScoreRiskOptions = {
  evidenceFindings?: EvidenceFinding[];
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
    points: Math.round(input.points * (1 + Math.log2(paths.length))),
    message: input.message,
    metadata: {
      fileCount: paths.length,
      paths: paths.slice(0, maxMetadataPaths)
    }
  });
}

function createApiRouteFinding(fileChanges: ParsedFileChange[]) {
  const apiRouteChanges = fileChanges.filter((change) =>
    hasTag(change, "api-route")
  );

  if (apiRouteChanges.length === 0) {
    return undefined;
  }

  const hasSensitiveApiRouteChange = apiRouteChanges.some((change) =>
    change.riskTags.some((tag) => ["auth", "payment", "security"].includes(tag))
  );
  const hasLargeApiRouteChange = apiRouteChanges.some(
    (change) => change.totalChanges >= 100
  );
  const points =
    hasSensitiveApiRouteChange || hasLargeApiRouteChange
      ? 10
      : apiRouteChanges.length > 1
        ? 9
        : 8;

  return createFinding({
    code: "API_ROUTE_CHANGED",
    severity: RiskFindingSeverity.MEDIUM,
    points,
    message: "Public API route files were changed.",
    metadata: {
      fileCount: apiRouteChanges.length,
      paths: apiRouteChanges
        .map((change) => change.path)
        .sort()
        .slice(0, maxMetadataPaths),
      calibrated: true
    }
  });
}

function getAddedPatchText(change: ParsedFileChange) {
  return (
    change.patch
      ?.split(/\r?\n/)
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .join("\n") ?? ""
  );
}

function getChangedPatchText(change: ParsedFileChange) {
  return change.patch ?? "";
}

function hasAnyHighImpactTag(change: ParsedFileChange) {
  return change.riskTags.some((tag) =>
    ["auth", "payment", "api-route", "migration", "security", "core-service"].includes(
      tag
    )
  );
}

function findSecretExposurePaths(fileChanges: ParsedFileChange[]) {
  return pathsFor(fileChanges, (change) => {
    const addedPatch = getAddedPatchText(change);
    const exposesEnvironment = /\b(process\.env|import\.meta\.env)\b/.test(
      addedPatch
    );
    const hardcodedCredential =
      /\b(password|passwd|pwd|secret|token|private[_-]?key|api[_-]?key)\b\s*[:=]/i.test(
        addedPatch
      ) ||
      /\b(postgresql|mysql|mongodb|redis):\/\/[^@\s]+:[^@\s]+@/i.test(
        addedPatch
      );
    const responseExposure =
      /\b(res|reply|response)\.(json|send)\s*\(/i.test(addedPatch) &&
      exposesEnvironment;

    return responseExposure || hardcodedCredential;
  });
}

function findSqlInjectionPaths(fileChanges: ParsedFileChange[]) {
  return pathsFor(fileChanges, (change) => {
    const addedPatch = getAddedPatchText(change);
    const sqlStatement =
      /\b(select|insert|update|delete)\b[\s\S]*\b(from|into|set|where)\b/i.test(
        addedPatch
      );
    const interpolatedInput =
      /\$\{[^}]+\}/.test(addedPatch) ||
      /['"`]\s*\+\s*(req|request|query|params|body|q)\b/i.test(addedPatch);
    const explicitSqlInjection = /sql injection/i.test(addedPatch);

    return sqlStatement && (interpolatedInput || explicitSqlInjection);
  });
}

function findApiResponseContractChangePaths(fileChanges: ParsedFileChange[]) {
  return pathsFor(fileChanges, (change) => {
    if (!hasTag(change, "api-route")) {
      return false;
    }

    const patch = getChangedPatchText(change);
    const removedJsonResponse =
      /^-\s*return\s+.*\.(json|send)\s*\(/im.test(patch);
    const addedJsonObjectResponse =
      /^\+\s*return\s+.*\.(json|send)\s*\(\s*\{/im.test(patch);
    const explicitBreakingChange = /breaking change/i.test(patch);

    return explicitBreakingChange || (removedJsonResponse && addedJsonObjectResponse);
  });
}

function calculateMissingTestPoints(input: {
  behaviorSensitiveProductionPaths: string[];
  fileChanges: ParsedFileChange[];
  metrics: RiskScoreMetrics;
}) {
  const sensitiveBehaviorChange = input.fileChanges.some(
    (change) =>
      !change.isTestFile &&
      change.riskTags.some((tag) =>
        ["auth", "payment", "security", "migration"].includes(tag)
      )
  );

  if (sensitiveBehaviorChange) {
    return 10;
  }

  if (
    input.behaviorSensitiveProductionPaths.length >= 3 ||
    input.metrics.totalLineChanges >= 150
  ) {
    return 8;
  }

  if (
    input.behaviorSensitiveProductionPaths.length >= 2 ||
    input.metrics.totalLineChanges >= 50
  ) {
    return 6;
  }

  return 4;
}

function evidenceSeverityToPrismaSeverity(severity: EvidenceFinding["severity"]) {
  switch (severity) {
    case "critical":
      return RiskFindingSeverity.CRITICAL;
    case "high":
      return RiskFindingSeverity.HIGH;
    case "medium":
      return RiskFindingSeverity.MEDIUM;
    case "low":
      return RiskFindingSeverity.LOW;
  }
}

function evidenceFindingCodeForSeverity(
  severity: EvidenceFinding["severity"]
): RiskFindingCode {
  switch (severity) {
    case "critical":
      return "EVIDENCE_FINDING_CRITICAL";
    case "high":
      return "EVIDENCE_FINDING_HIGH";
    case "medium":
      return "EVIDENCE_FINDING_MEDIUM";
    case "low":
      return "EVIDENCE_FINDING_LOW";
  }
}

function baseEvidencePoints(severity: EvidenceFinding["severity"]) {
  switch (severity) {
    case "critical":
      return 35;
    case "high":
      return 30;
    case "medium":
      return 10;
    case "low":
      return 4;
  }
}

function createEvidenceRiskFindings(evidenceFindings: EvidenceFinding[] = []) {
  const findingsBySeverity = new Map<
    EvidenceFinding["severity"],
    EvidenceFinding[]
  >();

  for (const finding of evidenceFindings) {
    const findings = findingsBySeverity.get(finding.severity) ?? [];

    findings.push(finding);
    findingsBySeverity.set(finding.severity, findings);
  }

  return [...findingsBySeverity.entries()]
    .sort(
      ([leftSeverity], [rightSeverity]) =>
        baseEvidencePoints(rightSeverity) - baseEvidencePoints(leftSeverity)
    )
    .map(([severity, findings]) =>
      createFinding({
        code: evidenceFindingCodeForSeverity(severity),
        severity: evidenceSeverityToPrismaSeverity(severity),
        points: Math.round(
          baseEvidencePoints(severity) * (1 + Math.log2(findings.length))
        ),
        message: `${findings.length} ${severity} evidence-backed code finding${findings.length === 1 ? "" : "s"} detected.`,
        metadata: {
          findingCount: findings.length,
          findings: findings.slice(0, maxMetadataPaths).map((finding) => ({
            code: finding.code,
            category: finding.category,
            title: finding.title,
            path: finding.path,
            line: finding.line,
            confidence: finding.confidence,
            fingerprint: finding.fingerprint
          }))
        }
      })
    );
}

export function scoreRisk(
  fileChanges: ParsedFileChange[],
  options: ScoreRiskOptions = {}
): RiskAssessment {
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
    createApiRouteFinding(fileChanges),
    createTaggedFileFinding({
      fileChanges,
      tag: "security",
      code: "SECURITY_CHANGED",
      severity: RiskFindingSeverity.HIGH,
      points: 20,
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

  const secretExposurePaths = findSecretExposurePaths(fileChanges);

  if (secretExposurePaths.length > 0) {
    findings.push(
      createFinding({
        code: "SECRET_EXPOSURE_RISK",
        severity: RiskFindingSeverity.CRITICAL,
        points: 35,
        message:
          "Changed code appears to expose environment values or hardcoded credentials.",
        metadata: {
          fileCount: secretExposurePaths.length,
          paths: secretExposurePaths.slice(0, maxMetadataPaths)
        }
      })
    );
  }

  const sqlInjectionPaths = findSqlInjectionPaths(fileChanges);

  if (sqlInjectionPaths.length > 0) {
    findings.push(
      createFinding({
        code: "SQL_INJECTION_RISK",
        severity: RiskFindingSeverity.CRITICAL,
        points: 35,
        message:
          "Changed code appears to build SQL with interpolated user input.",
        metadata: {
          fileCount: sqlInjectionPaths.length,
          paths: sqlInjectionPaths.slice(0, maxMetadataPaths)
        }
      })
    );
  }

  const apiResponseContractChangePaths =
    findApiResponseContractChangePaths(fileChanges);

  if (apiResponseContractChangePaths.length > 0) {
    findings.push(
      createFinding({
        code: "API_RESPONSE_CONTRACT_CHANGED",
        severity: RiskFindingSeverity.HIGH,
        points: 18,
        message:
          "API response shape appears to have changed and may break clients.",
        metadata: {
          fileCount: apiResponseContractChangePaths.length,
          paths: apiResponseContractChangePaths.slice(0, maxMetadataPaths)
        }
      })
    );
  }

  if (metrics.productionFileCount > 0 && metrics.testFileCount === 0) {
    const productionPaths = pathsFor(
      fileChanges,
      (change) => !change.isTestFile
    );
    const behaviorSensitiveProductionPaths = pathsFor(
      fileChanges,
      (change) =>
        !change.isTestFile &&
        !change.isDependencyFile &&
        !change.isConfigFile &&
        (change.totalChanges >= 25 || hasAnyHighImpactTag(change))
    );

    if (behaviorSensitiveProductionPaths.length > 0) {
      const points = calculateMissingTestPoints({
        behaviorSensitiveProductionPaths,
        fileChanges,
        metrics
      });

      findings.push(
        createFinding({
          code: "NO_TESTS_CHANGED",
          severity: RiskFindingSeverity.MEDIUM,
          points,
          message:
            "No test files were updated for behavior-sensitive production changes.",
          metadata: {
            productionFileCount: metrics.productionFileCount,
            paths: behaviorSensitiveProductionPaths.slice(0, maxMetadataPaths),
            reviewedProductionPaths: productionPaths.slice(0, maxMetadataPaths),
            calibrated: true
          }
        })
      );
    }
  }

  findings.push(...createEvidenceRiskFindings(options.evidenceFindings));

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
