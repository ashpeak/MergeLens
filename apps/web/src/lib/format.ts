import type {
  DashboardAnalysisStatus,
  DashboardRiskLevel
} from "@reviewforge/shared";

export function formatDate(value: string | null) {
  if (!value) {
    return "Not completed";
  }

  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

export function formatRiskLevel(level: DashboardRiskLevel | null) {
  if (!level) {
    return "Unscored";
  }

  return level
    .toLowerCase()
    .replace(/^\w/, (character) => character.toUpperCase());
}

export function formatStatus(status: DashboardAnalysisStatus) {
  return status
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(/^\w/, (character) => character.toUpperCase());
}

export function riskClassName(level: DashboardRiskLevel | null) {
  switch (level) {
    case "CRITICAL":
      return "tone-critical";
    case "HIGH":
      return "tone-high";
    case "MEDIUM":
      return "tone-medium";
    case "LOW":
      return "tone-low";
    default:
      return "tone-neutral";
  }
}

export function statusClassName(status: DashboardAnalysisStatus) {
  switch (status) {
    case "COMPLETED":
      return "tone-low";
    case "RUNNING":
    case "PENDING":
      return "tone-medium";
    case "FAILED":
    case "COMMENT_FAILED":
      return "tone-critical";
    case "SKIPPED":
      return "tone-neutral";
  }
}
