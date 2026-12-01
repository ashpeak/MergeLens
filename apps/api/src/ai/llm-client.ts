import { GoogleGenAI } from "@google/genai";
import { z } from "zod";

import { env } from "../config/env.js";
import { RiskLevel } from "../generated/prisma/enums.js";
import {
  buildReportPrompt,
  buildCandidateCriticPrompt,
  buildSpecialistReviewPrompt,
  type AiCandidateReviewFinding,
  type CandidateCriticVerdict,
  type ReportGenerationInput,
  type SpecialistReviewPass,
  type SpecialistReviewPassName
} from "./prompt-builder.js";
import {
  createFallbackReport,
  fromReportRiskLevel,
  toReportRiskLevel,
  validateMergeLensReport,
  type MergeLensReport
} from "./report-schema.js";
import {
  OpenAiCompatibleLlmProvider,
  OpenAiCompatibleProviderError,
  type OpenAiCompatibleDependencies,
  type OpenAiCompatibleProviderConfig
} from "./openai-compatible.provider.js";

export type LlmProviderName =
  | "mock"
  | "vertex"
  | "gemini"
  | "openai"
  | "anthropic";

export type LlmProvider = {
  name: LlmProviderName;
  generateReport(input: ReportGenerationInput): Promise<unknown>;
  generateReview?(
    input: ReportGenerationInput
  ): Promise<{
    report: unknown;
    specialistReviewPasses?: SpecialistReviewPass[];
  }>;
  verifyCandidates?(
    input: ReportGenerationInput,
    candidates: AiCandidateReviewFinding[]
  ): Promise<CandidateCriticVerdict[]>;
};

export type CreateLlmProviderOptions = {
  /** Explicitly supplied per-user BYOK configuration; never inferred from environment keys. */
  openAiCompatible?: OpenAiCompatibleProviderConfig;
  compatibleDependencies?: OpenAiCompatibleDependencies;
};

export type AiReportGenerationResult = {
  provider: LlmProviderName;
  report: MergeLensReport;
  isFallback: boolean;
  errorMessage?: string;
  specialistReviewPasses?: SpecialistReviewPass[];
  /** Critic filtering does not independently reproduce a bug. */
  candidateCritic?: { proposed: number; retained: number; completed: boolean };
};

type GoogleGenAiClient = {
  models: {
    generateContent(input: {
      model: string;
      contents: string;
      config?: {
        temperature?: number;
        responseMimeType?: string;
        responseJsonSchema?: unknown;
      };
    }): Promise<{
      text?: string;
    }>;
  };
};

const llmCallTimeoutMs = 90_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`LLM call timed out after ${timeoutMs}ms: ${label}`)),
        timeoutMs
      );
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Never embed SDK errors, model output or validation details in a PR report. */
function publicLlmFailureReason(error: unknown, provider: LlmProvider): string {
  if (error instanceof OpenAiCompatibleProviderError) {
    return error.message;
  }
  if (error instanceof z.ZodError) {
    return "AI report failed schema validation.";
  }
  if (provider instanceof UnsupportedLlmProvider) {
    return "Selected AI provider is not implemented yet.";
  }
  if (error instanceof Error && error.message.startsWith("LLM call timed out")) {
    return "AI provider request timed out.";
  }
  return "AI provider request failed or returned an invalid response.";
}

export class MockLlmProvider implements LlmProvider {
  readonly name = "mock" as const;

  async generateReport(input: ReportGenerationInput): Promise<MergeLensReport> {
    const mainRisks =
      input.risk.reasons.length > 0
        ? input.risk.reasons
        : ["No deterministic risk findings were produced."];
    const affectedModules =
      input.affectedModules.length > 0
        ? input.affectedModules
        : ["No specific modules identified."];
    const suggestedTests =
      input.suggestedTests.length > 0
        ? input.suggestedTests
        : ["Run the repository's standard test suite for the changed areas."];

    return {
      summary: `${input.repository.fullName} PR changes ${input.changeSummary.changedFiles} file(s) with ${input.changeSummary.additions} additions and ${input.changeSummary.deletions} deletions. Deterministic analysis rates this as ${input.risk.level} risk.`,
      riskLevel: input.risk.level as MergeLensReport["riskLevel"],
      mainRisks,
      affectedModules,
      suggestedTests,
      reviewerChecklist: [
        "Review the highest-risk changed files first.",
        "Confirm tests cover each production behavior change.",
        "Check migrations, config, and dependency changes before merge."
      ],
      possibleBreakingChanges:
        input.risk.reasons.length > 0
          ? input.risk.reasons
          : ["No obvious breaking-change signals were detected."],
      suggestedImprovements: [
        "Keep unrelated changes out of this PR.",
        "Add focused regression tests around the changed risk areas."
      ],
      finalRecommendation:
        input.risk.level === "High" || input.risk.level === "Critical"
          ? "Review carefully and require relevant tests to pass before merging."
          : "Proceed after normal review and successful tests."
    };
  }
}

