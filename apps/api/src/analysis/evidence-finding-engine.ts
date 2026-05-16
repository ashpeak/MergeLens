import type { ParsedFileChange } from "../diff/diff-parser.js";
import type { AstReviewContext } from "./ast-review-context.js";

export type EvidenceFindingSeverity = "critical" | "high" | "medium" | "low";

export type EvidenceFindingCategory =
  | "security"
  | "correctness"
  | "api-contract"
  | "testing";

export type EvidenceFinding = {
  code:
    | "SECRET_EXPOSURE"
    | "SQL_INJECTION"
    | "API_RESPONSE_CONTRACT_CHANGE"
    | "NULL_STATE_ASSIGNMENT"
    | "UNSAFE_ANY_ESCAPE";
  severity: EvidenceFindingSeverity;
  category: EvidenceFindingCategory;
  title: string;
  description: string;
  path: string;
  line: number;
  evidence: string;
  recommendation: string;
  confidence: number;
};

type AddedLine = {
  path: string;
  line: number;
  text: string;
};

const maxFindings = 20;

function extractAddedLines(change: ParsedFileChange): AddedLine[] {
  if (!change.patch) {
    return [];
  }

  const lines: AddedLine[] = [];
  let newLine = 0;

  for (const patchLine of change.patch.split(/\r?\n/)) {
    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(patchLine);

    if (hunkMatch?.[1]) {
      newLine = Number(hunkMatch[1]);
      continue;
    }

    if (patchLine.startsWith("+++")) {
      continue;
    }

    if (patchLine.startsWith("+")) {
      lines.push({
        path: change.path,
        line: newLine,
        text: patchLine.slice(1)
      });
      newLine += 1;
      continue;
    }

    if (patchLine.startsWith("-")) {
      continue;
    }

    if (newLine > 0) {
      newLine += 1;
    }
  }

  return lines;
}

function extractRemovedLines(change: ParsedFileChange) {
  if (!change.patch) {
    return [];
  }

  return change.patch
    .split(/\r?\n/)
    .filter((line) => line.startsWith("-") && !line.startsWith("---"))
    .map((line) => line.slice(1));
}

function evidence(line: AddedLine) {
  return line.text.trim().replace(/\s+/g, " ");
}

function findAstEndpointForLine(
  astReviewContext: AstReviewContext | undefined,
  path: string,
  line: number
) {
  const fileContext = astReviewContext?.files.find((file) => file.path === path);

  if (!fileContext) {
    return undefined;
  }

  return fileContext.apiEndpoints
    .filter((endpoint) => endpoint.startLine <= line)
    .sort((left, right) => right.startLine - left.startLine)[0];
}

function createFinding(input: EvidenceFinding): EvidenceFinding {
  return input;
}

function detectSecretExposure(
  change: ParsedFileChange,
  addedLines: AddedLine[],
  astReviewContext?: AstReviewContext
) {
  const findings: EvidenceFinding[] = [];

  for (const line of addedLines) {
    const text = line.text;
    const endpoint = findAstEndpointForLine(astReviewContext, change.path, line.line);

    if (/\b(process\.env|import\.meta\.env)\b/.test(text)) {
      const isInResponseExpression =
        /\b(res|reply|response)\.(json|send)\b/.test(change.patch ?? text);

      if (isInResponseExpression || endpoint) {
        findings.push(
          createFinding({
            code: "SECRET_EXPOSURE",
            severity: "critical",
            category: "security",
            title: "Endpoint exposes environment values",
            description: endpoint
              ? `${endpoint.method} ${endpoint.route} appears to include environment values in a response.`
              : "Changed code appears to include environment values in a response or returned object.",
            path: change.path,
            line: line.line,
            evidence: evidence(line),
            recommendation:
              "Do not return environment objects or secrets from request handlers. Return an explicit allowlist of non-sensitive fields.",
            confidence: isInResponseExpression ? 0.95 : 0.8
          })
        );
      }
    }

    if (/\b(postgresql|mysql|mongodb|redis):\/\/[^@\s]+:[^@\s]+@/i.test(text)) {
      findings.push(
        createFinding({
          code: "SECRET_EXPOSURE",
          severity: "critical",
          category: "security",
          title: "Hardcoded credential-bearing connection string",
          description:
            "Changed code contains a connection string with embedded credentials.",
          path: change.path,
          line: line.line,
          evidence: evidence(line),
          recommendation:
            "Move credentials to secret storage and never return or commit credential-bearing URLs.",
          confidence: 0.98
        })
      );
    }
  }

  return findings;
}

