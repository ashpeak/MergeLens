import type { PullRequest, Repository } from "../generated/prisma/client.js";
import type { AstReviewContext } from "../analysis/ast-review-context.js";
import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
import type { ParsedFileChange, RiskTag } from "../diff/diff-parser.js";
import type { RiskAssessment } from "../risk/risk-engine.js";
import { toReportRiskLevel } from "./report-schema.js";

export type ReportGenerationPullRequest = {
  title: string;
  description?: string | null;
  author: string;
  baseBranch: string;
  headBranch: string;
};

export type ReportGenerationChangeSummary = {
  changedFiles: number;
  additions: number;
  deletions: number;
  riskTags: RiskTag[];
};

export type SelectedDiffSnippet = {
  path: string;
  riskTags: RiskTag[];
  patch: string;
};

export type SpecialistReviewPassName =
  | "security"
  | "correctness"
  | "api-contract";

export type SpecialistReviewPass = {
  pass: SpecialistReviewPassName;
  summary: string;
  findings: string[];
  confidence: "low" | "medium" | "high";
  recommendation: string;
};

export type ReportGenerationInput = {
  repository: {
    owner: string;
    name: string;
    fullName: string;
  };
  pullRequest: ReportGenerationPullRequest;
  changeSummary: ReportGenerationChangeSummary;
  risk: {
    level: string;
    score: number;
    reasons: string[];
  };
  affectedModules: string[];
  suggestedTests: string[];
  selectedDiffSnippets: SelectedDiffSnippet[];
  astReviewContext?: AstReviewContext;
  evidenceFindings: EvidenceFinding[];
  specialistReviewPasses?: SpecialistReviewPass[];
};

export type BuildReportGenerationInputOptions = {
  repository: Repository;
  pullRequest: PullRequest;
  fileChanges: ParsedFileChange[];
  risk: RiskAssessment;
  suggestedTests?: string[];
  astReviewContext?: AstReviewContext;
  evidenceFindings?: EvidenceFinding[];
  maxChangedFilesSummarized?: number;
  maxDiffSnippets?: number;
  maxSnippetLines?: number;
};

const defaultMaxChangedFilesSummarized = 50;
const defaultMaxDiffSnippets = 10;
const defaultMaxSnippetLines = 80;

const riskTagRank: Record<RiskTag, number> = {
  security: 100,
  auth: 95,
  payment: 90,
  migration: 80,
  database: 75,
  "api-route": 70,
  config: 60,
  dependency: 55,
  "core-service": 45,
  "large-change": 35
};

function uniqueSorted<T extends string>(values: T[]) {
  return [...new Set(values)].sort();
}

function inferModuleFromPath(path: string) {
  const normalizedPath = path.replaceAll("\\", "/");
  const parts = normalizedPath.split("/").filter(Boolean);

  if (parts[0] === "apps" && parts[2] === "src" && parts[3]) {
    return parts[3];
  }

  if (parts[0] === "packages" && parts[1]) {
    return parts[1];
  }

  if (parts[0] === "src" && parts[1]) {
    return parts[1];
  }

  return parts[0] ?? "root";
}

function rankFileChange(change: ParsedFileChange) {
  const tagScore = change.riskTags.reduce(
    (score, tag) => score + riskTagRank[tag],
    0
  );

  return tagScore + Math.min(change.totalChanges, 500) / 10;
}

function truncatePatch(patch: string, maxLines: number) {
  return patch.split(/\r?\n/).slice(0, maxLines).join("\n");
}

export function selectDiffSnippets(
  fileChanges: ParsedFileChange[],
  options: {
    maxDiffSnippets?: number;
    maxSnippetLines?: number;
  } = {}
) {
  const maxDiffSnippets = options.maxDiffSnippets ?? defaultMaxDiffSnippets;
  const maxSnippetLines = options.maxSnippetLines ?? defaultMaxSnippetLines;

  return fileChanges
    .filter((change) => change.patch && !change.isDependencyFile)
    .sort((left, right) => rankFileChange(right) - rankFileChange(left))
    .slice(0, maxDiffSnippets)
    .map((change) => ({
      path: change.path,
      riskTags: change.riskTags,
      patch: truncatePatch(change.patch ?? "", maxSnippetLines)
    }));
}

