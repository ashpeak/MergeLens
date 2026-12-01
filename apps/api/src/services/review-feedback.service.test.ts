import { describe, expect, it, vi } from "vitest";

import {
  createReviewFeedbackMarker,
  dispatchReviewFeedbackReply,
  isReviewFeedbackCommandIntent,
  parseReviewFeedbackCommand,
  recoverReviewFeedbackReplies,
  registerReviewFeedbackCommand,
  renderReviewFeedbackReply,
  type FeedbackReplyClient,
  type ReviewFeedbackStore
} from "./review-feedback.service.js";

const repoId = "12345678-1234-1234-1234-123456789abc";
const now = new Date("2026-10-25T18:00:00.000Z");
const finding = {
  title: "Missing await",
  description: "The side effect is not awaited.",
  impact: "Unhandled rejections are possible.",
  path: "src/orders.ts",
  line: 17,
  recommendation: "Await the operation."
};
const registration = {
  deliveryId: "delivery-abc",
  repositoryId: repoId,
  githubInstallationId: 123456,
  owner: "acme",
  repo: "payments",
  pullRequestNumber: 42,
  sourceCommentId: "555",
  requestedBy: "developer",
  command: { action: "ignore" as const, fingerprint: "missing-await:src/orders.ts:17" }
};

function fakeStore() {
  const records = new Map<string, Record<string, unknown>>();
  const dismissals = new Map<string, Record<string, unknown>>();
  const findFirst = vi.fn().mockResolvedValue(finding);
  const upsert = vi.fn(async ({ where, create }: {
    where: { repositoryId_pullRequestNumber_fingerprint: {
      repositoryId: string; pullRequestNumber: number; fingerprint: string
    } }; create: Record<string, unknown>
  }) => {
    const key = Object.values(where.repositoryId_pullRequestNumber_fingerprint).join("|");
    if (!dismissals.has(key)) dismissals.set(key, create);
    return dismissals.get(key);
  });
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    if (records.has(data.deliveryId as string)) throw Object.assign(new Error("duplicate"), { code: "P2002" });
    const record = {
      id: `reply-${records.size}`, status: "pending", attempts: 0,
      retryAfter: new Date(0), leaseToken: null, leaseExpiresAt: null,
      githubReplyId: null,
      ...data
    };
    records.set(data.deliveryId as string, record);
    return record;
  });
  const findUnique = vi.fn(async ({ where }: { where: { deliveryId: string } }) =>
    records.get(where.deliveryId) ?? null);
  const findMany = vi.fn(async ({ where, take }: { where: Record<string, unknown>; take: number }) =>
    [...records.values()].filter((record) =>
      record.status === "pending" &&
      (record.retryAfter as Date) <= (where.retryAfter as { lte: Date }).lte &&
      (record.leaseExpiresAt === null ||
        (record.leaseExpiresAt as Date) <= (where.retryAfter as { lte: Date }).lte)
    ).slice(0, take));
  const updateMany = vi.fn(async ({ where, data }: {
    where: Record<string, unknown>; data: Record<string, unknown>
  }) => {
    const record = [...records.values()].find((row) => row.id === where.id);
    if (!record || (where.status && record.status !== where.status) ||
      (where.leaseToken !== undefined && record.leaseToken !== where.leaseToken)) return { count: 0 };
    if (where.retryAfter && (record.retryAfter as Date) > (where.retryAfter as { lte: Date }).lte) return { count: 0 };
    if (where.leaseExpiresAt && !(record.leaseExpiresAt instanceof Date &&
      record.leaseExpiresAt > (where.leaseExpiresAt as { gt: Date }).gt)) return { count: 0 };
    if (where.OR && !(record.leaseExpiresAt === null ||
      (record.leaseExpiresAt as Date) <= (where.retryAfter as { lte: Date }).lte)) return { count: 0 };
    const attempts = data.attempts as { increment: number } | undefined;
    Object.assign(record, data, attempts ? { attempts: (record.attempts as number) + attempts.increment } : {});
    return { count: 1 };
  });
  const db = {
    reviewFinding: { findFirst },
    reviewFindingDismissal: { upsert },
    reviewFeedbackReply: { create, findUnique, findMany, updateMany }
  } as unknown as ReviewFeedbackStore;
  const prepare = async (data = registration) => {
    await registerReviewFeedbackCommand(db, data);
  };
  return { db, records, dismissals, findFirst, upsert, create, findUnique, findMany, updateMany, prepare };
}

