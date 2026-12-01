import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, GET, POST, PUT } from "./route";

const session = "mergelens_session=" + "A".repeat(43);
const id = "11111111-1111-4111-8111-111111111111";
const repositoryId = "22222222-2222-4222-8222-222222222222";
const secret = "sk-never-leak-this";

const savedCredential = {
  id,
  label: "My model",
  provider: "openai_compatible",
  baseUrl: "https://provider.example.net/v1",
  model: "test-model",
  hasApiKey: true,
  createdAt: "2026-10-25T00:00:00.000Z",
  updatedAt: "2026-10-25T00:00:00.000Z"
};

const context = (segments: string[]) => ({ params: Promise.resolve({ segments }) });

function clientRequest(method: string, options: {
  origin?: string | null;
  url?: string;
  cookie?: string | null;
  contentType?: string;
  secFetchSite?: string;
  body?: string;
} = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie !== null) headers.cookie = options.cookie ?? `${session}; unrelated_private_cookie=should-not-leak`;
  if (options.origin !== null && method !== "GET") headers.origin = options.origin ?? "https://app.example.net";
  if (options.contentType !== null && (method === "PUT" || method === "POST")) {
    headers["content-type"] = options.contentType ?? "application/json";
  }
  if (options.secFetchSite) headers["sec-fetch-site"] = options.secFetchSite;
  return new Request(options.url ?? "http://internal-next:3000/api/byok/credentials", {
    method,
    headers,
    ...(options.body !== undefined ? { body: options.body } : {})
  });
}

const success = (value: unknown, status = 200) =>
  Response.json(value, { status });

