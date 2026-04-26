import { describe, expect, it } from "vitest";

import {
  createGitHubWebhookSignature,
  verifyGitHubWebhookSignature
} from "./webhook-verifier.js";

describe("GitHub webhook verifier", () => {
  it("accepts a valid sha256 signature", () => {
    const rawBody = JSON.stringify({ action: "opened" });
    const secret = "test-webhook-secret";
    const signature = createGitHubWebhookSignature(rawBody, secret);

    expect(
      verifyGitHubWebhookSignature({
        rawBody,
        signature,
        secret
      })
    ).toBe(true);
  });

  it("rejects invalid signatures", () => {
    expect(
      verifyGitHubWebhookSignature({
        rawBody: JSON.stringify({ action: "opened" }),
        signature: "sha256=invalid",
        secret: "test-webhook-secret"
      })
    ).toBe(false);
  });

  it("rejects missing webhook secrets", () => {
    const rawBody = JSON.stringify({ action: "opened" });

    expect(
      verifyGitHubWebhookSignature({
        rawBody,
        signature: createGitHubWebhookSignature(rawBody, "test-webhook-secret"),
        secret: ""
      })
    ).toBe(false);
  });
});
