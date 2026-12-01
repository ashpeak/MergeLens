import { describe, expect, it, vi } from "vitest";

import {
  GitHubCheckRunApiError,
  GitHubRestCheckRunClient,
  MERGELENS_CHECK_NAME,
  createMergeLensCheckExternalId,
  publishMergeLensCheckRun,
  type GitHubCheckRunClient,
  type PublishMergeLensCheckInput
} from "./pr-check.service.js";

const headSha = "a".repeat(40);
const appId = 123;
const externalId = `mergelens:repo-uuid:42:${headSha}`;

function createClient(): GitHubCheckRunClient {
  return {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({ id: 201 }),
    update: vi.fn().mockResolvedValue({ id: 100 })
  };
}

function makeInput(overrides: Partial<PublishMergeLensCheckInput> = {}): PublishMergeLensCheckInput {
  return {
    owner: "acme", repo: "checkout-service", repositoryId: "repo-uuid",
    pullRequestNumber: 42, headSha, appId,
    status: "completed", conclusion: "neutral",
    title: "MergeLens review completed", summary: "Evidence-backed review available.",
    client: createClient(), enabled: true, ...overrides
  };
}

describe("GitHub Check Runs adapter", () => {
  it("constructs a stable check identity per repository, PR and head SHA", () => {
    expect(createMergeLensCheckExternalId(makeInput())).toBe(externalId);
  });

  it("is disabled without explicit rollout and never touches GitHub", async () => {
    const input = makeInput({ enabled: undefined });
    await expect(publishMergeLensCheckRun(input)).resolves.toEqual({
      action: "skipped", reason: "checks_not_enabled"
    });
    expect(input.client.list).not.toHaveBeenCalled();
    expect(input.client.create).not.toHaveBeenCalled();
  });

  it("creates a check for the exact commit when explicitly enabled", async () => {
    const input = makeInput();
    await expect(publishMergeLensCheckRun(input)).resolves.toEqual({
      action: "created", checkRunId: "201"
    });
    expect(input.client.list).toHaveBeenCalledWith({
      owner: "acme", repo: "checkout-service", headSha, appId
    });
    expect(input.client.create).toHaveBeenCalledWith({
      owner: "acme", repo: "checkout-service", name: MERGELENS_CHECK_NAME,
      headSha, externalId, status: "completed", conclusion: "neutral",
      title: "MergeLens review completed", summary: "Evidence-backed review available.",
      detailsUrl: undefined
    });
  });

  it("updates only its own app's matching existing check", async () => {
    const client = createClient();
    vi.mocked(client.list).mockResolvedValue([
      { id: 999, name: MERGELENS_CHECK_NAME, head_sha: headSha,
        external_id: externalId, app: { id: 456 } },
      { id: 102, name: MERGELENS_CHECK_NAME, head_sha: headSha,
        external_id: externalId, app: { id: 123 }, status: "queued" }
    ]);
    await expect(publishMergeLensCheckRun(makeInput({ client }))).resolves.toEqual({
      action: "updated", checkRunId: "100"
    });
    expect(client.update).toHaveBeenCalledWith(expect.objectContaining({ checkRunId: 102 }));
    expect(client.create).not.toHaveBeenCalled();
  });

  it("ignores a spoofed external ID on another commit or app", async () => {
    const client = createClient();
    vi.mocked(client.list).mockResolvedValue([
      { id: 200, name: MERGELENS_CHECK_NAME, head_sha: "b".repeat(40),
        external_id: externalId, app: { id: 123 } },
      { id: 201, name: MERGELENS_CHECK_NAME, head_sha: headSha,
        external_id: externalId, app: { id: 987 } }
    ]);
    await expect(publishMergeLensCheckRun(makeInput({ client }))).resolves.toMatchObject({ action: "created" });
    expect(client.update).not.toHaveBeenCalled();
  });

  it("does not regress a terminal or in-progress check to queued", async () => {
    for (const status of ["completed", "in_progress"]) {
      const client = createClient();
      vi.mocked(client.list).mockResolvedValue([{
        id: 100, name: MERGELENS_CHECK_NAME, head_sha: headSha,
        external_id: externalId, app: { id: appId }, status
      }]);
      await expect(publishMergeLensCheckRun(makeInput({
        client, status: "queued", conclusion: undefined
      }))).resolves.toEqual({ action: "skipped", reason: "terminal_status_preserved" });
      expect(client.update).not.toHaveBeenCalled();
    }
  });

  it("does not issue redundant PATCH for identical completed check data", async () => {
    const client = createClient();
    vi.mocked(client.list).mockResolvedValue([{
      id: 100, name: MERGELENS_CHECK_NAME, head_sha: headSha,
      external_id: externalId, app: { id: appId }, status: "completed",
      conclusion: "neutral", output: {
        title: "MergeLens review completed", summary: "Evidence-backed review available."
      }
    }]);
    await expect(publishMergeLensCheckRun(makeInput({ client }))).resolves.toEqual({
      action: "unchanged", checkRunId: "100"
    });
    expect(client.update).not.toHaveBeenCalled();
  });

  it("requires valid completion state, safe identifiers and HTTPS details before network access", async () => {
    const cases: Partial<PublishMergeLensCheckInput>[] = [
      { headSha: "HEAD" },
      { owner: "../evil" },
      { detailsUrl: "http://localhost:4000/details" },
      { status: "completed", conclusion: undefined },
      { status: "queued", conclusion: "success" },
      { appId: 0 }
    ];
    for (const override of cases) {
      const input = makeInput(override);
      await expect(publishMergeLensCheckRun(input)).rejects.toThrow();
      expect(input.client.list).not.toHaveBeenCalled();
    }
  });

  it("returns nonfatal unavailable on missing Checks permission without creating anything", async () => {
    const client = createClient();
    vi.mocked(client.list).mockRejectedValue(new GitHubCheckRunApiError(403));
    await expect(publishMergeLensCheckRun(makeInput({ client }))).resolves.toEqual({
      action: "unavailable", reason: "checks_permission_unavailable"
    });
    expect(client.create).not.toHaveBeenCalled();
  });

  it("REST lists check runs by exact SHA with all pages and GitHub App filter", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ check_runs: [{ id: 1 }] }), {
        status: 200,
        headers: { link: '<https://api.github.com/next>; rel="next"' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ check_runs: [{ id: 2 }] }), {
        status: 200
      }));
    const client = new GitHubRestCheckRunClient({ token: "secret", fetchImpl });
    await expect(client.list({ owner: "acme", repo: "checkout-service", headSha, appId }))
      .resolves.toEqual([{ id: 1 }, { id: 2 }]);
    const firstUrl = fetchImpl.mock.calls[0]?.[0] as string;
    expect(firstUrl).toContain(`/commits/${headSha}/check-runs?`);
    expect(firstUrl).toContain("app_id=123");
    expect(firstUrl).toContain("filter=all");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("REST serializes create and update without leaking raw error bodies", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 200 }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response("Bearer secret", { status: 403 }));
    const client = new GitHubRestCheckRunClient({ token: "secret", fetchImpl });
    const mutation = {
      owner: "acme", repo: "checkout-service", name: MERGELENS_CHECK_NAME,
      headSha, externalId, title: "Review", summary: "Done",
      status: "completed" as const, conclusion: "neutral" as const
    };
    await expect(client.create(mutation)).resolves.toEqual({ id: 200 });
    expect(JSON.parse((fetchImpl.mock.calls[0]?.[1] as RequestInit).body as string))
      .toMatchObject({
        name: MERGELENS_CHECK_NAME, head_sha: headSha, external_id: externalId,
        status: "completed", conclusion: "neutral",
        output: { title: "Review", summary: "Done" }
      });
    await expect(client.update({ ...mutation, checkRunId: 200 })).resolves.toEqual({ id: 200 });
    const patchBody = JSON.parse((fetchImpl.mock.calls[1]?.[1] as RequestInit).body as string);
    expect(patchBody).not.toHaveProperty("head_sha");
    const error = await client.create(mutation).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(GitHubCheckRunApiError);
    expect((error as Error).message).toContain("HTTP 403");
    expect((error as Error).message).not.toContain("Bearer secret");
  });
});
