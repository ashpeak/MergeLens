import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { z } from "zod";

import {
  buildCandidateCriticPrompt,
  buildReportPrompt,
  buildSpecialistReviewPrompt,
  type AiCandidateReviewFinding,
  type CandidateCriticVerdict,
  type ReportGenerationInput,
  type SpecialistReviewPass,
  type SpecialistReviewPassName
} from "./prompt-builder.js";
import { mergeLensReportSchema, type MergeLensReport } from "./report-schema.js";
import { pinnedHttpsFetch } from "./pinned-https-transport.js";

/** Explicit per-user configuration. Never read BYOK credentials from process.env. */
export type OpenAiCompatibleProviderConfig = {
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs?: number;
};

export type OpenAiCompatibleDependencies = {
  fetchImpl?: typeof fetch;
  resolveHostname?: (hostname: string) => Promise<readonly string[]>;
};

type ProviderErrorCode =
  | "INVALID_CONFIGURATION"
  | "UNSAFE_ENDPOINT"
  | "DNS_LOOKUP_FAILED"
  | "REQUEST_TIMEOUT"
  | "REQUEST_FAILED"
  | "HTTP_ERROR"
  | "INVALID_RESPONSE";

/** Error strings intentionally exclude URLs, API keys, model output and provider response bodies. */
export class OpenAiCompatibleProviderError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    readonly httpStatus?: number
  ) {
    const safeMessage = {
        INVALID_CONFIGURATION: "OpenAI-compatible provider configuration is invalid.",
        UNSAFE_ENDPOINT: "OpenAI-compatible endpoint must be public HTTPS.",
        DNS_LOOKUP_FAILED: "OpenAI-compatible endpoint DNS validation failed.",
        REQUEST_TIMEOUT: "OpenAI-compatible request timed out.",
        REQUEST_FAILED: "OpenAI-compatible request failed.",
        HTTP_ERROR: "OpenAI-compatible endpoint rejected the request.",
        INVALID_RESPONSE: "OpenAI-compatible endpoint returned an invalid report."
      }[code];
    super(code === "HTTP_ERROR" && httpStatus !== undefined
      ? `${safeMessage} (HTTP ${httpStatus})`
      : safeMessage);
    this.name = "OpenAiCompatibleProviderError";
  }
}

const configurationSchema = z.object({
  baseUrl: z.string().min(1).max(2048),
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:\-]{0,199}$/),
  apiKey: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/),
  timeoutMs: z.number().int().min(1).max(120_000).optional()
}).strict();

const maxResponseBytes = 1024 * 1024;

// Conservative global unicast check. Includes reserved/documentation/CGNAT ranges.
function isPublicIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }

  const [first, second, third] = parts;
  if (first === undefined || second === undefined || third === undefined) return false;
  return !(
    first === 0 || first === 10 || first === 127 || first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && (second === 0 || second === 168 || (second === 88 && third === 99))) ||
    (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) ||
    (first === 203 && second === 0 && third === 113)
  );
}

function isPublicIPv6(address: string): boolean {
  // Only native global unicast 2000::/3. This deliberately excludes mapped IPv4,
  // NAT64, 6to4, Teredo, link-local, ULA and other tunnel/transitional addresses.
  const groups = address.toLowerCase().split(":");
  const first = Number.parseInt(groups[0] ?? "", 16);
  const second = Number.parseInt(groups[1] || "0", 16);
  return Number.isFinite(first) && first >= 0x2000 && first <= 0x3fff &&
    !(first === 0x2001 && (second === 0 || second === 0x0db8)) &&
    first !== 0x2002;
}

export function isPublicIpAddress(address: string): boolean {
  if (isIP(address) === 4) return isPublicIPv4(address);
  if (isIP(address) === 6) return isPublicIPv6(address);
  return false;
}

const deniedHostSuffixes = [
  "localhost", ".localhost", ".local", ".internal", ".lan", ".home",
  ".home.arpa", ".test", ".invalid", ".example", ".onion"
];

