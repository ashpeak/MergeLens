import { fetchWithRateLimitRetry } from "./rate-limit.js";

/** Optional GitHub App Checks integration. Intentionally not enabled by default. */
export const MERGELENS_CHECK_NAME = "MergeLens PR Review";

export type MergeLensCheckStatus = "queued" | "in_progress" | "completed";
export type MergeLensCheckConclusion =
  | "neutral" | "success" | "failure" | "action_required" | "cancelled";

export type GitHubCheckRunRecord = {
  id: number;
  name: string;
  head_sha: string;
  external_id?: string | null;
  status?: string;
  conclusion?: string | null;
  app?: { id: number } | null;
  output?: { title?: string; summary?: string } | null;
};

export type GitHubCheckRunMutation = {
  owner: string;
  repo: string;
  name: typeof MERGELENS_CHECK_NAME;
  headSha: string;
  externalId: string;
  status: MergeLensCheckStatus;
  conclusion?: MergeLensCheckConclusion;
  title: string;
  summary: string;
  detailsUrl?: string;
};

export type GitHubCheckRunClient = {
  list(input: {
    owner: string;
    repo: string;
    headSha: string;
    appId: number;
  }): Promise<GitHubCheckRunRecord[]>;
  create(input: GitHubCheckRunMutation): Promise<GitHubCheckRunRecord>;
  update(input: GitHubCheckRunMutation & { checkRunId: number }): Promise<GitHubCheckRunRecord>;
};

export type PublishMergeLensCheckInput = {
  owner: string;
  repo: string;
  repositoryId: string;
  pullRequestNumber: number;
  headSha: string;
  appId: number;
  status: MergeLensCheckStatus;
  conclusion?: MergeLensCheckConclusion;
  title: string;
  summary: string;
  detailsUrl?: string;
  client: GitHubCheckRunClient;
  /** Explicit permission and rollout opt-in; not inferred from app credentials. */
  enabled?: boolean;
};

export type PublishMergeLensCheckResult =
  | { action: "skipped"; reason: "checks_not_enabled" | "terminal_status_preserved" }
  | { action: "created" | "updated" | "unchanged"; checkRunId: string }
  | { action: "unavailable"; reason: "checks_permission_unavailable" };

export function createMergeLensCheckExternalId(input: {
  repositoryId: string;
  pullRequestNumber: number;
  headSha: string;
}) {
  return `mergelens:${input.repositoryId}:${input.pullRequestNumber}:${input.headSha}`;
}

function validateCheckInput(input: PublishMergeLensCheckInput) {
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(input.owner) ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(input.repo) ||
    !/^[0-9a-f]{40}$/i.test(input.headSha) ||
    !/^[a-zA-Z0-9-]{1,64}$/.test(input.repositoryId) ||
    !Number.isSafeInteger(input.appId) || input.appId < 1 ||
    !Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1 ||
    !input.title.trim() || !input.summary.trim()) {
    throw new Error("Invalid MergeLens check run identity or output");
  }
  if ((input.status === "completed") !== (input.conclusion !== undefined)) {
    throw new Error("Completed check runs require a conclusion; unfinished runs cannot have one");
  }
  if (input.detailsUrl) {
    const url = new URL(input.detailsUrl);
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("Check run details URL must use HTTPS without credentials");
    }
  }
}

/**
 * Reuse only a run belonging to OUR app, matching this repository, PR and SHA.
 * An ambiguous create or network failure must not blindly cause another POST.
 */
