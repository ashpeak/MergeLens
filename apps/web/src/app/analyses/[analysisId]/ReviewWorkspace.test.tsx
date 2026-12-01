import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { DashboardAnalysisDetailDto } from "@mergelens/shared";
import { ReviewWorkspace } from "./ReviewWorkspace";

const analysis: DashboardAnalysisDetailDto = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  pullRequestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  repositoryFullName: "team/repo",
  pullRequestNumber: 24,
  pullRequestTitle: "Fix <script> parsing",
  authorLogin: "reviewer",
  status: "COMMENT_FAILED",
  headSha: "abc123abc123abc123",
  baseSha: "def456def456def456",
  githubCommentId: null,
  riskScore: 70,
  riskLevel: "HIGH",
  completedAt: "2026-10-25T12:00:00.000Z",
  createdAt: "2026-10-25T11:00:00.000Z",
  startedAt: "2026-10-25T11:30:00.000Z",
  failedAt: null,
  errorMessage: "DB-secret-should-not-be-rendered",
  reportJson: {},
  report: {
    summary: "Changes to parsing paths.",
    riskLevel: "High",
    mainRisks: ["Untrusted data processing"],
    affectedModules: ["parser"],
    suggestedTests: ["guess.test.ts"],
    reviewerChecklist: ["Inspect parser boundary"],
    possibleBreakingChanges: [],
    suggestedImprovements: ["Add validation"],
    finalRecommendation: "Review the exact diff."
  },
  fileChanges: [{
    id: "f1", path: "src/parser.ts", previousPath: null, status: "MODIFIED",
    additions: 3, deletions: 1, totalChanges: 4, isTestFile: false,
    isConfigFile: false, isMigrationFile: false, isDependencyFile: false, riskTags: ["api-route"]
  }],
  riskFindings: [{ id: "r1", code: "API_ROUTE", severity: "HIGH", message: "Route changed", metadata: null }],
  reviewFindings: [{
    id: "rv1", code: "CHECK_UNSAFE_PARSE", severity: "HIGH", category: "correctness",
    title: "Review path parsing", description: "Input may skip validation.",
    impact: "Unexpected inputs can fail.", path: "src/parser.ts", line: 42,
    evidence: "return <script>eval(input)</script>;",
    recommendation: "Validate the input shape.", suggestedPatch: null,
    agentPrompt: "Inspect line 42", fingerprint: "abc", confidence: 0.88, source: "ai-line-validated"
  }],
  testRecommendations: [
    { id: "known1", testPath: "src/parser.test.ts", reason: "Discovered in checkout", confidence: "existing file" },
    { id: "guess1", testPath: "src/guess.test.ts", reason: "File existence not verified", confidence: "unverified" }
  ],
  reviewCoverage: {
    selectedFiles: 4, filesWithPatch: 3, filesWithoutPatch: 1,
    modelDiffSnippets: 2, specialistPassesCompleted: 2, aiFallback: false, partial: true
  }
};

describe("analysis review workspace rendering", () => {
  it("shows code evidence escaped, source qualification, coverage and test provenance", () => {
    const html = renderToStaticMarkup(createElement(ReviewWorkspace, {
      analysis, backHref: "/", backLabel: "Dashboard"
    }));
    expect(html).toContain("AI · changed-line matched");
    expect(html).toContain("not proof of an exploitable");
    expect(html).toContain("88%");
    expect(html).toContain("src/parser.ts");
    expect(html).toContain("Line 42");
    expect(html).not.toContain("Review handoff prompt");
    expect(html).not.toContain("Inspect line 42");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("Coverage is partial");
    expect(html).toContain("Files without patches");
    expect(html).toContain("AI diff snippets supplied");
    expect(html).toContain("File discovered");
    expect(html).toContain("Not verified");
    expect(html).toContain("publishing the GitHub comment failed");
    expect(html).toContain("https://github.com/team/repo/pull/24");
    expect(html).not.toContain("DB-secret-should-not-be-rendered");
  });

  it("does not claim exhaustive verification when coverage, findings or report are absent", () => {
    const html = renderToStaticMarkup(createElement(ReviewWorkspace, {
      analysis: {
        ...analysis, reviewCoverage: null, reviewFindings: [],
        riskFindings: [], testRecommendations: [], report: null, status: "RUNNING",
        errorMessage: null, githubCommentId: null, riskScore: null, riskLevel: null
      },
      backHref: "/demo", backLabel: "Demo dashboard"
    }));
    expect(html).toContain("Coverage telemetry is unavailable");
    expect(html).toContain("No stored code findings");
    expect(html).toContain("does not prove the PR is defect-free");
    expect(html).toContain("No structured report yet");
    expect(html).toContain("in progress");
    expect(html).toContain("href=\"/demo\"");
  });

  it("never mislabels deterministic findings as runtime confirmed", () => {
    const html = renderToStaticMarkup(createElement(ReviewWorkspace, {
      analysis: {
        ...analysis,
        reviewFindings: [{ ...analysis.reviewFindings[0]!, source: "deterministic" }],
        reviewCoverage: { ...analysis.reviewCoverage!, partial: false },
        errorMessage: null
      },
      backHref: "/", backLabel: "Dashboard"
    }));
    expect(html).toContain("Static rule");
    expect(html).toContain("Human validation");
    expect(html).toContain("not a full-project or runtime verification");
  });

  it("qualifies disappeared findings without claiming that the bugs were fixed", () => {
    const html = renderToStaticMarkup(createElement(ReviewWorkspace, {
      analysis: {
        ...analysis,
        resolvedFindings: [{
          fingerprint: "previous-issue",
          title: "Previously unsafe parser",
          path: "src/old-parser.ts",
          lastKnownLine: 18,
          severity: "high"
        }]
      },
      backHref: "/",
      backLabel: "Dashboard"
    }));
    expect(html).toContain("No longer reported in this scan");
    expect(html).toContain("src/old-parser.ts:18");
    expect(html).toContain("They might be fixed, dismissed, or missed");
    expect(html).toContain("No GitHub thread was automatically resolved");
  });
});