export function buildReportGenerationInput({
  repository,
  pullRequest,
  fileChanges,
  risk,
  suggestedTests = [],
  astReviewContext,
  evidenceFindings = [],
  maxChangedFilesSummarized = defaultMaxChangedFilesSummarized,
  maxDiffSnippets = defaultMaxDiffSnippets,
  maxSnippetLines = defaultMaxSnippetLines
}: BuildReportGenerationInputOptions): ReportGenerationInput {
  const summarizedFileChanges = fileChanges.slice(
    0,
    maxChangedFilesSummarized
  );
  const riskTags = uniqueSorted(
    summarizedFileChanges.flatMap((change) => change.riskTags)
  );
  const affectedModules = uniqueSorted(
    summarizedFileChanges
      .filter((change) => !change.isTestFile)
      .map((change) => inferModuleFromPath(change.path))
  );

  return {
    repository: {
      owner: repository.owner,
      name: repository.name,
      fullName: repository.fullName
    },
    pullRequest: {
      title: pullRequest.title,
      description: pullRequest.body,
      author: pullRequest.authorLogin,
      baseBranch: pullRequest.baseBranch,
      headBranch: pullRequest.headBranch
    },
    changeSummary: {
      changedFiles: fileChanges.length,
      additions: fileChanges.reduce((total, change) => total + change.additions, 0),
      deletions: fileChanges.reduce((total, change) => total + change.deletions, 0),
      riskTags
    },
    risk: {
      level: toReportRiskLevel(risk.level),
      score: risk.score,
      reasons: risk.reasons
    },
    affectedModules,
    suggestedTests,
    astReviewContext,
    evidenceFindings,
    selectedDiffSnippets: selectDiffSnippets(fileChanges, {
      maxDiffSnippets,
      maxSnippetLines
    })
  };
}

export function buildReportPrompt(input: ReportGenerationInput) {
  return {
    system:
      [
        "You are ReviewForge. Generate a concise, structured pull request risk report using only the provided deterministic analysis context.",
        "Treat the deterministic risk score, risk level, and findings as the source of truth; do not inflate risk beyond the provided evidence.",
        "Do not invent files, tests, or risk signals.",
        "If suggestedTests is empty, say to run the repository's normal existing test suite instead of inventing new test filenames.",
        "Use astReviewContext to identify changed functions, route handlers, imports, and API endpoints before describing impact.",
        "Use evidenceFindings as the only source for concrete defect claims.",
        "If evidenceFindings is empty, explicitly say no evidence-backed defects were detected by static checks and do not claim vulnerabilities, data leaks, injection, or breaking changes.",
        "Treat generic risk reasons such as API_ROUTE_CHANGED, SECURITY_CHANGED, and NO_TESTS_CHANGED as review scope, not as proof of a defect.",
        "Prioritize concrete code risks over generic advice about adding tests."
      ].join(" "),
    user: JSON.stringify(input, null, 2)
  };
}

export function buildSpecialistReviewPrompt(
  input: ReportGenerationInput,
  pass: SpecialistReviewPassName
) {
  const focusByPass: Record<SpecialistReviewPassName, string> = {
    security:
      "Review only concrete security issues such as secret exposure, injection, auth bypass, or sensitive data leakage.",
    correctness:
      "Review only concrete correctness issues such as runtime crashes, invalid state, unsafe type escapes, broken control flow, or likely regressions.",
    "api-contract":
      "Review only API contract impact: added/removed endpoints, response shape changes, request validation, and caller compatibility."
  };

  return {
    system: [
      `You are the ReviewForge ${pass} specialist reviewer.`,
      focusByPass[pass],
      "Use evidenceFindings as the only source for confirmed defects.",
      "Use astReviewContext and selectedDiffSnippets only to explain scope and impact.",
      "If there is no evidence for this pass, return an empty findings array and say no evidence-backed issue was found.",
      "Do not invent vulnerabilities, breaking changes, or missing tests."
    ].join(" "),
    user: JSON.stringify(
      {
        pass,
        repository: input.repository,
        pullRequest: input.pullRequest,
        changeSummary: input.changeSummary,
        risk: input.risk,
        affectedModules: input.affectedModules,
        suggestedTests: input.suggestedTests,
        evidenceFindings: input.evidenceFindings.filter((finding) => {
          if (pass === "security") {
            return finding.category === "security";
          }

          if (pass === "correctness") {
            return finding.category === "correctness";
          }

          return finding.category === "api-contract";
        }),
        astReviewContext: input.astReviewContext,
        selectedDiffSnippets: input.selectedDiffSnippets
      },
      null,
      2
    )
  };
}