/** Validation is performed before any fetch; redirects are always disabled. */
export function parsePublicChatCompletionsUrl(baseUrl: string): URL {
  let endpoint: URL;
  if (/[\u0000-\u0020\u007f]/.test(baseUrl)) {
    throw new OpenAiCompatibleProviderError("UNSAFE_ENDPOINT");
  }
  try {
    endpoint = new URL(baseUrl);
  } catch {
    throw new OpenAiCompatibleProviderError("UNSAFE_ENDPOINT");
  }

  if (
    endpoint.protocol !== "https:" ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    endpoint.port || !endpoint.hostname ||
    endpoint.hostname.endsWith(".") ||
    deniedHostSuffixes.some((suffix) => endpoint.hostname.toLowerCase().endsWith(suffix))
  ) {
    throw new OpenAiCompatibleProviderError("UNSAFE_ENDPOINT");
  }

  const hostname = endpoint.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) !== 0) {
    if (!isPublicIpAddress(hostname)) throw new OpenAiCompatibleProviderError("UNSAFE_ENDPOINT");
  } else if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(hostname)) {
    throw new OpenAiCompatibleProviderError("UNSAFE_ENDPOINT");
  }

  const existingPath = endpoint.pathname.replace(/\/+$/, "");
  endpoint.pathname = /\/chat\/completions$/.test(existingPath)
    ? existingPath
    : `${existingPath}/chat/completions`;
  return endpoint;
}

async function defaultResolveHostname(hostname: string): Promise<readonly string[]> {
  return (await lookup(hostname, { all: true, verbatim: true })).map((record) => record.address);
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new OpenAiCompatibleProviderError("REQUEST_TIMEOUT"));

  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new OpenAiCompatibleProviderError("REQUEST_TIMEOUT"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
}

async function assertPublicDestination(
  endpoint: URL,
  resolver: (hostname: string) => Promise<readonly string[]>,
  signal: AbortSignal
): Promise<readonly string[]> {
  const hostname = endpoint.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) !== 0) return [hostname];

  let addresses: readonly string[];
  try {
    addresses = await abortable(resolver(hostname), signal);
  } catch (error) {
    if (error instanceof OpenAiCompatibleProviderError) throw error;
    throw new OpenAiCompatibleProviderError("DNS_LOOKUP_FAILED");
  }

  // Fail closed if even one A/AAAA target is private or reserved.
  if (!addresses.length || addresses.some((address) => !isPublicIpAddress(address))) {
    throw new OpenAiCompatibleProviderError("UNSAFE_ENDPOINT");
  }
  return addresses;
}

async function readLimitedText(
  response: Response,
  signal: AbortSignal,
  byteLimit = maxResponseBytes
): Promise<string> {
  const declaredSize = Number(response.headers.get("content-length"));
  if (declaredSize > byteLimit) throw new OpenAiCompatibleProviderError("INVALID_RESPONSE");
  if (!response.body) throw new OpenAiCompatibleProviderError("INVALID_RESPONSE");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let result = "";
  try {
    while (true) {
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) return result + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > byteLimit) throw new OpenAiCompatibleProviderError("INVALID_RESPONSE");
      result += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

const responseSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.string().nullable().optional(),
    message: z.object({
      role: z.literal("assistant"),
      content: z.union([
        z.string(),
        z.array(z.object({ type: z.literal("text"), text: z.string() }))
      ]).nullable()
    })
  })).min(1)
});

function parseCompletionJson(raw: string): unknown {
  try {
    const response = responseSchema.parse(JSON.parse(raw));
    const choice = response.choices[0];
    if (!choice || ["length", "content_filter", "tool_calls", "function_call"].includes(choice.finish_reason ?? "")) {
      throw new Error("Incomplete completion");
    }
    const content = choice.message.content;
    const message = typeof content === "string"
      ? content
      : content?.map((part) => part.text).join("");
    if (!message) throw new Error("Empty completion");

    const trimmed = message.trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    return JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    // Never expose model output or parser/Zod messages: output may repeat credentials.
    throw new OpenAiCompatibleProviderError("INVALID_RESPONSE");
  }
}

