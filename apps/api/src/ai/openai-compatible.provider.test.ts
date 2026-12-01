import { describe, expect, it, vi } from "vitest";

import {
  OpenAiCompatibleLlmProvider,
  OpenAiCompatibleProviderError,
  isPublicIpAddress,
  parsePublicChatCompletionsUrl
} from "./openai-compatible.provider.js";
import type { ReportGenerationInput } from "./prompt-builder.js";
import type { MergeLensReport } from "./report-schema.js";

const report: MergeLensReport = {
  summary: "Two routes updated.",
  riskLevel: "Medium",
  mainRisks: ["Changes in request handling."],
  affectedModules: ["routes"],
  suggestedTests: ["routes.test.ts"],
  reviewerChecklist: ["Check request validation."],
  possibleBreakingChanges: [],
  suggestedImprovements: ["Add integration coverage."],
  finalRecommendation: "Review before merging."
};

const input: ReportGenerationInput = {
  repository: { owner: "acme", name: "api", fullName: "acme/api" },
  pullRequest: { title: "Update route", author: "dev", baseBranch: "main", headBranch: "feat" },
  changeSummary: { changedFiles: 1, additions: 5, deletions: 1, riskTags: ["api-route"] },
  risk: { level: "Medium", score: 25, reasons: ["API route changed"] },
  affectedModules: ["routes"],
  suggestedTests: ["routes.test.ts"],
  selectedDiffSnippets: [],
  evidenceFindings: []
};

const config = {
  baseUrl: "https://api.vendor.com/v1",
  model: "company/model-2026",
  apiKey: "sk-test-private-token"
};

function completion(content: unknown, status = 200, finishReason = "stop") {
  return new Response(JSON.stringify({
    choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", content } }]
  }), { status, headers: { "content-type": "application/json" } });
}

function specialistResponse(candidateFindings: unknown[] = []) {
  return {
    summary: "Specialist review complete.",
    findings: [],
    candidateFindings,
    confidence: "high",
    recommendation: "Review the changed code."
  };
}

function provider(fetchImpl: typeof fetch, overrides: Partial<typeof config> = {}) {
  return new OpenAiCompatibleLlmProvider({ ...config, ...overrides }, {
    fetchImpl,
    resolveHostname: async () => ["104.18.1.1", "2606:4700::1111"]
  });
}

