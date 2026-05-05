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
  try {
    const home = await fetchJson<DashboardHomeDto>("/api/dashboard");

    if (hasDashboardData(home)) {
      return home;
    }
  } catch {
    // Demo data keeps the dashboard useful when the API or database is empty.
  }

  return fetchJson<DashboardHomeDto>("/api/demo/dashboard");
}

export async function getAnalysisDetail(analysisId: string) {
  try {
    return await fetchJson<DashboardAnalysisDetailDto>(
      `/api/dashboard/analyses/${analysisId}`
    );
  } catch {
    return fetchJson<DashboardAnalysisDetailDto>(
      `/api/demo/dashboard/analyses/${analysisId}`
    );
  }
}