function fakeClient(comments: unknown[] = []): FeedbackReplyClient {
  return {
    listIssueComments: vi.fn().mockResolvedValue(comments),
    createIssueComment: vi.fn().mockResolvedValue({ id: 901 })
  };
}

describe("review feedback service", () => {
  it("recognizes exact explain and ignore commands with path-like fingerprints", () => {
    expect(parseReviewFeedbackCommand("/mergelens explain missing-await:src/orders.ts:17"))
      .toEqual({ action: "explain", fingerprint: "missing-await:src/orders.ts:17" });
    expect(parseReviewFeedbackCommand(" /mergelens IGNORE risk:src/api/routes.ts:7 "))
      .toEqual({ action: "ignore", fingerprint: "risk:src/api/routes.ts:7" });
    expect(isReviewFeedbackCommandIntent("/mergelens explain foo")).toBe(true);
  });

  it.each([
    "/mergelens ignore", "/mergelens explain foo extra",
    "/mergelens ignore abc\n/mergelens review",
    "/mergelens explain <script>", "/mergelens ignore ../../../bad`token",
    `/mergelens explain ${"a".repeat(201)}`,
    "/mergelens explain foo; run-ai", "@mergelens[bot] ignore foo"
  ])("fails closed against malformed or prompt-like feedback: %s", (body) => {
    expect(parseReviewFeedbackCommand(body)).toBeNull();
  });

  it("looks up only a completed finding in the named repository and PR", async () => {
    const { db, findFirst, upsert, create } = fakeStore();
    await registerReviewFeedbackCommand(db, registration);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        fingerprint: registration.command.fingerprint,
        analysisRun: { pullRequest: { repositoryId: repoId, number: 42 }, status: "COMPLETED" }
      },
      orderBy: { createdAt: "desc" },
      select: { title: true, description: true, impact: true,
        path: true, line: true, recommendation: true }
    });
    expect(upsert).toHaveBeenCalledWith({
      where: { repositoryId_pullRequestNumber_fingerprint: {
        repositoryId: repoId, pullRequestNumber: 42,
        fingerprint: registration.command.fingerprint
      } },
      create: expect.objectContaining({ dismissedBy: "developer", sourceCommentId: "555" }),
      update: {}
    });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
      deliveryId: "delivery-abc", githubInstallationId: 123456n,
      kind: "ignore", pullRequestNumber: 42
    }) });
  });

  it("does not dismiss a nonexistent finding or leak other PR information", async () => {
    const { db, findFirst, upsert, records } = fakeStore();
    findFirst.mockResolvedValue(null);
    await expect(registerReviewFeedbackCommand(db, registration))
      .resolves.toEqual({ findingFound: false, dismissed: false });
    expect(upsert).not.toHaveBeenCalled();
    expect(records.get("delivery-abc")?.replyBody).toContain("couldn't find that finding");
  });

  it("repeated ignore commands preserve first attribution and same scoped key", async () => {
    const { db, dismissals } = fakeStore();
    await registerReviewFeedbackCommand(db, registration);
    await registerReviewFeedbackCommand(db, {
      ...registration, deliveryId: "delivery-next", requestedBy: "maintainer",
      sourceCommentId: "556"
    });
    expect(dismissals.size).toBe(1);
    expect([...dismissals.values()][0]?.dismissedBy).toBe("developer");
  });

  it("renders bounded existing explanations without echoing raw evidence or tokens", () => {
    const body = renderReviewFeedbackReply({
      deliveryId: "delivery-abc", action: "explain",
      finding: {
        ...finding,
        description: "The token is sk-ABCDEFGHIJKLMNOPQRSTUVWX and was used.",
        impact: "password=ultrasecret exposed.",
        title: "Sensitive bug"
      }
    });
    expect(body).toContain("**Evidence location:** src/orders.ts:17");
    expect(body).toContain("**Suggested fix:** Await the operation.");
    expect(body).toContain("[redacted]");
    expect(body).not.toContain("sk-ABCDEFGHIJKLMNOPQRSTUVWX");
    expect(body).not.toContain("ultrasecret");
    expect(body.length).toBeLessThan(1500);
    expect(body).not.toContain("agentPrompt");
  });

  it("reconciles exact bot marker and avoids duplicate POST", async () => {
    const { db, prepare, records } = fakeStore();
    await prepare();
    const client = fakeClient([
      { id: 5, body: createReviewFeedbackMarker("delivery-abc") + "\nprior reply",
        user: { login: "mergelens[bot]", type: "Bot" } }
    ]);
    expect(await dispatchReviewFeedbackReply({ deliveryId: "delivery-abc", db, client, now }))
      .toBe("replied");
    expect(client.createIssueComment).not.toHaveBeenCalled();
    expect(records.get("delivery-abc")?.githubReplyId).toBe("5");
    expect(await dispatchReviewFeedbackReply({ deliveryId: "delivery-abc", db, client, now }))
      .toBe("replied");
    expect(client.listIssueComments).toHaveBeenCalledOnce();
  });

  it("does not trust user-owned or unrelated bot markers", async () => {
    const { db, prepare } = fakeStore();
    await prepare();
    const marker = createReviewFeedbackMarker("delivery-abc");
    const client = fakeClient([
      { id: 3, body: marker, user: { login: "attacker", type: "User" } },
      { id: 4, body: marker, user: { login: "other[bot]", type: "Bot" } }
    ]);
    expect(await dispatchReviewFeedbackReply({ deliveryId: "delivery-abc", db, client, now }))
      .toBe("replied");
    expect(client.createIssueComment).toHaveBeenCalledOnce();
  });

  it("fences concurrent deliveries and retries an ambiguous POST with GET first", async () => {
    const { db, prepare, records } = fakeStore();
    await prepare();
    const client = fakeClient();
    vi.mocked(client.createIssueComment).mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ id: 902 });
    const [first, second] = await Promise.all([
      dispatchReviewFeedbackReply({ deliveryId: "delivery-abc", db, client, now }),
      dispatchReviewFeedbackReply({ deliveryId: "delivery-abc", db, client, now })
    ]);
    expect([first, second].sort()).toEqual(["pending", "pending"]);
    expect(client.createIssueComment).toHaveBeenCalledOnce();
    expect(records.get("delivery-abc")?.attempts).toBe(1);
    expect(await dispatchReviewFeedbackReply({
      deliveryId: "delivery-abc", db, client, now: new Date(now.getTime() + 5_000)
    })).toBe("replied");
    expect(client.listIssueComments).toHaveBeenCalledTimes(2);
    expect(client.createIssueComment).toHaveBeenCalledTimes(2);
  });

  it("fails closed on GitHub listing failure and retains durable reply for recovery", async () => {
    const { db, prepare, records } = fakeStore();
    await prepare();
    const client = fakeClient();
    vi.mocked(client.listIssueComments).mockRejectedValue(new Error("API offline"));
    expect(await dispatchReviewFeedbackReply({ deliveryId: "delivery-abc", db, client, now }))
      .toBe("pending");
    expect(client.createIssueComment).not.toHaveBeenCalled();
    expect(records.get("delivery-abc")?.status).toBe("pending");
  });

  it("recovers eligible pending replies independently with an injected client factory", async () => {
    const { db, prepare } = fakeStore();
    await prepare();
    const client = fakeClient();
    const createClient = vi.fn().mockResolvedValue(client);
    await expect(recoverReviewFeedbackReplies({ db, now, createClient }))
      .resolves.toEqual({ inspected: 1, replied: 1, pending: 0, failed: 0 });
    expect(createClient).toHaveBeenCalledWith(123456);
  });

  it("returns missing without outbound calls for unknown deliveries", async () => {
    const { db } = fakeStore();
    const client = fakeClient();
    await expect(dispatchReviewFeedbackReply({ deliveryId: "no-intent", db, client, now }))
      .resolves.toBe("missing");
    expect(client.listIssueComments).not.toHaveBeenCalled();
  });
});
