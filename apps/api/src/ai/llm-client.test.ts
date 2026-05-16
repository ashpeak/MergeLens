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
  evidenceFindings: [],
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
    const passResponse = {
      summary: "No evidence-backed issue found.",
      findings: [],
      confidence: "high",
      recommendation: "Proceed with normal review."
    };
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify(passResponse)
      })
      .mockResolvedValueOnce({
        text: JSON.stringify(passResponse)
      })
      .mockResolvedValueOnce({
        text: JSON.stringify(passResponse)
      })
      .mockResolvedValueOnce({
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
      });
    const provider = new VertexAiLlmProvider({
      projectId: "reviewforge-project",
      location: "global",
      model: "gemini-2.5-pro",
      client: {
        models: {
          generateContent
        }
      }
    });

    const result = await generateReviewForgeReport(input, provider);

    expect(result).toMatchObject({
      provider: "vertex",
      isFallback: false,
      report: {
        summary: "Vertex generated summary.",
        riskLevel: "High"
      },
      specialistReviewPasses: [
        expect.objectContaining({ pass: "security" }),
        expect.objectContaining({ pass: "correctness" }),
        expect.objectContaining({ pass: "api-contract" })
      ]
    });
    expect(generateContent).toHaveBeenCalledTimes(4);
    expect(generateContent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        model: "gemini-2.5-pro",
        contents: expect.stringContaining("security specialist reviewer"),
        config: expect.objectContaining({
          responseMimeType: "application/json",
          responseJsonSchema: expect.objectContaining({
            required: expect.arrayContaining(["summary", "findings"])
          }),
          temperature: 0.1
        })
      })
    );
    expect(generateContent).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        model: "gemini-2.5-pro",
        config: expect.objectContaining({
          responseMimeType: "application/json",
          responseJsonSchema: expect.objectContaining({
            required: expect.arrayContaining([
              "summary",
              "riskLevel",
              "finalRecommendation"
            ])
          }),
          temperature: 0.2
        })
      })
    );
    expect(generateContent.mock.calls[3]?.[0].contents).toContain(
      "Return only valid JSON"
    );
  });

  it("gracefully skips malformed specialist passes and still generates a report", async () => {
    const validPassResponse = {
      summary: "No evidence-backed issue found.",
      findings: [],
      confidence: "high",
      recommendation: "Proceed with normal review."
    };
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify({
          summary: "Invalid pass without required fields."
        })
      })
      .mockResolvedValueOnce({
        text: JSON.stringify(validPassResponse)
      })
      .mockResolvedValueOnce({
        text: JSON.stringify(validPassResponse)
      })
      .mockResolvedValueOnce({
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
      });
    const provider = new VertexAiLlmProvider({
      projectId: "reviewforge-project",
      location: "global",
      model: "gemini-2.5-pro",
      client: {
        models: {
          generateContent
        }
      }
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
    expect(result.specialistReviewPasses).toHaveLength(2);
    expect(generateContent).toHaveBeenCalledTimes(4);
  });
});

