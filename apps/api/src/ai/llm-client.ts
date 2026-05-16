import { GoogleGenAI } from "@google/genai";
import { z } from "zod";

import { env } from "../config/env.js";
import { RiskLevel } from "../generated/prisma/enums.js";
import {
  buildReportPrompt,
  buildSpecialistReviewPrompt,
  type ReportGenerationInput,
  type SpecialistReviewPass,
  type SpecialistReviewPassName
} from "./prompt-builder.js";
import {
  createFallbackReport,
  fromReportRiskLevel,
  validateReviewForgeReport,
  type ReviewForgeReport
} from "./report-schema.js";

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
};

export type AiReportGenerationResult = {
  provider: LlmProviderName;
  report: ReviewForgeReport;
  isFallback: boolean;
  errorMessage?: string;
  specialistReviewPasses?: SpecialistReviewPass[];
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
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error(`LLM call timed out after ${timeoutMs}ms: ${label}`)),
        timeoutMs
      );
    })
  ]);
}

export class MockLlmProvider implements LlmProvider {
  readonly name = "mock" as const;

  async generateReport(input: ReportGenerationInput): Promise<ReviewForgeReport> {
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
      riskLevel: input.risk.level as ReviewForgeReport["riskLevel"],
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

const reviewForgeReportJsonSchema = {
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
  required: ["summary", "findings", "confidence", "recommendation"],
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
    confidence: {
      type: "string",
      enum: ["low", "medium", "high"]
    },
    recommendation: {
      type: "string"
    }
  },
  propertyOrdering: ["summary", "findings", "confidence", "recommendation"]
} as const;

const specialistReviewPasses: SpecialistReviewPassName[] = [
  "security",
  "correctness",
  "api-contract"
];

const specialistReviewPassSchema = z.object({
  summary: z.string().min(1),
  findings: z.array(z.string()),
  confidence: z.enum(["low", "medium", "high"]),
  recommendation: z.string().min(1)
});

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
        contents: `${prompt.system}\n\nReturn only valid JSON matching the ReviewForgeReport schema.\n\n${prompt.user}`,
        config: {
          temperature: 0.2,
          responseMimeType: "application/json",
          responseJsonSchema: reviewForgeReportJsonSchema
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

        return {
          pass,
          ...parsedPass
        } satisfies SpecialistReviewPass;
      })
    );

    const results: SpecialistReviewPass[] = [];

    for (const settled of settledResults) {
      if (settled.status === "fulfilled") {
        results.push(settled.value);
      } else {
        console.warn("Specialist review pass failed", {
          error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason)
        });
      }
    }

    return results;
  }
}

export function createLlmProvider(
  providerName: LlmProviderName = env.LLM_PROVIDER
): LlmProvider {
  switch (providerName) {
    case "mock":
      return new MockLlmProvider();
    case "vertex":
      return new VertexAiLlmProvider();
    case "gemini":
    case "openai":
    case "anthropic":
      return new UnsupportedLlmProvider(providerName);
  }
}

export async function generateReviewForgeReport(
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
    const report = validateReviewForgeReport(rawReport);

    return {
      provider: provider.name,
      report,
      isFallback: false,
      specialistReviewPasses: reviewResult.specialistReviewPasses
    };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown LLM report error";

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

