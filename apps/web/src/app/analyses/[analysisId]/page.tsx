import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";

import type { DashboardAnalysisDetailDto } from "@mergelens/shared";
import { ApiRequestError, getAnalysisDetail } from "../../../lib/api";
import { ReviewWorkspace } from "./ReviewWorkspace";

export const dynamic = "force-dynamic";

export default async function AnalysisDetailPage({
  params
}: {
  params: Promise<{ analysisId: string }>;
}) {
  const { analysisId } = await params;
  const requestHeaders = await headers();
  let analysis: DashboardAnalysisDetailDto;

  try {
    analysis = await getAnalysisDetail(
      analysisId,
      requestHeaders.get("cookie") ?? undefined
    );
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      redirect("/login");
    }
    if (error instanceof ApiRequestError && error.status === 404) {
      notFound();
    }
    throw error;
  }

  return <AnalysisDetailContent analysis={analysis} backHref="/" backLabel="Dashboard" />;
}

/** Shared by authenticated and public demo routes; only uses the supplied DTO. */
export function AnalysisDetailContent({
  analysis,
  backHref,
  backLabel
}: {
  analysis: DashboardAnalysisDetailDto;
  backHref: string;
  backLabel: string;
}) {
  return <ReviewWorkspace analysis={analysis} backHref={backHref} backLabel={backLabel} />;
}