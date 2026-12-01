import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { getDashboardHome } from "../../../lib/api";
import { getCurrentUser } from "../../../lib/auth";
import { AiSettingsClient } from "./AiSettingsClient";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "AI settings | MergeLens",
  description: "Manage your OpenAI-compatible model connections and repository assignments."
};

export default async function AiSettingsPage() {
  const cookieHeader = (await headers()).get("cookie") ?? undefined;
  const auth = await getCurrentUser(cookieHeader);
  if (!auth?.authenticated) redirect("/login");

  let repositories: Array<{ id: string; fullName: string }> = [];
  let repositoryLoadFailed = false;
  try {
    const dashboard = await getDashboardHome(cookieHeader);
    repositories = dashboard.repositories
      .filter((repository) => repository.isActive)
      .map(({ id, fullName }) => ({ id, fullName }));
  } catch {
    repositoryLoadFailed = true;
  }

  return <AiSettingsClient repositories={repositories} repositoryLoadFailed={repositoryLoadFailed} />;
}
