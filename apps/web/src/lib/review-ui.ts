import type {
  DashboardAnalysisStatus,
  DashboardHomeDto,
  DashboardReviewFindingDto
} from "@mergelens/shared";

/** Only construct external links from a GitHub-style owner/name pair. */
export function githubPullRequestUrl(fullName: string, pullNumber: number): string | null {
  const parts = fullName.split("/");
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^[a-zA-Z0-9_.-]{1,100}$/.test(part) || part === "." || part === "..") ||
    !Number.isSafeInteger(pullNumber) || pullNumber < 1
  ) return null;

  return `https://github.com/${parts[0]}/${parts[1]}/pull/${pullNumber}`;
}

export function findingProvenance(source: DashboardReviewFindingDto["source"]) {
  switch (source) {
    case "deterministic":
      return {
        label: "Static rule",
        description: "Detected by a deterministic code pattern. Human validation of runtime impact is still needed.",
        kind: "static" as const
      };
    case "ai-line-validated":
      return {
        label: "AI · changed-line matched",
        description: "An AI-proposed issue matched an added diff line. Matching evidence is not proof of an exploitable or reproducible defect.",
        kind: "matched" as const
      };
    default:
      return {
        label: "Other stored source",
        description: "Source verification details were not supplied. Treat this as an issue to investigate, not a confirmed defect.",
        kind: "unknown" as const
      };
  }
}

export function safeSeverity(value: string): "critical" | "high" | "medium" | "low" | "unknown" {
  const normalized = value.toLowerCase();
  return normalized === "critical" || normalized === "high" ||
    normalized === "medium" || normalized === "low" ? normalized : "unknown";
}

export function confidencePercent(value: number): string {
  return Number.isFinite(value)
    ? `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`
    : "Unavailable";
}

export function statusExplanation(status: DashboardAnalysisStatus, hasComment: boolean) {
  switch (status) {
    case "PENDING": return "Queued for analysis. Results are not available yet.";
    case "RUNNING": return "Analysis is in progress. Any information displayed may be incomplete.";
    case "COMPLETED": return hasComment
      ? "Analysis completed and a GitHub comment was recorded."
      : "Analysis completed. No GitHub comment ID was recorded.";
    case "COMMENT_FAILED": return "Analysis finished, but publishing the GitHub comment failed. The saved report remains viewable here.";
    case "FAILED": return "The analysis failed. Review the run error and retry through the configured workflow.";
    case "SKIPPED": return "Analysis was skipped; no completed review is implied.";
  }
}

/** Pure filtering over fetched dashboard rows; never invents repository or PR data. */
export function filterDashboardItems(
  home: Pick<DashboardHomeDto, "repositories" | "pullRequests" | "analyses">,
  repositoryId: string | null,
  query: string
) {
  const selected = home.repositories.find((repo) => repo.id === repositoryId) ?? null;
  const normalized = query.trim().toLocaleLowerCase();
  const matches = (value: string) => value.toLocaleLowerCase().includes(normalized);

  return {
    selected,
    visibleRepos: home.repositories.filter((repo) => matches(repo.fullName)),
    visiblePrs: home.pullRequests.filter((pr) =>
      (!selected || pr.repositoryId === selected.id) &&
      matches(`${pr.repositoryFullName} ${pr.title} ${pr.authorLogin} #${pr.number}`)
    ),
    visibleReports: home.analyses.filter((run) =>
      (!selected || run.repositoryFullName === selected.fullName) &&
      matches(`${run.repositoryFullName} ${run.pullRequestTitle} #${run.pullRequestNumber}`)
    )
  };
}