class UnsupportedLlmProvider implements LlmProvider {
  constructor(readonly name: Exclude<LlmProviderName, "mock" | "vertex">) {}

  async generateReport(): Promise<never> {
    throw new Error(
      `${this.name} provider adapter is not implemented yet. Use LLM_PROVIDER=vertex for real local AI generation or LLM_PROVIDER=mock only for explicit tests and demo paths.`
    );
  }
}

function extractJsonFromText(text: string) {
  const trimmedText = text.trim();
  const fencedMatch = trimmedText.match(/```(?:json)?\s*([\s\S]*?)```/);
  const jsonText = fencedMatch?.[1] ?? trimmedText;

  return JSON.parse(jsonText);
}

const mergeLensReportJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "summary",
    "riskLevel",
    "mainRisks",
    "affectedModules",
    "suggestedTests",
    "reviewerChecklist",
    "possibleBreakingChanges",
    "suggestedImprovements",
    "finalRecommendation"
  ],
  properties: {
    summary: {
      type: "string"
    },
    riskLevel: {
      type: "string",
      enum: ["Low", "Medium", "High", "Critical"]
    },
    mainRisks: {
      type: "array",
      items: {
        type: "string"
      }
    },
    affectedModules: {
      type: "array",
      items: {
        type: "string"
      }
    },
    suggestedTests: {
      type: "array",
      items: {
        type: "string"
      }
    },
    reviewerChecklist: {
      type: "array",
      items: {
        type: "string"
      }
    },
    possibleBreakingChanges: {
      type: "array",
      items: {
        type: "string"
      }
    },
    suggestedImprovements: {
      type: "array",
      items: {
        type: "string"
      }
    },
    finalRecommendation: {
      type: "string"
    }
  },
  propertyOrdering: [
    "summary",
    "riskLevel",
    "mainRisks",
    "affectedModules",
    "suggestedTests",
    "reviewerChecklist",
    "possibleBreakingChanges",
    "suggestedImprovements",
    "finalRecommendation"
  ]
} as const;

const specialistReviewPassJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "summary",
    "findings",
    "candidateFindings",
    "confidence",
    "recommendation"
  ],
  properties: {
    summary: {
      type: "string"
    },
    findings: {
      type: "array",
      items: {
        type: "string"
      }
    },
    candidateFindings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "title",
          "category",
          "severity",
          "path",
          "line",
          "evidence",
          "problem",
          "impact",
          "recommendation",
          "confidence"
        ],
        properties: {
          title: {
            type: "string"
          },
          category: {
            type: "string",
            enum: ["security", "correctness", "api-contract"]
          },
          severity: {
            type: "string",
            enum: ["critical", "high", "medium", "low"]
          },
          path: {
            type: "string"
          },
          line: {
            type: "number"
          },
          evidence: {
            type: "string"
          },
          problem: {
            type: "string"
          },
          impact: {
            type: "string"
          },
          recommendation: {
            type: "string"
          },
          confidence: {
            type: "number"
          }
        },
        propertyOrdering: [
          "title",
          "category",
          "severity",
          "path",
          "line",
          "evidence",
          "problem",
          "impact",
          "recommendation",
          "confidence"
        ]
      }
    },
    confidence: {
      type: "string",
      enum: ["low", "medium", "high"]
    },
    recommendation: {
      type: "string"
    }
  },
  propertyOrdering: [
    "summary",
    "findings",
    "candidateFindings",
    "confidence",
    "recommendation"
  ]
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

const specialistReviewPasses: SpecialistReviewPassName[] = [
  "security",
  "correctness",
  "api-contract"
];