beforeEach(() => {
  vi.stubEnv("APP_BASE_URL", "https://app.example.net");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("BYOK same-origin Next transport", () => {
  it("forwards only the MergeLens session cookie and original public web Origin across internal hosts", async () => {
    const fetchMock = vi.fn().mockResolvedValue(success(savedCredential, 201));
    vi.stubGlobal("fetch", fetchMock);

    const request = clientRequest("POST", {
      body: JSON.stringify({ label: "My model", baseUrl: "https://provider.example.net/v1", model: "test-model", apiKey: secret })
    });
    const response = await POST(request, context(["credentials"]));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(savedCredential);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [destination, forwarded] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(destination).pathname).toBe("/api/byok/credentials");
    expect(forwarded.headers).toEqual(expect.objectContaining({
      cookie: session,
      origin: "https://app.example.net",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json"
    }));
    expect(JSON.stringify(forwarded.headers)).not.toContain("unrelated_private_cookie");
    expect(forwarded).toMatchObject({ redirect: "error", cache: "no-store", method: "POST" });
    expect(String(forwarded.body)).toContain(secret);
  });

  it("rejects mismatched or missing browser origins before an upstream call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const origin of ["https://attacker.example.net", "http://internal-next:3000", null]) {
      const response = await POST(clientRequest("POST", {
        origin,
        body: "{}"
      }), context(["credentials"]));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "invalid_request_origin" });
    }
    const fetchMetadata = await DELETE(clientRequest("DELETE", { secFetchSite: "cross-site" }), context(["credentials", id]));
    expect(fetchMetadata.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the public request origin without APP_BASE_URL in a same-host deployment", async () => {
    vi.stubEnv("APP_BASE_URL", "");
    const fetchMock = vi.fn().mockResolvedValue(success(savedCredential, 201));
    vi.stubGlobal("fetch", fetchMock);
    const response = await POST(clientRequest("POST", {
      url: "https://app.example.net/api/byok/credentials",
      body: "{}"
    }), context(["credentials"]));
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid API path, method or identifiers without contacting the API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const wrongPath = await GET(clientRequest("GET"), context(["../../auth", "me"]));
    const wrongId = await DELETE(clientRequest("DELETE"), context(["credentials", "not-a-uuid"]));
    const wrongMethod = await PUT(clientRequest("PUT", { body: "{}" }), context(["credentials"]));
    expect([wrongPath.status, wrongId.status, wrongMethod.status]).toEqual([404, 404, 404]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("permits only explicit POST to a saved credential test route", async () => {
    const fetchMock = vi.fn().mockResolvedValue(success({
      status: "connected", apiKey: secret, generatedText: secret
    }));
    vi.stubGlobal("fetch", fetchMock);
    const path = ["credentials", id, "test"];
    const disallowed = await GET(clientRequest("GET"), context(path));
    const wrongCredential = await POST(clientRequest("POST", { body: "{}" }),
      context(["credentials", "bad", "test"]));
    const wrongEndpoint = await POST(clientRequest("POST", { body: "{}" }),
      context(["credentials", id, "test", "extra"]));
    expect([disallowed.status, wrongCredential.status, wrongEndpoint.status]).toEqual([404, 404, 404]);
    expect(fetchMock).not.toHaveBeenCalled();

    const response = await POST(clientRequest("POST", { body: "{}" }), context(path));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "connected" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as [string])[0]).toContain(`/credentials/${id}/test`);
  });

  it("projects safe connection-test error statuses and bounded cooldown details", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(success({ error: "test_cooldown", retryAfterSeconds: 42, apiKey: secret }, 429))
      .mockResolvedValueOnce(success({ error: "provider_auth_failed", apiKey: secret }, 422))
      .mockResolvedValueOnce(success({ error: "provider_rate_limited", apiKey: secret }, 429));
    vi.stubGlobal("fetch", fetchMock);
    const url = context(["credentials", id, "test"]);
    const first = await POST(clientRequest("POST", { body: "{}" }), url);
    expect(first.status).toBe(429);
    expect(await first.json()).toEqual({ error: "test_cooldown", retryAfterSeconds: 42 });
    expect(first.headers.get("retry-after")).toBe("42");
    const second = await POST(clientRequest("POST", { body: "{}" }), url);
    expect(second.status).toBe(422);
    expect(await second.json()).toEqual({ error: "provider_auth_failed" });
    const third = await POST(clientRequest("POST", { body: "{}" }), url);
    expect(third.status).toBe(429);
    expect(await third.json()).toEqual({ error: "provider_rate_limited" });
  });

  it("rejects an unexpected connection-test result without reflecting model text", async () => {
    const fetchMock = vi.fn().mockResolvedValue(success({
      status: "unrecognized", generatedText: secret
    }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await POST(clientRequest("POST", { body: "{}" }), context(["credentials", id, "test"]));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "byok_request_failed" });
  });

  it("requires a single well-formed session token, rejects duplicate session cookies", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const cookie of [null, "unrelated_cookie=something", session + "; " + session, "mergelens_session=invalid!key"]) {
      const response = await GET(clientRequest("GET", { cookie }), context(["credentials"]));
      expect(response.status).toBe(401);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("filters any unexpected secret-bearing fields from successful credential metadata", async () => {
    const fetchMock = vi.fn().mockResolvedValue(success([{
      ...savedCredential,
      apiKey: secret,
      encryptedApiKey: secret,
      keyIv: secret,
      keyTag: secret,
      nestedSecret: { token: secret }
    }]));
    vi.stubGlobal("fetch", fetchMock);
    const response = await GET(clientRequest("GET"), context(["credentials"]));
    expect(response.status).toBe(200);
    const wireBody = await response.clone().text();
    expect(await response.json()).toEqual([savedCredential]);
    expect(wireBody).not.toContain(secret);
  });

  it("validates repository selection response and does not disclose provider extra fields", async () => {
    const fetchMock = vi.fn().mockResolvedValue(success({
      repositoryId, credentialId: id, apiKey: secret
    }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await PUT(clientRequest("PUT", { body: JSON.stringify({ credentialId: id }) }),
      context(["repositories", repositoryId, "selection"]));
    expect(await response.json()).toEqual({ repositoryId, credentialId: id });
  });

  it("refuses request bodies above 16 KiB before contacting the API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await POST(clientRequest("POST", { body: "X".repeat(16_385) }), context(["credentials"]));
    expect(response.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns only allowlisted error codes, never provider output or secrets", async () => {
    const fetchMock = vi.fn().mockResolvedValue(success({ error: `provider failed: ${secret}` }, 500));
    vi.stubGlobal("fetch", fetchMock);
    const response = await POST(clientRequest("POST", { body: "{}" }), context(["credentials"]));
    expect(response.status).toBe(500);
    const wireBody = await response.clone().text();
    expect(await response.json()).toEqual({ error: "byok_request_failed" });
    expect(wireBody).not.toContain(secret);
  });

  it("fails closed on malformed upstream success instead of reflecting unknown fields", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(success({ apiKey: secret })));
    const response = await GET(clientRequest("GET"), context(["credentials"]));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "byok_request_failed" });
  });

  it("rejects oversized upstream output without reflecting its contents", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(success({
      unexpected: "sk-private" + "x".repeat(512_001)
    })));
    const response = await GET(clientRequest("GET"), context(["credentials"]));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "byok_request_failed" });
  });

  it("refuses an unexpected content type for credential edits", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await PUT(clientRequest("PUT", { body: "{}", contentType: "text/plain" }),
      context(["credentials", id]));
    expect(response.status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not copy upstream failures into UI errors or console output", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error(`fetch failed: ${secret}`));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", fetchMock);
    try {
      const response = await GET(clientRequest("GET"), context(["credentials"]));
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "byok_request_failed" });
      expect(consoleSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