function parseValidatedCompletion<T>(raw: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(parseCompletionJson(raw));
  } catch {
    throw new OpenAiCompatibleProviderError("INVALID_RESPONSE");
  }
}

const reportJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    riskLevel: { type: "string", enum: ["Low", "Medium", "High", "Critical"] },
    mainRisks: { type: "array", items: { type: "string" } },
    affectedModules: { type: "array", items: { type: "string" } },
    suggestedTests: { type: "array", items: { type: "string" } },
    reviewerChecklist: { type: "array", items: { type: "string" } },
    possibleBreakingChanges: { type: "array", items: { type: "string" } },
    suggestedImprovements: { type: "array", items: { type: "string" } },
    finalRecommendation: { type: "string" }
  },
  required: [
    "summary", "riskLevel", "mainRisks", "affectedModules", "suggestedTests",
    "reviewerChecklist", "possibleBreakingChanges", "suggestedImprovements", "finalRecommendation"
  ]
} as const;

const specialistPassNames: SpecialistReviewPassName[] = ["security", "correctness", "api-contract"];

const specialistPassSchema = z.object({
  summary: z.string().min(1),
  findings: z.array(z.string()),
  candidateFindings: z.array(z.object({
    title: z.string().min(1),
    category: z.enum(["security", "correctness", "api-contract"]),
    severity: z.enum(["critical", "high", "medium", "low"]),
    path: z.string().min(1),
    line: z.number().int().positive(),
    evidence: z.string().min(1),
    problem: z.string().min(1),
    impact: z.string().min(1),
    recommendation: z.string().min(1),
    confidence: z.number().min(0).max(1)
  })).default([]),
  confidence: z.enum(["low", "medium", "high"]),
  recommendation: z.string().min(1)
});

const specialistPassJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "findings", "candidateFindings", "confidence", "recommendation"],
  properties: {
    summary: { type: "string" },
    findings: { type: "array", items: { type: "string" } },
    candidateFindings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "title", "category", "severity", "path", "line", "evidence",
          "problem", "impact", "recommendation", "confidence"
        ],
        properties: {
          title: { type: "string" },
          category: { type: "string", enum: ["security", "correctness", "api-contract"] },
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          path: { type: "string" },
          line: { type: "integer" },
          evidence: { type: "string" },
          problem: { type: "string" },
          impact: { type: "string" },
          recommendation: { type: "string" },
          confidence: { type: "number" }
        }
      }
    },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    recommendation: { type: "string" }
  }
} as const;

const candidateCriticSchema = z.object({
  verdicts: z.array(z.object({
    path: z.string().min(1),
    line: z.number().int().positive(),
    category: z.enum(["security", "correctness", "api-contract"]),
    supported: z.boolean(),
    reason: z.string().min(4).max(600)
  })).max(10)
});

const candidateCriticJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "category", "supported", "reason"],
        properties: {
          path: { type: "string" },
          line: { type: "integer" },
          category: { type: "string", enum: ["security", "correctness", "api-contract"] },
          supported: { type: "boolean" },
          reason: { type: "string" }
        }
      }
    }
  }
} as const;

/** OpenAI-format Chat Completions only. No proprietary vendor endpoints or SDK. */
export class OpenAiCompatibleLlmProvider {
  readonly name = "openai" as const;
  private readonly endpoint: URL;
  private readonly config: Readonly<Required<OpenAiCompatibleProviderConfig>>;
  private readonly fetchImpl?: typeof fetch;
  private readonly resolveHostname: (hostname: string) => Promise<readonly string[]>;

  constructor(config: OpenAiCompatibleProviderConfig, dependencies: OpenAiCompatibleDependencies = {}) {
    const validated = configurationSchema.safeParse(config);
    if (!validated.success) throw new OpenAiCompatibleProviderError("INVALID_CONFIGURATION");
    this.endpoint = parsePublicChatCompletionsUrl(validated.data.baseUrl);
    this.config = { ...validated.data, timeoutMs: validated.data.timeoutMs ?? 90_000 };
    // Injected fetch is only for deterministic tests. Production uses a
    // direct HTTPS transport pinned to the public DNS result validated above.
    this.fetchImpl = dependencies.fetchImpl;
    this.resolveHostname = dependencies.resolveHostname ?? defaultResolveHostname;
  }

