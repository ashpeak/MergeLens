import { describe, expect, it, vi } from "vitest";

import {
  VertexAiLlmProvider,
  createLlmProvider,
  generateReviewForgeReport,
  type LlmProvider
} from "./llm-client.js";
import type { ReportGenerationInput } from "./prompt-builder.js";

const input: ReportGenerationInput = {
  repository: {
    owner: "acme",
    name: "checkout-service",
    fullName: "acme/checkout-service"
  },
  pullRequest: {
    title: "Update checkout validation",
    description: "Adds payment validation rules",
    author: "developer",
    baseBranch: "main",
    headBranch: "checkout-validation"
  },
  changeSummary: {
    changedFiles: 2,
    additions: 40,
    deletions: 8,
    riskTags: ["payment", "api-route"]
  },
  risk: {
    level: "High",
    score: 72,
    reasons: ["Payment-related files were changed."]
  },
  affectedModules: ["routes"],
  suggestedTests: ["payment.routes.test.ts"],
  selectedDiffSnippets: []
};

describe("LLM client abstraction", () => {
  it("creates a deterministic mock provider", async () => {
    const provider = createLlmProvider("mock");
    const result = await generateReviewForgeReport(input, provider);

    expect(result).toMatchObject({
      provider: "mock",
      isFallback: false,
      report: {
        riskLevel: "High",
        mainRisks: ["Payment-related files were changed."],
        affectedModules: ["routes"],
        suggestedTests: ["payment.routes.test.ts"]
      }
    });
    expect(result.report.summary).toContain("acme/checkout-service");
  });

  it("returns a fallback report when provider output is invalid", async () => {
    const badProvider: LlmProvider = {
      name: "mock",
      generateReport: async () => ({
        summary: ""
      })
    };

    const result = await generateReviewForgeReport(input, badProvider);

    expect(result.isFallback).toBe(true);
    expect(result.errorMessage).toContain("summary");
    expect(result.report).toMatchObject({
      riskLevel: "High",
      mainRisks: ["Payment-related files were changed."]
    });
  });

  it("keeps unsupported real providers behind the same interface", async () => {
    const provider = createLlmProvider("gemini");
    const result = await generateReviewForgeReport(input, provider);

    expect(result).toMatchObject({
      provider: "gemini",
      isFallback: true
    });
    expect(result.errorMessage).toContain("not implemented yet");
  });

  it("generates a structured report with Vertex AI", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      summary: "Vertex generated summary.",
                      riskLevel: "High",
                      mainRisks: ["Payment-related files were changed."],
                      affectedModules: ["routes"],
                      suggestedTests: ["payment.routes.test.ts"],
                      reviewerChecklist: ["Review payment route behavior."],
                      possibleBreakingChanges: ["Checkout payments may fail."],
                      suggestedImprovements: ["Add regression tests."],
                      finalRecommendation: "Review carefully before merge."
                    })
                  }
                ]
              }
            }
          ]
        }),
        {
          status: 200
        }
      )
    );
    const provider = new VertexAiLlmProvider({
      projectId: "reviewforge-project",
      location: "us-central1",
      model: "gemini-1.5-flash",
      accessToken: "gcp-access-token",
      fetchImpl
    });

    const result = await generateReviewForgeReport(input, provider);

    expect(result).toMatchObject({
      provider: "vertex",
      isFallback: false,
      report: {
        summary: "Vertex generated summary.",
        riskLevel: "High"
      }
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/reviewforge-project/locations/us-central1/publishers/google/models/gemini-1.5-flash:generateContent",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer gcp-access-token"
        })
      })
    );
  });
});
