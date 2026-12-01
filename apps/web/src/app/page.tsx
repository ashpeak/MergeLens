import Link from "next/link";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import {
  AlertTriangle, ArrowRight, Database, GitPullRequest, KeyRound,
  RefreshCw, ShieldCheck, WifiOff
} from "lucide-react";

import type { DashboardHomeDto } from "@mergelens/shared";
import { MERGELENS_APP_NAME } from "@mergelens/shared";

import { ApiRequestError, getDashboardHome } from "../lib/api";
import { DashboardExplorer } from "./DashboardExplorer";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const cookie = (await headers()).get("cookie") ?? undefined;
  try {
    const home = await getDashboardHome(cookie);
    return <DashboardContent home={home} />;
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      return <AuthRequired />;
    }
    return <ServiceUnavailable />;
  }
}

function AuthRequired() {
  return (
    <main className="login-shell">
      <section className="login-card glass-panel" aria-labelledby="auth-required-heading">
        <div className="login-header">
          <div className="logo-glow" aria-hidden="true" />
          <h1 id="auth-required-heading">Welcome to MergeLens</h1>
          <p className="subtitle">Sign in with GitHub to inspect your real PR analysis results.</p>
        </div>
        <div className="action-buttons">
          <Link href="/login" className="btn-primary login-btn">Continue with GitHub <ArrowRight size={16} /></Link>
          <Link href="/demo" className="btn-secondary login-btn">Explore the demo</Link>
        </div>
      </section>
    </main>
  );
}

function ServiceUnavailable() {
  return (
    <main className="login-shell">
      <section className="login-card glass-panel" aria-labelledby="service-unavailable-heading">
        <WifiOff size={28} aria-hidden="true" style={{ margin: "0 auto 20px", color: "#71717a" }} />
        <h1 id="service-unavailable-heading">Dashboard unavailable</h1>
        <p className="subtitle" style={{ lineHeight: 1.7, margin: "10px 0 24px" }}>We couldn&apos;t load your dashboard right now. Your repositories and saved reviews have not been changed.</p>
        <div className="action-buttons">
          <Link href="/" className="btn-primary login-btn">Retry dashboard <RefreshCw size={16} /></Link>
          <Link href="/demo" className="btn-secondary login-btn">View demo data</Link>
        </div>
      </section>
    </main>
  );
}

/** Rendered for both authenticated accounts and the public demo from real API DTOs. */
export function DashboardContent({
  home,
  analysisBasePath = "/analyses",
  dashboardHref = "/"
}: {
  home: DashboardHomeDto;
  analysisBasePath?: string;
  dashboardHref?: string;
}) {
  const { overview } = home;
  const riskLevels = (["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const);
  const scoredRuns = riskLevels.reduce((total, level) => total + overview.riskCounts[level], 0);
  return (
    <main className="app-shell dashboard-shell">
      <header className="topbar dashboard-header">
        <div>
          <p className="eyebrow">PR QUALITY WORKSPACE</p>
          <h1>{MERGELENS_APP_NAME}<span className="dashboard-title-mark"> / Dashboard</span></h1>
          <p className="dashboard-subtitle">Track risk signals, inspect evidence and review the work behind your pull requests.</p>
        </div>
        <div className="topbar-actions dashboard-actions">
          {home.demo ? <span className="demo-badge">Demo data</span> : (
            <Link className="icon-button" href="/settings/ai"><KeyRound size={17} /> AI settings</Link>
          )}
          <Link className="icon-button" href={dashboardHref} aria-label="Refresh dashboard data" title="Refresh dashboard data">
            <RefreshCw size={17} />
          </Link>
        </div>
      </header>

      <section className="summary-grid dashboard-summary" aria-label="Workspace metrics">
        <MetricCard icon={<Database size={19} />} label="Repositories" value={overview.repositoryCount} detail="Connected installations" />
        <MetricCard icon={<GitPullRequest size={19} />} label="Open pull requests" value={overview.openPullRequestCount} detail="Currently tracked" />
        <MetricCard icon={<ShieldCheck size={19} />} label="Completed reviews" value={overview.completedAnalysisCount} detail={overview.analysisCount + " total runs"} />
        <MetricCard icon={<AlertTriangle size={19} />} label="Needs attention" value={overview.failedAnalysisCount} detail="Failed analyses or comments" />
      </section>

      <section className="dashboard-risk-panel" aria-labelledby="dashboard-risk-heading">
        <div className="dashboard-risk-heading">
          <div><p className="eyebrow">RISK OVERVIEW</p><h2 id="dashboard-risk-heading">Recorded analysis risk</h2></div>
          <span>{scoredRuns} scored {scoredRuns === 1 ? "run" : "runs"} · all returned risk buckets</span>
        </div>
        {scoredRuns > 0 ? (
          <div className="dashboard-risk-bars">
            {riskLevels.map((level) => (
              <div className="dashboard-risk-row" key={level}>
                <div><strong>{level.toLowerCase().replace(/^\w/, (character) => character.toUpperCase())}</strong><span>{overview.riskCounts[level]}</span></div>
                <progress value={overview.riskCounts[level]} max={scoredRuns}
                  aria-label={level.toLowerCase() + " risk runs"}
                  className={"dashboard-risk-progress dashboard-risk-" + level.toLowerCase()} />
              </div>
            ))}
          </div>
        ) : <p className="dashboard-risk-empty">No scored analyses yet. Risk distribution will populate when results are available.</p>}
      </section>

      <DashboardExplorer home={home} analysisBasePath={analysisBasePath} dashboardHref={dashboardHref} />
    </main>
  );
}

function MetricCard({
  icon, label, value, detail
}: {
  icon: ReactNode;
  label: string;
  value: number;
  detail: string;
}) {
  return <div className="metric">
    <div className="metric-icon">{icon}</div>
    <div>
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
    </div>
  </div>;
}