const specialistReviewPassSchema = z.object({
  summary: z.string().min(1),
  findings: z.array(z.string()),
  candidateFindings: z
    .array(
      z.object({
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
      })
    )
    .default([]),
  confidence: z.enum(["low", "medium", "high"]),
  recommendation: z.string().min(1)
});

function gateCandidateFindings(
  input: ReportGenerationInput,
  pass: SpecialistReviewPassName,
  parsedPass: z.infer<typeof specialistReviewPassSchema>
) {
  const changedSnippetPaths = new Set(
    input.selectedDiffSnippets.map((snippet) => snippet.path)
  );

  return parsedPass.candidateFindings.filter(
    (finding) =>
      finding.category === pass &&
      finding.confidence >= 0.75 &&
      changedSnippetPaths.has(finding.path)
  );
}

export class VertexAiLlmProvider implements LlmProvider {
  readonly name = "vertex" as const;

  constructor(
    private readonly options: {
      projectId?: string;
      location?: string;
      model?: string;
      client?: GoogleGenAiClient;
    } = {}
  ) {}

  async generateReport(input: ReportGenerationInput): Promise<unknown> {
    const config = this.getConfig();
    const prompt = buildReportPrompt(input);
    const client = this.getClient(config);
    const response = await withTimeout(
      client.models.generateContent({
        model: config.model,
        contents: `${prompt.system}\n\nReturn only valid JSON matching the MergeLensReport schema.\n\n${prompt.user}`,
        config: {
          temperature: 0.2,
          responseMimeType: "application/json",
          responseJsonSchema: mergeLensReportJsonSchema
        }
      }),
      llmCallTimeoutMs,
      "generateReport"
    );
    const text = response.text;

    if (!text) {
      throw new Error("Google Gen AI response did not include report text.");
    }

    return extractJsonFromText(text);
  }

  async generateReview(input: ReportGenerationInput) {
    const specialistResults = await this.generateSpecialistReviewPasses(input);
    const report = await this.generateReport({
      ...input,
      specialistReviewPasses: specialistResults
    });

    return {
      report,
      specialistReviewPasses: specialistResults
    };
  }

  async verifyCandidates(
    input: ReportGenerationInput,
    candidates: AiCandidateReviewFinding[]
  ): Promise<CandidateCriticVerdict[]> {
    const config = this.getConfig();
    const prompt = buildCandidateCriticPrompt(input, candidates);
    const response = await withTimeout(
      this.getClient(config).models.generateContent({
        model: config.model,
        contents: prompt.system + "\n\nReturn only valid JSON.\n\n" + prompt.user,
        config: {
          temperature: 0,
          responseMimeType: "application/json",
          responseJsonSchema: candidateCriticJsonSchema
        }
      }),
      llmCallTimeoutMs,
      "candidate-critic"
    );
    if (!response.text) return [];
    return candidateCriticSchema.parse(extractJsonFromText(response.text)).verdicts;
  }

  private getConfig() {
    const projectId =
      this.options.projectId ||
      env.GOOGLE_CLOUD_PROJECT ||
      env.VERTEX_AI_PROJECT_ID;
    const location =
      this.options.location ||
      env.GOOGLE_CLOUD_LOCATION ||
      env.VERTEX_AI_LOCATION ||
      "global";
    const model =
      this.options.model ||
      env.GOOGLE_GENAI_MODEL ||
      env.VERTEX_AI_MODEL ||
      "gemini-2.5-pro";

    if (!projectId) {
      throw new Error(
        "GOOGLE_CLOUD_PROJECT is required when LLM_PROVIDER=vertex."
      );
    }

    return {
      projectId,
      location,
      model
    };
  }

  private getClient(config: { projectId: string; location: string }) {
    return (
      this.options.client ??
      new GoogleGenAI({
        vertexai: true,
        project: config.projectId,
        location: config.location,
        apiVersion: "v1"
      })
    );
  }

