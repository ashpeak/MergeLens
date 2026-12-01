import { describe, expect, it, vi } from "vitest";

import {
  VertexAiLlmProvider,
  createLlmProvider,
  generateMergeLensReport,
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
    const result = await generateMergeLensReport(input, provider);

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

    const result = await generateMergeLensReport(input, badProvider);

    expect(result.isFallback).toBe(true);
    expect(result.errorMessage).toContain("schema validation");
    expect(result.report).toMatchObject({
      riskLevel: "High",
      mainRisks: ["Payment-related files were changed."]
    });
  });

  it("keeps unsupported real providers behind the same interface", async () => {
    const provider = createLlmProvider("gemini");
    const result = await generateMergeLensReport(input, provider);

    expect(result).toMatchObject({
      provider: "gemini",
      isFallback: true
    });
    expect(result.errorMessage).toContain("not implemented yet");
  });

  it("never exposes upstream secrets or model output through fallback reports", async () => {
    const privateString = "sk-example-private-key-and-private-patch";
    const failingProvider: LlmProvider = {
      name: "vertex",
      generateReport: async () => {
        throw new Error("Provider rejected " + privateString);
      }
    };
    const result = await generateMergeLensReport(input, failingProvider);
    expect(result.isFallback).toBe(true);
    expect(result.errorMessage).not.toContain(privateString);
    expect(result.report.summary).not.toContain(privateString);
  });

  it("creates BYOK OpenAI-compatible provider with explicit credentials and preserves deterministic risk", async () => {
    const finalReply = new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify({
        summary: "Review complete.", riskLevel: "Low", mainRisks: [], affectedModules: [],
        suggestedTests: [], reviewerChecklist: [], possibleBreakingChanges: [],
        suggestedImprovements: [], finalRecommendation: "Review before merge."
      }) } }]
    }), { status: 200 });
    const specialistReply = new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify({
        summary: "No issue detected.", findings: [], candidateFindings: [],
        confidence: "medium", recommendation: "Normal review."
      }) } }]
    }), { status: 200 });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(specialistReply.clone())
      .mockResolvedValueOnce(specialistReply.clone())
      .mockResolvedValueOnce(specialistReply.clone())
      .mockResolvedValueOnce(finalReply);
    const adapter = createLlmProvider("openai", {
      openAiCompatible: { baseUrl: "https://api.vendor.com/v1", model: "custom", apiKey: "sk-BYOK-test" },
      compatibleDependencies: {
        fetchImpl: fetchImpl as typeof fetch,
        resolveHostname: async () => ["1.1.1.1"]
      }
    });

    const result = await generateMergeLensReport(input, adapter);
    expect(result.isFallback).toBe(false);
    expect(result.provider).toBe("openai");
    expect(result.report.riskLevel).toBe("High");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(result.specialistReviewPasses).toHaveLength(3);

    const unconfigured = await generateMergeLensReport(input, createLlmProvider("openai"));
    expect(unconfigured).toMatchObject({ provider: "openai", isFallback: true });
  });

  it("generates a Vertex AI report and preserves deterministic risk over a conflicting model level", async () => {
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
          riskLevel: "Critical",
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
      projectId: "mergelens-project",
      location: "global",
      model: "gemini-2.5-pro",
      client: {
        models: {
          generateContent
        }
      }
    });

    const result = await generateMergeLensReport(input, provider);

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
      projectId: "mergelens-project",
      location: "global",
      model: "gemini-2.5-pro",
      client: {
        models: {
          generateContent
        }
      }
    });

    const result = await generateMergeLensReport(input, provider);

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

  it("keeps only high-confidence candidate findings anchored to selected snippets", async () => {
    const passResponse = {
      summary: "Candidate issue found.",
      findings: ["Check the changed route."],
      candidateFindings: [
        {
          title: "Unsafe redirect",
          category: "security",
          severity: "high",
          path: "server/routes.ts",
          line: 12,
          evidence: "return res.redirect(req.query.next);",
          problem: "Redirect target is request controlled.",
          impact: "Open redirect risk.",
          recommendation: "Allowlist redirect targets.",
          confidence: 0.9
        },
        {
          title: "Unanchored issue",
          category: "security",
          severity: "high",
          path: "server/unchanged.ts",
          line: 5,
          evidence: "example",
          problem: "Not in selected snippets.",
          impact: "Unknown.",
          recommendation: "Review manually.",
          confidence: 0.99
        }
      ],
      confidence: "high",
      recommendation: "Fix candidate issue."
    };
    const emptyPassResponse = {
      summary: "No evidence-backed issue found.",
      findings: [],
      candidateFindings: [],
      confidence: "high",
      recommendation: "Proceed with normal review."
    };
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify(passResponse)
      })
      .mockResolvedValueOnce({
        text: JSON.stringify(emptyPassResponse)
      })
      .mockResolvedValueOnce({
        text: JSON.stringify(emptyPassResponse)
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
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          verdicts: [{
            path: "server/routes.ts",
            line: 12,
            category: "security",
            supported: true,
            reason: "The request-controlled next value reaches redirect without validation."
          }]
        })
      });
    const provider = new VertexAiLlmProvider({
      projectId: "mergelens-project",
      location: "global",
      model: "gemini-2.5-pro",
      client: {
        models: {
          generateContent
        }
      }
    });

    const result = await generateMergeLensReport(
      {
        ...input,
        selectedDiffSnippets: [
          {
            path: "server/routes.ts",
            riskTags: ["api-route"],
            patch: "+return res.redirect(req.query.next);"
          }
        ]
      },
      provider
    );

    expect(result.specialistReviewPasses?.[0]?.candidateFindings).toEqual([
      expect.objectContaining({
        title: "Unsafe redirect",
        path: "server/routes.ts"
      })
    ]);
    expect(result.candidateCritic).toEqual({
      proposed: 1,
      retained: 1,
      completed: true
    });
  });

  it("suppresses unsupported AI-only claims when the critic disagrees", async () => {
    const candidate = {
      title: "Hypothetical error", category: "correctness" as const,
      severity: "high" as const, path: "src/service.ts", line: 4,
      evidence: "return result.value;", problem: "Could throw.",
      impact: "Possibly unavailable.", recommendation: "Check result.", confidence: 0.95
    };
    const provider: LlmProvider = {
      name: "mock",
      generateReport: async () => ({}),
      generateReview: async () => ({
        report: {
          summary: "Potential issue.", riskLevel: "High", mainRisks: [],
          affectedModules: [], suggestedTests: [], reviewerChecklist: [],
          possibleBreakingChanges: [], suggestedImprovements: [],
          finalRecommendation: "Review."
        },
        specialistReviewPasses: [{
          pass: "correctness", summary: "Potential", findings: [],
          confidence: "high", recommendation: "Check", candidateFindings: [candidate]
        }]
      }),
      verifyCandidates: async () => [{
        path: "src/service.ts", line: 4, category: "correctness",
        supported: false, reason: "Unchanged callers verify result exists."
      }]
    };
    const result = await generateMergeLensReport(input, provider);
    expect(result.isFallback).toBe(false);
    expect(result.specialistReviewPasses?.[0]?.candidateFindings).toEqual([]);
    expect(result.candidateCritic?.retained).toBe(0);
  });

  it("fails closed when critic service is missing or errors", async () => {
    const candidate = {
      title: "Possible bug", category: "correctness" as const,
      severity: "high" as const, path: "src/service.ts", line: 4,
      evidence: "return result.value;", problem: "Could throw.",
      impact: "Potential error.", recommendation: "Check result.", confidence: 0.95
    };
    const report = {
      summary: "Potential issue.", riskLevel: "High", mainRisks: [],
      affectedModules: [], suggestedTests: [], reviewerChecklist: [],
      possibleBreakingChanges: [], suggestedImprovements: [],
      finalRecommendation: "Review."
    };
    const generateReview: NonNullable<LlmProvider["generateReview"]> = async () => ({
      report, specialistReviewPasses: [{
        pass: "correctness", summary: "Potential", findings: [],
        confidence: "high", recommendation: "Check", candidateFindings: [candidate]
      }]
    });
    for (const verifyCandidates of [
      undefined,
      async () => { throw new Error("private upstream model output"); }
    ]) {
      const result = await generateMergeLensReport(input, {
        name: "mock", generateReport: async () => report, generateReview,
        verifyCandidates
      });
      expect(result.specialistReviewPasses?.[0]?.candidateFindings).toEqual([]);
      expect(result.candidateCritic?.completed).toBe(false);
    }
  });
});