describe("OpenAI-compatible Chat Completions provider", () => {
  it("normalizes a base URL or an existing full endpoint without double-appending", () => {
    expect(parsePublicChatCompletionsUrl("https://api.vendor.com/v1").href).toBe(
      "https://api.vendor.com/v1/chat/completions"
    );
    expect(parsePublicChatCompletionsUrl("https://api.vendor.com/v1/chat/completions").href).toBe(
      "https://api.vendor.com/v1/chat/completions"
    );
  });

  it.each([
    "http://api.vendor.com/v1", "https://localhost/v1", "https://foo.local/v1",
    "https://internal.example/v1", "https://service.internal/v1", "https://api.vendor.com:8443/v1",
    "https://user:password@api.vendor.com/v1", "https://api.vendor.com/v1?key=secret",
    "https://api.vendor.com/v1#fragment", "https://api.vendor.com/\nprivate", "https://127.0.0.1/v1", "https://2130706433/v1",
    "https://10.1.2.3/v1", "https://169.254.169.254/latest", "https://[::1]/v1",
    "https://[::ffff:127.0.0.1]/v1", "https://[fe80::1]/v1", "https://[2002:c0a8:101::]/v1"
  ])("rejects unsafe URL %s before any network request", (url) => {
    expect(() => new OpenAiCompatibleLlmProvider({ ...config, baseUrl: url })).toThrow(
      /public HTTPS/
    );
  });

  it.each([
    ["8.8.8.8", true], ["1.1.1.1", true], ["10.0.0.1", false],
    ["100.64.1.2", false], ["172.31.2.3", false], ["192.168.0.3", false],
    ["192.0.2.5", false], ["198.51.100.10", false], ["203.0.113.40", false],
    ["224.0.0.1", false], ["2606:4700::1111", true], ["2001:4860:4860::8888", true],
    ["fd00::1", false], ["2001:db8::1", false], ["2001::1", false], ["::ffff:8.8.8.8", false]
  ])("classifies IP %s as public=%s", (address, allowed) => {
    expect(isPublicIpAddress(address)).toBe(allowed);
  });

  it("sends an authenticated, nonstreaming POST with strict JSON schema and parses the report", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(completion(JSON.stringify(report)));
    const resolver = vi.fn(async () => ["8.8.8.8"]);
    const adapter = new OpenAiCompatibleLlmProvider(config, {
      fetchImpl: fetchImpl as typeof fetch,
      resolveHostname: resolver
    });

    await expect(adapter.generateReport(input)).resolves.toEqual(report);
    expect(resolver).toHaveBeenCalledWith("api.vendor.com");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.vendor.com/v1/chat/completions");
    expect(options).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
    expect(options.headers).toMatchObject({ authorization: `Bearer ${config.apiKey}` });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(options.body));
    expect(body).toMatchObject({
      model: config.model,
      stream: false,
      response_format: { type: "json_schema", json_schema: { strict: true } }
    });
    expect(body.messages).toEqual([
      expect.objectContaining({ role: "system", content: expect.stringContaining("ONLY a JSON object") }),
      expect.objectContaining({ role: "user", content: expect.stringContaining("acme/api") })
    ]);
  });

  it("retries once without response_format for a provider rejecting strict JSON schema", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("unsupported schema", { status: 422 }))
      .mockResolvedValueOnce(completion([{ type: "text", text: `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }]));
    await expect(provider(fetchImpl as typeof fetch).generateReport(input)).resolves.toEqual(report);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const first = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body));
    const second = JSON.parse(String((fetchImpl.mock.calls[1] as [string, RequestInit])[1].body));
    expect(first.response_format).toBeDefined();
    expect(second.response_format).toBeUndefined();
  });

  it("runs all three specialist reviews and gives validated candidates to the final synthesis", async () => {
    const candidate = {
      title: "Open redirect", category: "security", severity: "high", path: "server/routes.ts",
      line: 42, evidence: "res.redirect(req.query.next)", problem: "Untrusted URL",
      impact: "Potential phishing", recommendation: "Validate target", confidence: 0.91
    };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(completion(JSON.stringify(specialistResponse([
        candidate,
        { ...candidate, title: "Low confidence", confidence: 0.4 },
        { ...candidate, title: "Wrong path", path: "not-in-diff.ts" }
      ]))))
      .mockResolvedValueOnce(completion(JSON.stringify(specialistResponse())))
      .mockResolvedValueOnce(completion(JSON.stringify(specialistResponse())))
      .mockResolvedValueOnce(completion(JSON.stringify(report)));

    const adapter = provider(fetchImpl as typeof fetch);
    const result = await adapter.generateReview({
      ...input,
      selectedDiffSnippets: [{ path: "server/routes.ts", patch: "+res.redirect(req.query.next)", riskTags: ["api-route"] }]
    });

    expect(result.report).toEqual(report);
    expect(result.specialistReviewPasses.map((pass) => pass.pass)).toEqual([
      "security", "correctness", "api-contract"
    ]);
    expect(result.specialistReviewPasses[0]?.candidateFindings).toEqual([candidate]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    const requests = fetchImpl.mock.calls.map((call) => JSON.parse(String((call as [string, RequestInit])[1].body)));
    expect(requests.slice(0, 3).every((request) => request.response_format.json_schema.name === "mergelens_specialist_review")).toBe(true);
    expect(requests[3]?.response_format.json_schema.name).toBe("mergelens_report");
    expect(requests[3]?.messages[1].content).toContain("Open redirect");
  });

  it("isolates malformed specialist responses and still generates the final report", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(completion(JSON.stringify({ nonsense: true })))
      .mockResolvedValueOnce(completion(JSON.stringify(specialistResponse())))
      .mockResolvedValueOnce(completion(JSON.stringify(specialistResponse())))
      .mockResolvedValueOnce(completion(JSON.stringify(report)));
    const result = await provider(fetchImpl as typeof fetch).generateReview(input);
    expect(result.specialistReviewPasses.map((pass) => pass.pass)).toEqual(["correctness", "api-contract"]);
    expect(result.report).toEqual(report);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("blocks DNS answers containing any local, reserved, or unresolvable addresses", async () => {
    const fetchImpl = vi.fn();
    for (const addresses of [["1.1.1.1", "10.2.3.4"], [], ["::1"], ["203.0.113.9"]]) {
      const adapter = new OpenAiCompatibleLlmProvider(config, {
        fetchImpl: fetchImpl as typeof fetch,
        resolveHostname: async () => addresses
      });
      await expect(adapter.generateReport(input)).rejects.toMatchObject({ code: "UNSAFE_ENDPOINT" });
    }
    const failed = new OpenAiCompatibleLlmProvider(config, {
      fetchImpl: fetchImpl as typeof fetch,
      resolveHostname: async () => { throw new Error(`DNS failed for ${config.apiKey}`); }
    });
    await expect(failed.generateReport(input)).rejects.toMatchObject({ code: "DNS_LOOKUP_FAILED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed completion", new Response("not-json")],
    ["empty choices", new Response(JSON.stringify({ choices: [] }))],
    ["null content", completion(null)],
    ["truncated output", completion(JSON.stringify(report), 200, "length")],
    ["tool-call output", completion(JSON.stringify(report), 200, "tool_calls")],
    ["non-assistant choice", new Response(JSON.stringify({ choices: [{ message: { role: "tool", content: JSON.stringify(report) } }] }))],
    ["invalid report shape", completion(JSON.stringify({ summary: "foo" }))],
    ["too large body", completion("x".repeat(1024 * 1024 + 1))]
  ])("rejects %s without echoing returned content", async (_description, reply) => {
    const fetchImpl = vi.fn().mockResolvedValue(reply);
    const error = await provider(fetchImpl as typeof fetch).generateReport(input).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(OpenAiCompatibleProviderError);
    expect(error).toMatchObject({ code: "INVALID_RESPONSE" });
    expect(String(error)).not.toContain("foo");
  });

  it("does not echo provider error bodies, rejected URLs, network errors or credentials", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(`key ${config.apiKey}`, { status: 401 }));
    const error = await provider(fetchImpl as typeof fetch).generateReport(input).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "HTTP_ERROR", httpStatus: 401 });
    expect(JSON.stringify({ message: error.message, code: error.code })).not.toContain(config.apiKey);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const transport = vi.fn().mockRejectedValue(new Error(`${config.apiKey} in request URL`));
    const transportError = await provider(transport as typeof fetch).generateReport(input).catch((failure: unknown) => failure);
    expect(transportError).toMatchObject({ code: "REQUEST_FAILED" });
    expect(String(transportError)).not.toContain(config.apiKey);
  });

  it("terminates even when mocked fetch ignores AbortSignal", async () => {
    const neverCompletes = vi.fn().mockImplementation(() => new Promise(() => undefined));
    const adapter = new OpenAiCompatibleLlmProvider({ ...config, timeoutMs: 15 }, {
      fetchImpl: neverCompletes as typeof fetch,
      resolveHostname: async () => ["1.1.1.1"]
    });
    await expect(adapter.generateReport(input)).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
    expect(neverCompletes).toHaveBeenCalledTimes(1);
  });

  it("rejects unsafe model, key, or other configuration without echoing values", () => {
    expect(() => new OpenAiCompatibleLlmProvider({ ...config, model: "\nsecret\r" })).toThrow(
      /configuration is invalid/
    );
    expect(() => new OpenAiCompatibleLlmProvider({ ...config, apiKey: "key\nsecret" })).toThrow(
      /configuration is invalid/
    );
    expect(() => new OpenAiCompatibleLlmProvider({ ...config, apiKey: "key\u0000secret" })).toThrow(
      /configuration is invalid/
    );
    expect(() => new OpenAiCompatibleLlmProvider({ ...config, timeoutMs: 0 })).toThrow(
      /configuration is invalid/
    );
  });

  it("tests a connection with one small synthetic, non-streamed completion and never returns model text", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(completion("response contains SECRET_PROMPT_OUTPUT"));
    const adapter = provider(fetchImpl as typeof fetch);
    await expect(adapter.testConnection()).resolves.toEqual({ status: "connected" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.vendor.com/v1/chat/completions");
    expect(options).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
    expect(options.headers).toMatchObject({ authorization: `Bearer ${config.apiKey}` });
    const body = JSON.parse(String(options.body));
    expect(body).toMatchObject({ model: config.model, max_tokens: 16, stream: false });
    expect(body.messages).toEqual([
      { role: "system", content: "This is a synthetic connection check. Reply OK." },
      { role: "user", content: "Ping." }
    ]);
    expect(JSON.stringify(body)).not.toContain("acme/api");
    expect(JSON.stringify(body)).not.toContain(config.apiKey);
  });

  it.each([401, 403, 404, 429, 500])("keeps provider HTTP %i body secret and exposes only status", async (status) => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(`provider secret=${config.apiKey}`, { status }));
    const error = await provider(fetchImpl as typeof fetch).testConnection().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "HTTP_ERROR", httpStatus: status });
    expect(String(error)).not.toContain(config.apiKey);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses an unsafe DNS answer before connection testing", async () => {
    const fetchImpl = vi.fn();
    const adapter = new OpenAiCompatibleLlmProvider(config, {
      fetchImpl: fetchImpl as typeof fetch,
      resolveHostname: async () => ["8.8.8.8", "127.0.0.1"]
    });
    await expect(adapter.testConnection()).rejects.toMatchObject({ code: "UNSAFE_ENDPOINT" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("bounds connection test output to 8 KiB and never echoes it", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(completion("PRIVATE_".repeat(2_000)));
    const error = await provider(fetchImpl as typeof fetch).testConnection().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "INVALID_RESPONSE" });
    expect(String(error)).not.toContain("PRIVATE_");
  });

  it("times out connection testing even if fetch ignores AbortSignal", async () => {
    const fetchImpl = vi.fn().mockImplementation(() => new Promise(() => undefined));
    const adapter = new OpenAiCompatibleLlmProvider({ ...config, timeoutMs: 10 }, {
      fetchImpl: fetchImpl as typeof fetch,
      resolveHostname: async () => ["1.1.1.1"]
    });
    await expect(adapter.testConnection()).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
