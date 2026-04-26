import { describe, expect, it, vi } from "vitest";

function createPullRequestPayload() {
  return {
    action: "opened",
    installation: {
      id: 123456,
      account: {
        login: "acme",
        type: "Organization"
      }
    },
    repository: {
      id: 987654,
      name: "checkout-service",
      full_name: "acme/checkout-service",
      default_branch: "main",
      owner: {
        login: "acme"
      }
    },
    pull_request: {
      number: 42,
      title: "Update checkout validation",
      body: "Adds payment validation rules",
      state: "open",
      draft: false,
      created_at: "2026-07-10T08:00:00Z",
      updated_at: "2026-07-10T08:15:00Z",
      closed_at: null,
      merged_at: null,
      user: {
        login: "developer"
      },
      base: {
        ref: "main",
        sha: "base-sha"
      },
      head: {
        ref: "checkout-validation",
        sha: "head-sha"
      }
    }
  };
}

function createDbMock() {
  const tx = {
    installation: {
      upsert: vi.fn().mockResolvedValue({ id: "installation-uuid" })
    },
    repository: {
      upsert: vi.fn().mockResolvedValue({
        id: "repository-uuid",
        owner: "acme",
        name: "checkout-service"
      })
    },
    pullRequest: {
      upsert: vi.fn().mockResolvedValue({
        id: "pull-request-uuid",
        number: 42,
        headSha: "head-sha",
        baseSha: "base-sha"
      })
    },
    webhookEvent: {
      create: vi.fn().mockResolvedValue({ id: "event-uuid" })
    }
  };

  return {
    webhookEvent: {
      findUnique: vi.fn().mockResolvedValue(null)
    },
    $transaction: vi.fn(async (callback) => callback(tx))
  };
}

describe("GitHub webhook route", () => {
  it("verifies GitHub signatures and enqueues supported PR events", async () => {
    vi.resetModules();
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", "test-webhook-secret");

    const [{ buildApp }, { createGitHubWebhookSignature }] = await Promise.all([
      import("../app.js"),
      import("../github/webhook-verifier.js")
    ]);

    const payload = createPullRequestPayload();
    const rawBody = JSON.stringify(payload);
    const queue = {
      add: vi.fn().mockResolvedValue({ id: "repository-uuid:42:head-sha" })
    };
    const app = await buildApp({
      githubWebhook: {
        db: createDbMock() as never,
        queue
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/github/webhooks",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": createGitHubWebhookSignature(
          rawBody,
          "test-webhook-secret"
        )
      },
      payload: rawBody
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({
      status: "enqueued",
      deliveryId: "delivery-1",
      repositoryId: "repository-uuid",
      pullRequestId: "pull-request-uuid"
    });
    expect(queue.add).toHaveBeenCalledOnce();

    await app.close();
    vi.unstubAllEnvs();
  });

  it("rejects invalid signatures before processing payloads", async () => {
    vi.resetModules();
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", "test-webhook-secret");

    const { buildApp } = await import("../app.js");
    const queue = {
      add: vi.fn()
    };
    const app = await buildApp({
      githubWebhook: {
        db: createDbMock() as never,
        queue
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/github/webhooks",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": "sha256=invalid"
      },
      payload: JSON.stringify(createPullRequestPayload())
    });

    expect(response.statusCode).toBe(401);
    expect(queue.add).not.toHaveBeenCalled();

    await app.close();
    vi.unstubAllEnvs();
  });
});
