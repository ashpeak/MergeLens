import { AnalysisDetailContent } from "../../../analyses/[analysisId]/page";
import { getDemoAnalysisDetail } from "../../../../lib/api";

export const dynamic = "force-dynamic";

export default async function DemoAnalysisDetailPage({
  params
}: {
  params: Promise<{ analysisId: string }>;
}) {
  const { analysisId } = await params;
  const analysis = await getDemoAnalysisDetail(analysisId);

  return (
    <AnalysisDetailContent
      analysis={analysis}
      backHref="/demo"
      backLabel="Demo dashboard"
    />
  );
}
