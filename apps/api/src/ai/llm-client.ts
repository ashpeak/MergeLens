import { env } from "../config/env.js";
import { RiskLevel } from "../generated/prisma/enums.js";
import { buildReportPrompt, type ReportGenerationInput } from "./prompt-builder.js";
import { createGoogleAccessToken } from "./google-auth.js";
import {
  createFallbackReport,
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
};

export type AiReportGenerationResult = {
  provider: LlmProviderName;
  report: ReviewForgeReport;
  isFallback: boolean;
  errorMessage?: string;
};

function toDatabaseRiskLevel(level: string): RiskLevel {
  switch (level) {
    case "Critical":
      return RiskLevel.CRITICAL;
    case "High":
      return RiskLevel.HIGH;
    case "Medium":
      return RiskLevel.MEDIUM;
    case "Low":
    default:
      return RiskLevel.LOW;
  }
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

export class VertexAiLlmProvider implements LlmProvider {
  readonly name = "vertex" as const;

  constructor(
    private readonly options: {
      projectId?: string;
      location?: string;
      model?: string;
      accessToken?: string;
      fetchImpl?: typeof fetch;
    } = {}
  ) {}

  async generateReport(input: ReportGenerationInput): Promise<unknown> {
    const projectId = this.options.projectId ?? env.VERTEX_AI_PROJECT_ID;
    const location = this.options.location ?? env.VERTEX_AI_LOCATION;
    const model = this.options.model ?? env.VERTEX_AI_MODEL;

    if (!projectId) {
      throw new Error("VERTEX_AI_PROJECT_ID is required when LLM_PROVIDER=vertex.");
    }

    const accessToken =
      this.options.accessToken ??
      (await createGoogleAccessToken({
        credentialsFile: env.GOOGLE_APPLICATION_CREDENTIALS,
        credentialsJson: env.GOOGLE_SERVICE_ACCOUNT_JSON,
        fetchImpl: this.options.fetchImpl
      }));
    const prompt = buildReportPrompt(input);
    const response = await (this.options.fetchImpl ?? fetch)(
      `https://${location}-aiplatform.googleapis.com/v1/projects/${projectId}/locations/${location}/publishers/google/models/${model}:generateContent`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `${prompt.system}\n\nReturn only valid JSON matching the ReviewForgeReport schema.\n\n${prompt.user}`
                }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json"
          }
        })
      }
    );

    if (!response.ok) {
      throw new Error(
        `Vertex AI request failed: ${response.status} ${response.statusText} ${await response.text()}`
      );
    }

    const body = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
          }>;
        };
      }>;
    };
    const text = body.candidates?.[0]?.content?.parts?.[0]?.text;

    if (!text) {
      throw new Error("Vertex AI response did not include report text.");
    }

    return extractJsonFromText(text);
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
    const rawReport = await provider.generateReport(input);
    const report = validateReviewForgeReport(rawReport);

    return {
      provider: provider.name,
      report,
      isFallback: false
    };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown LLM report error";

    return {
      provider: provider.name,
      report: createFallbackReport({
        riskLevel: toDatabaseRiskLevel(input.risk.level),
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
