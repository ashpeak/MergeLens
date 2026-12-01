import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { DashboardHomeDto } from "@mergelens/shared";
import { filterDashboardItems } from "../lib/review-ui";
import { DashboardContent } from "./page";

const home: DashboardHomeDto = {
  overview: {
    repositoryCount: 1, openPullRequestCount: 1, analysisCount: 1,
    completedAnalysisCount: 0, failedAnalysisCount: 1,
    riskCounts: { LOW: 0, MEDIUM: 0, HIGH: 1, CRITICAL: 0 }
  },
  demo: false,
  repositories: [{
    id: "r1", githubRepositoryId: "333", owner: "team", name: "repo",
    fullName: "team/repo", defaultBranch: "main", isActive: true,
    pullRequestCount: 1, latestAnalysis: null, updatedAt: "2026-10-25T10:00:00Z"
  }],
  pullRequests: [{
    id: "p1", repositoryId: "r1", repositoryFullName: "team/repo",
    number: 12, title: "Update payment rules", authorLogin: "coder", baseBranch: "main",
    headBranch: "feature", headSha: "abc", state: "OPEN", isDraft: false,
    latestAnalysis: {
      id: "a1", status: "COMMENT_FAILED", headSha: "abc", riskScore: 70,
      riskLevel: "HIGH", githubCommentId: null, completedAt: "2026-10-25T12:00:00Z",
      createdAt: "2026-10-25T10:00:00Z"
    }, updatedAt: "2026-10-25T12:00:00Z"
  }],
  analyses: [{
    id: "a1", status: "COMMENT_FAILED", headSha: "abc", riskScore: 70,
    riskLevel: "HIGH", githubCommentId: null, completedAt: "2026-10-25T12:00:00Z",
    createdAt: "2026-10-25T10:00:00Z", pullRequestId: "p1",
    repositoryFullName: "team/repo", pullRequestNumber: 12,
    pullRequestTitle: "Update payment rules", authorLogin: "coder"
  }]
};

describe("dashboard workspace SSR from backend DTO", () => {
  it("links real PRs to matching stored analyses and shows failure statuses", () => {
    const html = renderToStaticMarkup(createElement(DashboardContent, { home }));
    expect(html).toContain("team/repo");
    expect(html).toContain("Update payment rules");
    expect(html).toContain("Comment failed");
    expect(html).toContain("href=\"/analyses/a1\"");
    expect(html).toContain("href=\"/settings/ai\"");
    expect(html).toContain("Search repositories, pull requests and reports");
    expect(html).toContain("Recorded analysis risk");
    expect(html).toContain("scored run");
  });

  it("hides authenticated settings navigation for demo view", () => {
    const html = renderToStaticMarkup(createElement(DashboardContent, {
      home: { ...home, demo: true }, analysisBasePath: "/demo/analyses", dashboardHref: "/demo"
    }));
    expect(html).toContain("Demo data");
    expect(html).toContain("href=\"/demo/analyses/a1\"");
    expect(html).not.toContain("href=\"/settings/ai\"");
  });

  it("renders honest empty state rather than redirecting a signed-in account", () => {
    const html = renderToStaticMarkup(createElement(DashboardContent, { home: {
      ...home,
      overview: {
        ...home.overview, repositoryCount: 0, openPullRequestCount: 0,
        analysisCount: 0, completedAnalysisCount: 0, failedAnalysisCount: 0,
        riskCounts: { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 }
      },
      repositories: [], pullRequests: [], analyses: []
    } }));
    expect(html).toContain("No pull requests tracked yet");
    expect(html).toContain("No review runs to show");
    expect(html).toContain("Start by installing the GitHub App");
    expect(html).toContain("No scored analyses yet");
  });

  it("filters real PR and run records by selected repository, author and number", () => {
    const result = filterDashboardItems(home, "r1", "CODER");
    expect(result.selected?.fullName).toBe("team/repo");
    expect(result.visiblePrs.map((pr) => pr.id)).toEqual(["p1"]);
    expect(result.visibleReports).toHaveLength(0);
    const matchingNumber = filterDashboardItems(home, null, "#12");
    expect(matchingNumber.visiblePrs).toHaveLength(1);
    expect(matchingNumber.visibleReports).toHaveLength(1);
    const absent = filterDashboardItems(home, "r1", "does not exist");
    expect(absent.visiblePrs).toEqual([]);
    expect(absent.visibleReports).toEqual([]);
    expect(home.pullRequests).toHaveLength(1);
  });
});
