import { getDemoDashboardHome } from "../../lib/api";
import { DashboardContent } from "../page";

export const dynamic = "force-dynamic";

export default async function DemoPage() {
  const home = await getDemoDashboardHome();

  return (
    <DashboardContent
      home={home}
      analysisBasePath="/demo/analyses"
      dashboardHref="/demo"
    />
  );
}
