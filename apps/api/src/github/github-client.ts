import type { GitHubChangedFile } from "../diff/diff-parser.js";
import { fetchWithRateLimitRetry } from "./rate-limit.js";

export type GitHubClientOptions = {
  token: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
};

export type GitHubPullRequestSnapshot = {
  state: string;
  head: { sha: string };
  base: { sha: string };
};

export class GitHubClient {
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GitHubClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl ?? "https://api.github.com";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getPullRequest(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
  }): Promise<GitHubPullRequestSnapshot> {
    const response = await this.request<GitHubPullRequestSnapshot>({
      path: `/repos/${input.owner}/${input.repo}/pulls/${input.pullRequestNumber}`
    });
    return response.data;
  }

  async listPullRequestFiles(input: {
    owner: string;
    repo: string;
    pullRequestNumber: number;
  }): Promise<GitHubChangedFile[]> {
    const files: GitHubChangedFile[] = [];
    let page = 1;

    while (true) {
      const response = await this.request<GitHubChangedFile[]>({
        path: `/repos/${input.owner}/${input.repo}/pulls/${input.pullRequestNumber}/files?per_page=100&page=${page}`
      });

      files.push(...response.data);

      if (!response.hasNextPage) {
        return files;
      }

      page += 1;
    }
  }

  private async request<T>(input: { path: string }) {
    const response = await fetchWithRateLimitRetry(
      `${this.apiBaseUrl}${input.path}`,
      {
        method: "GET",
        // A stalled live-head verification must not indefinitely hold a
        // per-PR review lock or block all newer PR analyses.
        signal: AbortSignal.timeout(15_000),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.options.token}`,
          "user-agent": "MergeLens",
          "x-github-api-version": "2022-11-28"
        }
      },
      this.fetchImpl
    );

    if (!response.ok) {
      throw new Error("GitHub API request failed (HTTP " + response.status + ").");
    }

    return {
      data: (await response.json()) as T,
      hasNextPage: response.headers.get("link")?.includes('rel="next"') ?? false
    };
  }
}