export async function publishMergeLensCheckRun(
  input: PublishMergeLensCheckInput
): Promise<PublishMergeLensCheckResult> {
  if (input.enabled !== true) {
    return { action: "skipped", reason: "checks_not_enabled" };
  }
  validateCheckInput(input);
  const externalId = createMergeLensCheckExternalId(input);
  const title = input.title.slice(0, 255);
  const summary = input.summary.slice(0, 5000);
  const mutation: GitHubCheckRunMutation = {
    owner: input.owner, repo: input.repo, name: MERGELENS_CHECK_NAME,
    headSha: input.headSha, externalId, status: input.status,
    conclusion: input.conclusion, title, summary, detailsUrl: input.detailsUrl
  };

  try {
    const runs = await input.client.list({
      owner: input.owner, repo: input.repo,
      headSha: input.headSha, appId: input.appId
    });
    const existing = runs
      .filter((run) => run.app?.id === input.appId &&
        run.name === MERGELENS_CHECK_NAME &&
        run.head_sha === input.headSha &&
        run.external_id === externalId)
      .sort((left, right) => right.id - left.id)[0];

    if (existing) {
      if (existing.status === "completed" && input.status !== "completed") {
        return { action: "skipped", reason: "terminal_status_preserved" };
      }
      if (existing.status === "in_progress" && input.status === "queued") {
        return { action: "skipped", reason: "terminal_status_preserved" };
      }
      if (existing.status === input.status &&
          (input.status !== "completed" || existing.conclusion === input.conclusion) &&
          existing.output?.title === title && existing.output.summary === summary) {
        return { action: "unchanged", checkRunId: String(existing.id) };
      }
      const updated = await input.client.update({ ...mutation, checkRunId: existing.id });
      return { action: "updated", checkRunId: String(updated.id) };
    }

    const created = await input.client.create(mutation);
    return { action: "created", checkRunId: String(created.id) };
  } catch (error) {
    if (error instanceof GitHubCheckRunApiError && [403, 404].includes(error.status)) {
      return { action: "unavailable", reason: "checks_permission_unavailable" };
    }
    throw error;
  }
}

export class GitHubCheckRunApiError extends Error {
  constructor(public readonly status: number) {
    super(`GitHub Checks API failed (HTTP ${status})`);
  }
}

export class GitHubRestCheckRunClient implements GitHubCheckRunClient {
  private readonly apiBaseUrl: string;
  constructor(private readonly options: {
    token: string;
    fetchImpl?: typeof fetch;
    apiBaseUrl?: string;
  }) {
    this.apiBaseUrl = options.apiBaseUrl ?? "https://api.github.com";
  }

  private request(path: string, method: "GET" | "POST" | "PATCH", body?: unknown) {
    return fetchWithRateLimitRetry(`${this.apiBaseUrl}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.options.token}`,
        "content-type": "application/json",
        "user-agent": "MergeLens",
        "x-github-api-version": "2022-11-28"
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000)
    }, this.options.fetchImpl);
  }

  private async requireSuccess(response: Response) {
    if (!response.ok) throw new GitHubCheckRunApiError(response.status);
    return response;
  }

  async list(input: {
    owner: string;
    repo: string;
    headSha: string;
    appId: number;
  }): Promise<GitHubCheckRunRecord[]> {
    const result: GitHubCheckRunRecord[] = [];
    for (let page = 1; page <= 20; page++) {
      const query = new URLSearchParams({
        per_page: "100", page: String(page), filter: "all",
        check_name: MERGELENS_CHECK_NAME, app_id: String(input.appId)
      });
      const response = await this.requireSuccess(await this.request(
        `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/commits/${input.headSha}/check-runs?${query}`,
        "GET"
      ));
      const pageData = (await response.json()) as { check_runs?: GitHubCheckRunRecord[] };
      if (!Array.isArray(pageData.check_runs)) throw new Error("Invalid GitHub Checks listing response");
      result.push(...pageData.check_runs);
      if (!response.headers.get("link")?.includes('rel="next"')) return result;
    }
    throw new Error("GitHub Checks listing exceeded the pagination safety limit");
  }

  private body(input: GitHubCheckRunMutation, includeIdentity: boolean) {
    return {
      ...(includeIdentity ? {
        name: input.name, head_sha: input.headSha, external_id: input.externalId,
        ...(input.detailsUrl ? { details_url: input.detailsUrl } : {})
      } : {}),
      status: input.status,
      ...(input.conclusion ? { conclusion: input.conclusion } : {}),
      output: { title: input.title, summary: input.summary }
    };
  }

  async create(input: GitHubCheckRunMutation) {
    const response = await this.requireSuccess(await this.request(
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/check-runs`,
      "POST", this.body(input, true)
    ));
    return (await response.json()) as GitHubCheckRunRecord;
  }

  async update(input: GitHubCheckRunMutation & { checkRunId: number }) {
    const response = await this.requireSuccess(await this.request(
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/check-runs/${input.checkRunId}`,
      "PATCH", this.body(input, false)
    ));
    return (await response.json()) as GitHubCheckRunRecord;
  }
}
