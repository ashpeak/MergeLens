import type {
  DashboardAnalysisDetailDto,
  DashboardHomeDto
} from "@reviewforge/shared";

const apiBaseUrl =
  process.env.NEXT_PUBLIC_API_BASE_URL?.replace(/\/$/, "") ??
  "http://localhost:4000";

async function fetchJson<T>(path: string): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    cache: "no-store",
    headers: {
      accept: "application/json"
    }
  });

  if (!response.ok) {
    throw new Error(`API request failed: ${response.status} ${response.statusText}`);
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

export async function getDashboardHome() {
  return fetchJson<DashboardHomeDto>("/api/dashboard");
}

export async function getDemoDashboardHome() {
  return fetchJson<DashboardHomeDto>("/api/demo/dashboard");
}

export function dashboardHasData(home: DashboardHomeDto) {
  return hasDashboardData(home);
}

export async function getAnalysisDetail(analysisId: string) {
  return fetchJson<DashboardAnalysisDetailDto>(
    `/api/dashboard/analyses/${analysisId}`
  );
}

export async function getDemoAnalysisDetail(analysisId: string) {
  return fetchJson<DashboardAnalysisDetailDto>(
    `/api/demo/dashboard/analyses/${analysisId}`
  );
}
