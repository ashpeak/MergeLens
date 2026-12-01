import { createHash } from "node:crypto";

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
    | "UNSAFE_ANY_ESCAPE"
    | "UNSAFE_REDIRECT"
    | "PERMISSIVE_CORS"
    | "MISSING_AWAIT"
    | "AI_LINE_VALIDATED_ISSUE";
  severity: EvidenceFindingSeverity;
  category: EvidenceFindingCategory;
  title: string;
  description: string;
  impact: string;
  path: string;
  line: number;
  evidence: string;
  recommendation: string;
  suggestedPatch?: string;
  reviewInstructions?: string[];
  agentPrompt: string;
  fingerprint: string;
  confidence: number;
  /** Line-validated AI findings are not proof of the underlying bug. */
  source?: "deterministic" | "ai-line-validated";
};

type AddedLine = {
  path: string;
  line: number;
  text: string;
};

const maxFindings = 20;
const findingSeverityRank: Record<EvidenceFindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
};

type EvidenceFindingDraft = Omit<
  EvidenceFinding,
  "agentPrompt" | "fingerprint"
>;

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

function normalizeFingerprintPart(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function buildFindingFingerprint(finding: EvidenceFindingDraft) {
  // Stable across simple line shifts and safe to copy into a strict GitHub
  // slash command. Raw evidence may contain whitespace, secret material and
  // shell punctuation: never put it in a user-visible fingerprint.
  const canonical = [
    finding.code,
    normalizeFingerprintPart(finding.path),
    normalizeFingerprintPart(finding.evidence)
  ].join("\u0000");
  return "mld_" + createHash("sha256").update(canonical).digest("hex");
}

function buildAgentPrompt(finding: EvidenceFindingDraft) {
  return [
    "Fix this MergeLens PR finding.",
    "",
    `File: ${finding.path}`,
    `Line: ${finding.line}`,
    `Severity: ${finding.severity}`,
    `Category: ${finding.category}`,
    `Issue: ${finding.title}`,
    "",
    "Problem:",
    finding.description,
    "",
    "Impact:",
    finding.impact,
    "",
    "Evidence:",
    finding.evidence,
    "",
    "Required fix:",
    finding.recommendation,
    ...(finding.reviewInstructions?.length
      ? [
          "",
          "Repository review instructions for this path:",
          ...finding.reviewInstructions.map((instruction) => `- ${instruction}`)
        ]
      : []),
    "",
    "Keep the fix scoped to this issue. Preserve existing behavior except where the finding requires a behavior change, and add or update focused tests when the fix changes runtime behavior."
  ].join("\n");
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

function createFinding(input: EvidenceFindingDraft): EvidenceFinding {
  return {
    ...input,
    agentPrompt: buildAgentPrompt(input),
    fingerprint: buildFindingFingerprint(input)
  };
}

function detectSecretExposure(
  change: ParsedFileChange,
  addedLines: AddedLine[],
  astReviewContext?: AstReviewContext
) {
  const findings: EvidenceFinding[] = [];

  for (const [index, line] of addedLines.entries()) {
    const text = line.text;
    const endpoint = findAstEndpointForLine(astReviewContext, change.path, line.line);

    if (/\b(process\.env|import\.meta\.env)\b/.test(text)) {
      const directResponse = /\b(?:res|reply|response)\.(?:json|send)\s*\(\s*(?:process\.env|import\.meta\.env)\b/.test(text);
      const windowStart = Math.max(0, index - 8);
      const responseWindow = addedLines.slice(windowStart, index + 1);
      let priorResponseStart = -1;
      for (let offset = 0; offset < responseWindow.length; offset += 1) {
        if (/\b(?:res|reply|response)\.(?:json|send)\s*\(\s*\{/.test(responseWindow[offset]?.text ?? "")) {
          priorResponseStart = offset;
        }
      }
      const precedingResponseLines = priorResponseStart < 0
        ? []
        : addedLines.slice(windowStart + priorResponseStart, index);
      const insideUnclosedResponseObject = priorResponseStart >= 0 &&
        !precedingResponseLines.some((candidate) => /\}\s*\)\s*;?/.test(candidate.text));

      // A keyword in one added line plus an unrelated res.json elsewhere in
      // the patch is NOT evidence of a leak. Require the env expression to
      // appear directly in a response object or response argument.
      if (directResponse || insideUnclosedResponseObject) {
        findings.push(
          createFinding({
            code: "SECRET_EXPOSURE",
            severity: "critical",
            category: "security",
            title: "Endpoint exposes environment values",
            description: endpoint
              ? `${endpoint.method} ${endpoint.route} appears to include environment values in a response.`
              : "Changed code appears to include environment values in a response or returned object.",
            impact:
              "Environment values can include credentials, tokens, internal URLs, or deployment metadata that should not be exposed to API callers.",
            path: change.path,
            line: line.line,
            evidence: evidence(line),
            recommendation:
              "Do not return environment objects or secrets from request handlers. Return an explicit allowlist of non-sensitive fields.",
            confidence: directResponse ? 0.95 : 0.88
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
          impact:
            "Committed credentials can be copied from git history and may grant direct access to backing services until rotated.",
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
  const requestInputPattern = /\b(?:req|request)\.(?:query|params|body|headers)\b/;
  const requestDerivedVariables = new Set<string>();
  for (const line of addedLines) {
    const directAssignment = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:req|request)\.(?:query|params|body|headers)\b/.exec(line.text);
    if (directAssignment?.[1]) requestDerivedVariables.add(directAssignment[1]);
    const destructuring = /\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:req|request)\.(?:query|params|body|headers)\b/.exec(line.text);
    if (destructuring?.[1]) {
      for (const item of destructuring[1].split(",")) {
        const name = item.trim().split(":").pop()?.trim();
        if (name && /^[A-Za-z_$][\w$]*$/.test(name)) requestDerivedVariables.add(name);
      }
    }
  }
  const isRequestDerivedExpression = (expression: string) =>
    requestInputPattern.test(expression) ||
    [...requestDerivedVariables].some((name) =>
      new RegExp("(^|\\W)" + name.replace(/[$]/g, "\\$") + "(\\W|$)").test(expression)
    );
  const hasSqlStatement =
    /\b(select|insert|update|delete)\b[\s\S]{0,200}\b(from|into|set|where)\b/i.test(
      addedText
    );
  // Interpolating a trusted constant does not alone establish SQL injection.
  const hasInterpolation =
    /`[^`]*(select|insert|update|delete)[^`]*\$\{[^}]+}/i.test(addedText) &&
    [...addedText.matchAll(/\$\{([^}]+)\}/g)].some((match) =>
      isRequestDerivedExpression(match[1] ?? "")
    );
  const hasConcatenatedRequestInput =
    /\b(select|insert|update|delete)\b[\s\S]{0,200}['"`]\s*\+\s*(?:req|request)\.(?:query|params|body|headers)\b/i.test(addedText) ||
    [...requestDerivedVariables].some((name) =>
      new RegExp("['\\x22`]\\s*\\+\\s*" + name.replace(/[$]/g, "\\$") + "\\b").test(addedText)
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
      impact:
        "Request-controlled SQL can allow data disclosure, data modification, or authentication bypass depending on the query and database permissions.",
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
      impact:
        "Existing clients, tests, or downstream services may fail if they still parse the previous response shape.",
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
        impact:
          "Render code and effects typed for the original state shape can throw at runtime once the state is forced to null.",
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
        impact:
          "The cast removes TypeScript's protection at the changed boundary and can let invalid values flow into runtime code.",
        path: change.path,
        line: line.line,
        evidence: evidence(line),
        recommendation:
          "Replace the any cast with a precise type or validate/narrow the value before use.",
        confidence: 0.7
      })
    );
}

function detectUnsafeRedirect(change: ParsedFileChange, addedLines: AddedLine[]) {
  const redirectSourcePattern =
    /\b(req|request)\.(query|body|params)\b|new\s+URLSearchParams\b|searchParams\.get\s*\(/;

  return addedLines
    .filter((line) => /\b(res|reply|response)\.redirect\s*\(/.test(line.text))
    .filter((line) => redirectSourcePattern.test(line.text))
    .map((line) =>
      createFinding({
        code: "UNSAFE_REDIRECT",
        severity: "high",
        category: "security",
        title: "Redirect target uses request-controlled input",
        description:
          "Changed code redirects to a URL read from request-controlled input without an allowlist.",
        impact:
          "Open redirects can be used in phishing flows and can bypass redirect URI assumptions in auth-related code.",
        path: change.path,
        line: line.line,
        evidence: evidence(line),
        recommendation:
          "Validate redirect targets against an allowlist or convert untrusted targets to safe relative paths before redirecting.",
        confidence: 0.86
      })
    );
}

function detectPermissiveCors(change: ParsedFileChange, addedLines: AddedLine[]) {
  return addedLines
    .filter(
      (line) =>
        /\bcors\s*\(\s*\)/.test(line.text) ||
        /\borigin\s*:\s*["']\*["']/.test(line.text)
    )
    .map((line) =>
      createFinding({
        code: "PERMISSIVE_CORS",
        severity: "medium",
        category: "security",
        title: "CORS policy allows every origin",
        description:
          "Changed code appears to allow cross-origin requests from any origin.",
        impact:
          "A wildcard CORS policy can expose authenticated browser endpoints to unintended web origins when credentials or sensitive APIs are involved.",
        path: change.path,
        line: line.line,
        evidence: evidence(line),
        recommendation:
          "Restrict CORS origins to known application domains and keep credentialed endpoints off wildcard policies.",
        confidence: 0.78
      })
    );
}

function detectMissingAwait(change: ParsedFileChange, addedLines: AddedLine[]) {
  if (!/\.[cm]?[jt]sx?$/i.test(change.path)) {
    return [];
  }

  return addedLines
    .filter((line) =>
      /^\s*(?:[A-Za-z_$][\w$]*\.)*(create|update|delete|save|fetch|query|execute|mutate)[A-Za-z0-9_]*\s*\([^)]*\)\s*;/.test(
        line.text
      )
    )
    .filter((line) => !/\b(await|return|void)\b/.test(line.text))
    .map((line) =>
      createFinding({
        code: "MISSING_AWAIT",
        severity: "medium",
        category: "correctness",
        title: "Async-looking side effect is not awaited",
        description:
          "Changed code calls a behavior-sensitive async-looking operation without awaiting or returning it.",
        impact:
          "The request or job may report success before the operation finishes, and failures can become unhandled rejections.",
        path: change.path,
        line: line.line,
        evidence: evidence(line),
        recommendation:
          "Await or return the promise, or explicitly mark it with void and local error handling if it is intentionally fire-and-forget.",
        // This is a heuristic only: we have not proved the operation returns
        // a Promise or that the enclosing function is async. Never generate
        // an executable one-line autofix from this signal.
        confidence: 0.68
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
      ...detectUnsafeAnyEscape(change, addedLines),
      ...detectUnsafeRedirect(change, addedLines),
      ...detectPermissiveCors(change, addedLines),
      ...detectMissingAwait(change, addedLines)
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
    // Never discard a critical issue just because many lower-severity
    // heuristic hits received slightly higher confidence values.
    .sort((left, right) =>
      findingSeverityRank[right.severity] - findingSeverityRank[left.severity] ||
      right.confidence - left.confidence
    )
    .slice(0, maxFindings);
}
