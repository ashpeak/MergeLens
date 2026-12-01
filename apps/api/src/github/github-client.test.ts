import { describe, expect, it, vi } from "vitest";

import { GitHubClient } from "./github-client.js";

describe("GitHub client", () => {
  it("fetches a PR head/base snapshot before diff analysis", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      state: "open",
      head: { sha: "head-sha" },
      base: { sha: "base-sha" }
    }), { status: 200 }));
    const client = new GitHubClient({ token: "test-installation-token", fetchImpl });

    await expect(client.getPullRequest({
      owner: "acme",
      repo: "checkout-service",
      pullRequestNumber: 42
    })).resolves.toMatchObject({
      head: { sha: "head-sha" },
      base: { sha: "base-sha" }
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/checkout-service/pulls/42",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("fetches paginated pull request changed files", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              filename: "src/payment.ts",
              status: "modified",
              additions: 10,
              deletions: 2
            }
          ]),
          {
            status: 200,
            headers: {
              link: '<https://api.github.com/page/2>; rel="next"'
            }
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              filename: "src/payment.test.ts",
              status: "added",
              additions: 20,
              deletions: 0
            }
          ]),
          {
            status: 200
          }
        )
      );
    const client = new GitHubClient({
      token: "installation-token",
      fetchImpl
    });

    await expect(
      client.listPullRequestFiles({
        owner: "acme",
        repo: "checkout-service",
        pullRequestNumber: 42
      })
    ).resolves.toEqual([
      {
        filename: "src/payment.ts",
        status: "modified",
        additions: 10,
        deletions: 2
      },
      {
        filename: "src/payment.test.ts",
        status: "added",
        additions: 20,
        deletions: 0
      }
    ]);

    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "https://api.github.com/repos/acme/checkout-service/pulls/42/files?per_page=100&page=1",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          authorization: "Bearer installation-token"
        })
      })
    );
  });
});
