import { describe, expect, it } from "vitest";

import { createGitHubGitAuthHeader } from "./repo-checkout.service.js";

describe("repo checkout service", () => {
  it("builds a GitHub-compatible git auth header without embedding tokens in remotes", () => {
    expect(createGitHubGitAuthHeader("installation-token")).toBe(
      `AUTHORIZATION: basic ${Buffer.from("x-access-token:installation-token").toString("base64")}`
    );
  });
});
