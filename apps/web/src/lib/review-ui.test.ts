import { describe, expect, it } from "vitest";
import { confidencePercent, findingProvenance, githubPullRequestUrl, safeSeverity, statusExplanation } from "./review-ui";

describe("review dashboard presentation helpers", () => {
  it("only constructs GitHub PR links from safe validated identifiers", () => {
    expect(githubPullRequestUrl("team/repo.name", 42)).toBe("https://github.com/team/repo.name/pull/42");
    for (const unsafe of ["team/repo/extra", "https://evil/x", "team/repo?x", "../repo", "team/<script>"]) {
      expect(githubPullRequestUrl(unsafe, 42)).toBeNull();
    }
    expect(githubPullRequestUrl("team/repo", 0)).toBeNull();
    expect(githubPullRequestUrl("team/repo", 3.5)).toBeNull();
  });

  it("does not label heuristic or changed-line matches as verified runtime defects", () => {
    expect(findingProvenance("deterministic")).toMatchObject({ label: "Static rule", kind: "static" });
    expect(findingProvenance("ai-line-validated")).toMatchObject({
      label: "AI · changed-line matched", kind: "matched"
    });
    expect(findingProvenance("unrecognized")).toMatchObject({ kind: "unknown" });
    expect(findingProvenance("ai-line-validated").description).not.toMatch(/confirmed defect/i);
  });

  it("handles confidence and unrecognized severity without inventing precision", () => {
    expect(confidencePercent(0.754)).toBe("75%");
    expect(confidencePercent(1.4)).toBe("100%");
    expect(confidencePercent(Number.NaN)).toBe("Unavailable");
    expect(safeSeverity("CRITICAL")).toBe("critical");
    expect(safeSeverity("unscored")).toBe("unknown");
  });

  it("distinguishes comment publishing failure from failed analysis and from no comment", () => {
    expect(statusExplanation("COMMENT_FAILED", false)).toMatch(/publishing.*failed/i);
    expect(statusExplanation("FAILED", false)).toMatch(/analysis failed/i);
    expect(statusExplanation("COMPLETED", false)).toMatch(/no GitHub comment ID/i);
    expect(statusExplanation("RUNNING", false)).toMatch(/in progress/i);
  });
});
