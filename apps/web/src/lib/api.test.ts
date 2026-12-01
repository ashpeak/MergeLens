import { afterEach, describe, expect, it, vi } from "vitest";

import {
  demoAnalysisId,
  demoAnalysisDetail,
  demoDashboardHome
} from "@mergelens/shared";
import {
  getAnalysisDetail,
  getDashboardHome,
  getDemoAnalysisDetail,
  getDemoDashboardHome
} from "./api.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("public demo API fallback", () => {
  it("serves only synthetic public demo data when the backend is offline", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    vi.stubGlobal("fetch", fetchImpl);

    const home = await getDemoDashboardHome();
    const detail = await getDemoAnalysisDetail(demoAnalysisId);

    expect(home).toEqual(demoDashboardHome);
    expect(home.demo).toBe(true);
    expect(detail).toEqual(demoAnalysisDetail);
    expect(detail?.reviewFindings[0]?.path).toBe(
      "apps/api/src/routes/payment.routes.ts"
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("never injects demo records into real authenticated dashboard data", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Backend down")));
    await expect(getDashboardHome("mergelens_session=fake")).rejects.toThrow(
      "Backend down"
    );
    await expect(getAnalysisDetail("analysis-uuid")).rejects.toThrow(
      "Backend down"
    );
  });

  it("returns no fake demo analysis when an unknown ID is requested offline", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Backend down")));
    await expect(getDemoAnalysisDetail("not-an-existing-demo")).resolves.toBeNull();
  });

  it("prefers API-provided public demo data when the service is available", async () => {
    const remote = {
      ...demoDashboardHome,
      overview: { ...demoDashboardHome.overview, repositoryCount: 9 }
    };
    const fetchImpl = vi.fn().mockResolvedValue(new Response(
      JSON.stringify(remote),
      { status: 200, headers: { "content-type": "application/json" } }
    ));
    vi.stubGlobal("fetch", fetchImpl);
    await expect(getDemoDashboardHome()).resolves.toMatchObject({
      demo: true,
      overview: { repositoryCount: 9 }
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
