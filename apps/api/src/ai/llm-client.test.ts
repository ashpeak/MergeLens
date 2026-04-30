import { describe, expect, it } from "vitest";

import {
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
});
