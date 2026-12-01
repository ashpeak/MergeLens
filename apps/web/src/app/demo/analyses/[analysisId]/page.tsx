import { AnalysisDetailContent } from "../../../analyses/[analysisId]/page";
import { getDemoAnalysisDetail } from "../../../../lib/api";
import { demoAnalysisId } from "@mergelens/shared";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

export default async function DemoAnalysisDetailPage({
  params
}: {
  params: Promise<{ analysisId: string }>;
}) {
  const { analysisId } = await params;
  if (analysisId !== demoAnalysisId) notFound();
  const analysis = await getDemoAnalysisDetail(analysisId);
  if (!analysis) notFound();

  return (
    <AnalysisDetailContent
      analysis={analysis}
      backHref="/demo"
      backLabel="Demo dashboard"
    />
  );
}