  private async generateSpecialistReviewPasses(input: ReportGenerationInput) {
    const config = this.getConfig();
    const client = this.getClient(config);

    const settledResults = await Promise.allSettled(
      specialistReviewPasses.map(async (pass) => {
        const prompt = buildSpecialistReviewPrompt(input, pass);
        const response = await withTimeout(
          client.models.generateContent({
            model: config.model,
            contents: `${prompt.system}\n\nReturn only valid JSON matching the specialist review pass schema.\n\n${prompt.user}`,
            config: {
              temperature: 0.1,
              responseMimeType: "application/json",
              responseJsonSchema: specialistReviewPassJsonSchema
            }
          }),
          llmCallTimeoutMs,
          `specialist-${pass}`
        );
        const text = response.text;

        if (!text) {
          throw new Error(`Google Gen AI ${pass} pass did not include text.`);
        }

        const parsedPass = specialistReviewPassSchema.parse(
          extractJsonFromText(text)
        );
        const candidateFindings = gateCandidateFindings(
          input,
          pass,
          parsedPass
        );

        return {
          pass,
          ...parsedPass,
          candidateFindings
        } satisfies SpecialistReviewPass;
      })
    );

    const results: SpecialistReviewPass[] = [];

    for (const settled of settledResults) {
      if (settled.status === "fulfilled") {
        results.push(settled.value);
      } else {
        console.warn("Specialist review pass failed", {
          reason: settled.reason instanceof z.ZodError ? "invalid_schema" : "provider_call_failed"
        });
      }
    }

    return results;
  }
}

export function createLlmProvider(
  providerName: LlmProviderName = env.LLM_PROVIDER,
  options: CreateLlmProviderOptions = {}
): LlmProvider {
  switch (providerName) {
    case "mock":
      return new MockLlmProvider();
    case "vertex":
      return new VertexAiLlmProvider();
    case "openai":
      return options.openAiCompatible
        ? new OpenAiCompatibleLlmProvider(options.openAiCompatible, options.compatibleDependencies)
        : new UnsupportedLlmProvider("openai");
    case "gemini":
    case "anthropic":
      return new UnsupportedLlmProvider(providerName);
  }
}

export async function generateMergeLensReport(
  input: ReportGenerationInput,
  provider: LlmProvider = createLlmProvider()
): Promise<AiReportGenerationResult> {
  try {
    const reviewResult = provider.generateReview
      ? await provider.generateReview(input)
      : {
          report: await provider.generateReport(input),
          specialistReviewPasses: undefined
        };
    const rawReport = reviewResult.report;
    const report = validateMergeLensReport(rawReport);
    // The model may produce a valid but incorrect risk level. Keep the
    // deterministic assessment authoritative for every provider.
    report.riskLevel = toReportRiskLevel(fromReportRiskLevel(input.risk.level));

    const originalPasses = reviewResult.specialistReviewPasses ?? [];
    const proposedCandidates = originalPasses.flatMap((pass) =>
      pass.candidateFindings ?? []).slice(0, 10);
    let criticCompleted = proposedCandidates.length === 0;
    let verdicts: CandidateCriticVerdict[] = [];
    if (proposedCandidates.length > 0 && provider.verifyCandidates) {
      try {
        verdicts = await withTimeout(
          provider.verifyCandidates(input, proposedCandidates),
          60_000,
          "candidate-critic"
        );
        criticCompleted = true;
      } catch {
        // Failure of corroboration must never promote AI-only claims to inline
        // findings. The deterministic report still succeeds.
      }
    }
    const verifiedKeys = new Set(verdicts
      .filter((verdict) => verdict.supported && verdict.reason.trim().length >= 12)
      .map((verdict) => [verdict.path, verdict.line, verdict.category].join("|")));
    const specialistReviewPasses = originalPasses.map((pass) => ({
      ...pass,
      candidateFindings: (pass.candidateFindings ?? []).filter((candidate) =>
        verifiedKeys.has([candidate.path, candidate.line, candidate.category].join("|"))
      )
    }));

    return {
      provider: provider.name,
      report,
      isFallback: false,
      specialistReviewPasses: reviewResult.specialistReviewPasses
        ? specialistReviewPasses
        : undefined,
      candidateCritic: {
        proposed: proposedCandidates.length,
        retained: specialistReviewPasses.reduce((sum, pass) =>
          sum + (pass.candidateFindings?.length ?? 0), 0),
        completed: criticCompleted
      }
    };
  } catch (error) {
    const errorMessage = publicLlmFailureReason(error, provider);

    return {
      provider: provider.name,
      report: createFallbackReport({
        riskLevel: fromReportRiskLevel(input.risk.level),
        riskReasons: input.risk.reasons,
        affectedModules: input.affectedModules,
        suggestedTests: input.suggestedTests,
        errorMessage
      }),
      isFallback: true,
      errorMessage
    };
  }
}