  private sendRequest(init: RequestInit, addresses: readonly string[]) {
    return this.fetchImpl
      ? this.fetchImpl(this.endpoint.href, init)
      : pinnedHttpsFetch(this.endpoint.href, init, addresses);
  }

  /** Explicit opt-in probe: synthetic text only, at most 16 completion tokens. */
  async testConnection(): Promise<{ status: "connected" }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(this.config.timeoutMs, 12_000));

    try {
      const publicAddresses = await assertPublicDestination(
        this.endpoint, this.resolveHostname, controller.signal
      );
      let response: Response;
      try {
        response = await abortable(this.sendRequest({
          method: "POST",
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json",
            accept: "application/json"
          },
          body: JSON.stringify({
            model: this.config.model,
            stream: false,
            max_tokens: 16,
            messages: [
              { role: "system", content: "This is a synthetic connection check. Reply OK." },
              { role: "user", content: "Ping." }
            ]
          }),
          signal: controller.signal,
          redirect: "error",
          referrerPolicy: "no-referrer",
          cache: "no-store"
        }, publicAddresses), controller.signal);
      } catch {
        if (controller.signal.aborted) throw new OpenAiCompatibleProviderError("REQUEST_TIMEOUT");
        throw new OpenAiCompatibleProviderError("REQUEST_FAILED");
      }

      if (!response.ok) throw new OpenAiCompatibleProviderError("HTTP_ERROR", response.status);

      try {
        const result = responseSchema.parse(JSON.parse(
          await readLimitedText(response, controller.signal, 8_192)
        ));
        const choice = result.choices[0];
        if (!choice || ["length", "content_filter", "tool_calls", "function_call"].includes(choice.finish_reason ?? "")) {
          throw new Error("Incomplete completion");
        }
        const content = choice.message.content;
        const textContent = typeof content === "string" ? content :
          content?.map((part) => part.text).join("");
        if (typeof textContent !== "string" || !textContent.trim()) {
          throw new Error("Missing assistant content");
        }
      } catch (error) {
        if (controller.signal.aborted) throw new OpenAiCompatibleProviderError("REQUEST_TIMEOUT");
        if (error instanceof OpenAiCompatibleProviderError) throw error;
        throw new OpenAiCompatibleProviderError("INVALID_RESPONSE");
      }

      // Never expose the model's response, even for a successful probe.
      return { status: "connected" };
    } catch (error) {
      if (controller.signal.aborted) throw new OpenAiCompatibleProviderError("REQUEST_TIMEOUT");
      if (error instanceof OpenAiCompatibleProviderError) throw error;
      throw new OpenAiCompatibleProviderError("REQUEST_FAILED");
    } finally {
      clearTimeout(timeout);
    }
  }

  async generateReport(input: ReportGenerationInput): Promise<MergeLensReport> {
    const prompt = buildReportPrompt(input);
    const messages = [
      { role: "system", content: `${prompt.system} Return ONLY a JSON object matching the report schema.` },
      { role: "user", content: prompt.user }
    ];

    return this.jsonCompletion(messages, "mergelens_report", reportJsonSchema, mergeLensReportSchema);
  }

  /** Mirrors Vertex's three reviewer passes, followed by structured report synthesis. */
  async generateReview(input: ReportGenerationInput): Promise<{
    report: MergeLensReport;
    specialistReviewPasses: SpecialistReviewPass[];
  }> {
    const settled = await Promise.allSettled(specialistPassNames.map(async (pass) => {
      const prompt = buildSpecialistReviewPrompt(input, pass);
      const parsed = await this.jsonCompletion(
        [
          { role: "system", content: `${prompt.system} Return ONLY a JSON object matching the specialist pass schema.` },
          { role: "user", content: prompt.user }
        ],
        "mergelens_specialist_review",
        specialistPassJsonSchema,
        specialistPassSchema
      );

      const changedPaths = new Set(input.selectedDiffSnippets.map((snippet) => snippet.path));
      return {
        pass,
        ...parsed,
        // Downstream verifier must still match the actual added line and evidence.
        candidateFindings: parsed.candidateFindings.filter((finding) =>
          finding.category === pass && finding.confidence >= 0.75 && changedPaths.has(finding.path)
        )
      } satisfies SpecialistReviewPass;
    }));

    // An unsupported/malformed specialist response must not prevent the other passes
    // or the main report. Never log upstream errors containing user-provided data.
    const specialistReviewPasses = settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : []
    );
    const report = await this.generateReport({ ...input, specialistReviewPasses });
    return { report, specialistReviewPasses };
  }

  async verifyCandidates(
    input: ReportGenerationInput,
    candidates: AiCandidateReviewFinding[]
  ): Promise<CandidateCriticVerdict[]> {
    const prompt = buildCandidateCriticPrompt(input, candidates);
    const parsed = await this.jsonCompletion(
      [
        { role: "system", content: prompt.system + " Return ONLY a valid JSON object." },
        { role: "user", content: prompt.user }
      ],
      "mergelens_candidate_critic",
      candidateCriticJsonSchema,
      candidateCriticSchema
    );
    return parsed.verdicts;
  }

  private async jsonCompletion<T>(
    messages: Array<{ role: string; content: string }>,
    schemaName: string,
    jsonSchema: object,
    schema: z.ZodType<T>
  ): Promise<T> {
    try {
      return await this.complete(messages, true, schemaName, jsonSchema, schema);
    } catch (error) {
      // Some OpenAI-compatible implementations reject json_schema support.
      // Retry once with plain JSON instructions; still validate against the same schema.
      if (error instanceof OpenAiCompatibleProviderError && error.code === "HTTP_ERROR" &&
          (error.httpStatus === 400 || error.httpStatus === 422)) {
        return this.complete(messages, false, schemaName, jsonSchema, schema);
      }
      throw error;
    }
  }

  private async complete<T>(
    messages: Array<{ role: string; content: string }>,
    structured: boolean,
    schemaName: string,
    jsonSchema: object,
    schema: z.ZodType<T>
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const publicAddresses = await assertPublicDestination(
        this.endpoint, this.resolveHostname, controller.signal
      );
      const body = JSON.stringify({
        model: this.config.model,
        messages,
        stream: false,
        temperature: 0.2,
        ...(structured ? {
          response_format: {
            type: "json_schema",
            json_schema: { name: schemaName, strict: true, schema: jsonSchema }
          }
        } : {})
      });

      let response: Response;
      try {
        response = await abortable(this.sendRequest({
          method: "POST",
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json",
            accept: "application/json"
          },
          body,
          signal: controller.signal,
          redirect: "error",
          referrerPolicy: "no-referrer",
          cache: "no-store"
        }, publicAddresses), controller.signal);
      } catch (error) {
        if (controller.signal.aborted) throw new OpenAiCompatibleProviderError("REQUEST_TIMEOUT");
        if (error instanceof OpenAiCompatibleProviderError) throw error;
        throw new OpenAiCompatibleProviderError("REQUEST_FAILED");
      }

      if (!response.ok) {
        // Status only: response headers and body may contain echoed credentials.
        throw new OpenAiCompatibleProviderError("HTTP_ERROR", response.status);
      }
      return parseValidatedCompletion(await readLimitedText(response, controller.signal), schema);
    } catch (error) {
      if (controller.signal.aborted) throw new OpenAiCompatibleProviderError("REQUEST_TIMEOUT");
      if (error instanceof OpenAiCompatibleProviderError) throw error;
      throw new OpenAiCompatibleProviderError("REQUEST_FAILED");
    } finally {
      clearTimeout(timeout);
    }
  }
}
