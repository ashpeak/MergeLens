import type {
  DashboardAnalysisDetailDto,
  DashboardHomeDto
} from "@reviewforge/shared";

const apiBaseUrl =
  process.env.NEXT_PUBLIC_API_BASE_URL?.replace(/\/$/, "") ??
  "http://localhost:4000";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly statusText: string
  ) {
    super(`API request failed: ${status} ${statusText}`);
  }
}

async function fetchJson<T>(path: string, cookieHeader?: string): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    cache: "no-store",
    headers: {
      accept: "application/json",
      ...(cookieHeader ? { cookie: cookieHeader } : {})
    }
  });

  if (!response.ok) {
    throw new ApiRequestError(response.status, response.statusText);
  }

  return (await response.json()) as T;
}

function hasDashboardData(home: DashboardHomeDto) {
  return (
    home.repositories.length > 0 ||
    home.pullRequests.length > 0 ||
    home.analyses.length > 0
  );
}

export async function getDashboardHome(cookieHeader?: string) {
  return fetchJson<DashboardHomeDto>("/api/dashboard", cookieHeader);
}

export async function getDemoDashboardHome() {
  return fetchJson<DashboardHomeDto>("/api/demo/dashboard");
}

export function dashboardHasData(home: DashboardHomeDto) {
  return hasDashboardData(home);
}

export async function getAnalysisDetail(analysisId: string, cookieHeader?: string) {
  return fetchJson<DashboardAnalysisDetailDto>(
    `/api/dashboard/analyses/${analysisId}`,
    cookieHeader
  );
}

export async function getDemoAnalysisDetail(analysisId: string) {
  return fetchJson<DashboardAnalysisDetailDto>(
    `/api/demo/dashboard/analyses/${analysisId}`
  );
}
