import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  registerPrAnalysisWorkerLogging,
  type PrAnalysisWorker
} from "./pr-analysis.worker.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PR worker log redaction", () => {
  it("logs only job status and deterministic IDs, not raw errors or report data", () => {
    const worker = new EventEmitter() as PrAnalysisWorker;
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    registerPrAnalysisWorkerLogging(worker);
    const job = {
      id: "nonsecret-job-id",
      data: { deliveryId: "github-delivery-1" }
    };
    worker.emit("completed", job, {
      status: "completed",
      secretModelData: "sensitive-source-content"
    });
    worker.emit("failed", job, new Error("api_key=secret-upstream-token"));
    worker.emit("error", new Error("PRIVATE DATABASE_URL=postgresql://secret"));

    const output = JSON.stringify([...info.mock.calls, ...error.mock.calls]);
    expect(output).toContain("analysis_job_failed");
    expect(output).toContain("worker_transport_failed");
    expect(output).toContain("completed");
    expect(output).not.toContain("secret-upstream-token");
    expect(output).not.toContain("sensitive-source-content");
    expect(output).not.toContain("DATABASE_URL=");
  });
});
