import type { EvidenceFinding } from "../analysis/evidence-finding-engine.js";
import type { MergeLensAutofixResult } from "./pr-comment.service.js";

export type GitHubAutofixPullRequest = {
  html_url: string;
};

export type GitHubAutofixPullRequestClient = {
  createPullRequest(input: {
    owner: string;
    repo: string;
    title: string;
    head: string;
    base: string;
    body: string;
  }): Promise<GitHubAutofixPullRequest>;
};

export type GitHubRestAutofixClientOptions = {
  token: string;
  apiBaseUrl?: string;
  userAgent?: string;
  fetchImpl?: typeof fetch;
};

export type ApplyAutofixPatchResult = {
  applied: boolean;
  path: string;
  line: number;
  reason?: string;
};

export type CreateMergeLensAutofixInput = {
  owner: string;
  repo: string;
  pullRequestNumber: number;
  baseBranch: string;
  headSha: string;
  checkoutPath: string;
  token: string;
  evidenceFindings?: EvidenceFinding[];
  client?: GitHubAutofixPullRequestClient;
  runGitCommand?: GitCommandRunner;
};

export type GitCommandRunner = (
  args: string[],
  cwd: string,
  gitConfigPath: string
) => Promise<void>;

function autofixableFindings(findings: EvidenceFinding[] = []) {
  return findings.filter(
    (finding) =>
      Boolean(finding.suggestedPatch) &&
      Number.isInteger(finding.line) &&
      finding.line > 0
  );
}

export async function applyAutofixPatches(input: {
  checkoutPath: string;
  evidenceFindings?: EvidenceFinding[];
}): Promise<ApplyAutofixPatchResult[]> {
  // No guessed single-line replacement is safe without AST and language-level
  // validation. In particular adding await can create invalid top-level code.
  // Never follow symlinks or write any checkout file in this disabled path.
  void input.checkoutPath;
  return autofixableFindings(input.evidenceFindings).map((finding) => ({
    applied: false,
    path: finding.path,
    line: finding.line,
    reason: "ast_validation_required"
  }));
}

export async function createMergeLensAutofixPullRequest(
  input: CreateMergeLensAutofixInput
): Promise<MergeLensAutofixResult> {
  const applicableFixCount = autofixableFindings(input.evidenceFindings).length;
  // Deliberately fail closed even if MERGELENS_ENABLE_REMOTE_AUTOFIX=true.
  // Reinstate only after AST-aware, symlink-safe patching + sandboxed Git tests.
  return {
    status: "skipped",
    reason: applicableFixCount ? "ast_validation_required" : "no_explicit_safe_patches",
    applicableFixCount
  };
}

export class GitHubRestAutofixClient implements GitHubAutofixPullRequestClient {
  constructor(private readonly options: GitHubRestAutofixClientOptions) {}

  async createPullRequest(input: {
    owner: string;
    repo: string;
    title: string;
    head: string;
    base: string;
    body: string;
  }): Promise<GitHubAutofixPullRequest> {
    void input;
    void this.options;
    throw new Error("Remote autofix is disabled pending AST safety verification");
  }
}
