import { describe, expect, it, vi } from "vitest";

import { GitHubClient } from "./github-client.js";

describe("GitHub client", () => {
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
