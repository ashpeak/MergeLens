import { describe, expect, it, vi } from "vitest";

import { fetchWithRateLimitRetry } from "./rate-limit.js";

describe("GitHub rate limit retry", () => {
  it("retries a secondary 403 with Retry-After even when core quota remains", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("secondary", {
        status: 403,
        headers: { "retry-after": "2", "x-ratelimit-remaining": "100" }
      }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const response = await fetchWithRateLimitRetry(
      "https://api.github.com/example",
      { method: "GET" },
      fetchImpl as typeof fetch,
      sleep
    );
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("retries GitHub secondary 403 identified only by its error message", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        message: "You have exceeded a secondary rate limit."
      }), { status: 403 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    await fetchWithRateLimitRetry("https://api.github.com/example", {}, fetchImpl as typeof fetch, sleep);
    expect(sleep).toHaveBeenCalledWith(5000);
  });

  it("does not retry an ordinary GitHub authorization failure", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ message: "Resource not accessible by integration" }),
      { status: 403 }
    ));
    const sleep = vi.fn();
    const response = await fetchWithRateLimitRetry(
      "https://api.github.com/example", {}, fetchImpl as typeof fetch, sleep
    );
    expect(response.status).toBe(403);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });
});