function detectSqlInjection(change: ParsedFileChange, addedLines: AddedLine[]) {
  const findings: EvidenceFinding[] = [];
  const addedText = addedLines.map((line) => line.text).join("\n");
  const hasSqlStatement =
    /\b(select|insert|update|delete)\b[\s\S]{0,200}\b(from|into|set|where)\b/i.test(
      addedText
    );
  const hasInterpolation = /`[^`]*(select|insert|update|delete)[^`]*\$\{[^}]+}/i.test(
    addedText
  );
  const hasConcatenatedRequestInput =
    /\b(select|insert|update|delete)\b[\s\S]{0,200}['"`]\s*\+\s*(req|request|query|params|body|q)\b/i.test(
      addedText
    );

  if (!hasSqlStatement || (!hasInterpolation && !hasConcatenatedRequestInput)) {
    return findings;
  }

  const line =
    addedLines.find((candidate) => /\b(select|insert|update|delete)\b/i.test(candidate.text)) ??
    addedLines[0];

  if (!line) {
    return findings;
  }

  findings.push(
    createFinding({
      code: "SQL_INJECTION",
      severity: "critical",
      category: "security",
      title: "SQL query is built from interpolated input",
      description:
        "Changed code appears to construct SQL by interpolating request-controlled input.",
      path: change.path,
      line: line.line,
      evidence: evidence(line),
      recommendation:
        "Use parameterized queries or a safe data-access API instead of interpolating request input into SQL.",
      confidence: 0.92
    })
  );

  return findings;
}

function detectApiResponseContractChange(change: ParsedFileChange) {
  if (!change.riskTags.includes("api-route")) {
    return [];
  }

  const removedLines = extractRemovedLines(change);
  const addedLines = extractAddedLines(change);
  const removedJsonResponse = removedLines.find((line) =>
    /\breturn\s+.*\.(json|send)\s*\(/.test(line)
  );
  const addedJsonObject = addedLines.find((line) =>
    /\breturn\s+.*\.(json|send)\s*\(\s*\{/.test(line.text)
  );

  if (!removedJsonResponse || !addedJsonObject) {
    return [];
  }

  return [
    createFinding({
      code: "API_RESPONSE_CONTRACT_CHANGE",
      severity: "high",
      category: "api-contract",
      title: "API response shape changed",
      description:
        "Changed code replaces an existing JSON response with a new object shape, which can break clients expecting the old contract.",
      path: change.path,
      line: addedJsonObject.line,
      evidence: evidence(addedJsonObject),
      recommendation:
        "Confirm all callers are updated or keep the existing response shape and add fields compatibly.",
      confidence: 0.82
    })
  ];
}

function detectReactStateNullAssignment(change: ParsedFileChange, addedLines: AddedLine[]) {
  if (!/\.[jt]sx$/i.test(change.path)) {
    return [];
  }

  return addedLines
    .filter((line) => /\bset[A-Z][A-Za-z0-9_]*\s*\(\s*null\s+as\s+any\s*\)/.test(line.text))
    .map((line) =>
      createFinding({
        code: "NULL_STATE_ASSIGNMENT",
        severity: "high",
        category: "correctness",
        title: "State setter assigns null through an any cast",
        description:
          "Changed React code assigns null through an any cast, which can crash render paths that expect the original state shape.",
        path: change.path,
        line: line.line,
        evidence: evidence(line),
        recommendation:
          "Keep state values within their declared type and reset to a valid empty value instead of bypassing type checks.",
        confidence: 0.9
      })
    );
}

function detectUnsafeAnyEscape(change: ParsedFileChange, addedLines: AddedLine[]) {
  return addedLines
    .filter((line) => /\bas\s+any\b/.test(line.text))
    .filter((line) => !/\bset[A-Z][A-Za-z0-9_]*\s*\(\s*null\s+as\s+any\s*\)/.test(line.text))
    .map((line) =>
      createFinding({
        code: "UNSAFE_ANY_ESCAPE",
        severity: "medium",
        category: "correctness",
        title: "Type safety bypass added",
        description:
          "Changed code adds an any cast, which can hide type errors from review and CI.",
        path: change.path,
        line: line.line,
        evidence: evidence(line),
        recommendation:
          "Replace the any cast with a precise type or validate/narrow the value before use.",
        confidence: 0.7
      })
    );
}

function findingKey(finding: EvidenceFinding) {
  return [finding.code, finding.path, finding.line, finding.evidence].join("|");
}

export function buildEvidenceFindings(input: {
  fileChanges: ParsedFileChange[];
  astReviewContext?: AstReviewContext;
}) {
  const findings: EvidenceFinding[] = [];

  for (const change of input.fileChanges) {
    const addedLines = extractAddedLines(change);

    findings.push(
      ...detectSecretExposure(change, addedLines, input.astReviewContext),
      ...detectSqlInjection(change, addedLines),
      ...detectApiResponseContractChange(change),
      ...detectReactStateNullAssignment(change, addedLines),
      ...detectUnsafeAnyEscape(change, addedLines)
    );
  }

  const seen = new Set<string>();

  return findings
    .filter((finding) => {
      const key = findingKey(finding);

      if (seen.has(key)) {
        return false;
      }

      seen.add(key);
      return true;
    })
    .sort((left, right) => right.confidence - left.confidence)
    .slice(0, maxFindings);
}
