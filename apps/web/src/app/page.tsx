import Link from "next/link";
import type { ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  Database,
  GitPullRequest,
  RefreshCw,
  ShieldCheck
} from "lucide-react";

import { REVIEWFORGE_APP_NAME } from "@reviewforge/shared";

import { getDashboardHome } from "../lib/api";
import {
  formatDate,
  formatRiskLevel,
  formatStatus,
  riskClassName,
  statusClassName
} from "../lib/format";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const home = await getDashboardHome();
  const { overview } = home;

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Dashboard</p>
          <h1>{REVIEWFORGE_APP_NAME}</h1>
        </div>
        <div className="topbar-actions">
          {home.demo ? <span className="demo-badge">Demo data</span> : null}
          <Link className="icon-button" href="/" aria-label="Refresh dashboard">
            <RefreshCw size={18} />
          </Link>
        </div>
      </header>

      <section className="summary-grid" aria-label="Dashboard summary">
        <MetricCard
          icon={<Database size={20} />}
          label="Repositories"
          value={overview.repositoryCount}
          detail="Connected installations"
        />
        <MetricCard
          icon={<GitPullRequest size={20} />}
          label="Open PRs"
          value={overview.openPullRequestCount}
          detail="Currently tracked"
        />
        <MetricCard
          icon={<ShieldCheck size={20} />}
          label="Completed"
          value={overview.completedAnalysisCount}
          detail={`${overview.analysisCount} total analyses`}
        />
        <MetricCard
          icon={<AlertTriangle size={20} />}
          label="Needs attention"
          value={overview.failedAnalysisCount}
          detail="Failed or comment failed"
        />
      </section>

      <section className="content-grid">
        <div className="panel wide">
          <div className="panel-header">
            <div>
              <h2>Repositories</h2>
              <p>Installed repositories and their latest PR analysis.</p>
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Repository</th>
                  <th>PRs</th>
                  <th>Latest risk</th>
                  <th>Status</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {home.repositories.map((repository) => (
                  <tr key={repository.id}>
                    <td>
                      <strong>{repository.fullName}</strong>
                      <span>{repository.defaultBranch ?? "No default branch"}</span>
                    </td>
                    <td>{repository.pullRequestCount}</td>
                    <td>
                      <RiskPill level={repository.latestAnalysis?.riskLevel ?? null} />
                    </td>
                    <td>
                      {repository.latestAnalysis ? (
                        <StatusPill status={repository.latestAnalysis.status} />
                      ) : (
                        <span className="muted">No analysis</span>
                      )}
                    </td>
                    <td>{formatDate(repository.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <h2>Risk Mix</h2>
              <p>Analysis count by latest risk level.</p>
            </div>
          </div>
          <div className="risk-stack">
            {(["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const).map((level) => (
              <div className="risk-row" key={level}>
                <span className={`dot ${riskClassName(level)}`} />
                <span>{formatRiskLevel(level)}</span>
                <strong>{overview.riskCounts[level]}</strong>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="content-grid">
        <div className="panel">
          <div className="panel-header">
            <div>
              <h2>Recent Pull Requests</h2>
              <p>Most recently updated pull requests.</p>
            </div>
          </div>
          <div className="list">
            {home.pullRequests.map((pullRequest) => (
              <article className="list-item" key={pullRequest.id}>
                <div>
                  <strong>
                    #{pullRequest.number} {pullRequest.title}
                  </strong>
                  <span>
                    {pullRequest.repositoryFullName} by {pullRequest.authorLogin}
                  </span>
                </div>
                <div className="list-item-meta">
                  {pullRequest.latestAnalysis ? (
                    <RiskPill level={pullRequest.latestAnalysis.riskLevel} />
                  ) : (
                    <span className="muted">Queued later</span>
                  )}
                </div>
              </article>
            ))}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <h2>Latest Reports</h2>
              <p>Open analysis reports for review.</p>
            </div>
          </div>
          <div className="list">
            {home.analyses.map((analysis) => (
              <Link
                className="list-item linked"
                href={`/analyses/${analysis.id}`}
                key={analysis.id}
              >
                <div>
                  <strong>
                    #{analysis.pullRequestNumber} {analysis.pullRequestTitle}
                  </strong>
                  <span>{analysis.repositoryFullName}</span>
                </div>
                <div className="list-item-meta">
                  <RiskPill level={analysis.riskLevel} />
                  <StatusPill status={analysis.status} />
                </div>
              </Link>
            ))}
          </div>
        </div>
      </section>

      <footer className="footer-note">
        <Activity size={16} />
        Dashboard data is served by the ReviewForge API. Empty databases fall
        back to clearly labeled demo data.
      </footer>
    </main>
  );
}

function MetricCard({
  icon,
  label,
  value,
  detail
}: {
  icon: ReactNode;
  label: string;
  value: number;
  detail: string;
}) {
  return (
    <div className="metric">
      <div className="metric-icon">{icon}</div>
      <div>
        <span>{label}</span>
        <strong>{value}</strong>
        <small>{detail}</small>
      </div>
    </div>
  );
}

function RiskPill({
  level
}: {
  level: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | null;
}) {
  return (
    <span className={`pill ${riskClassName(level)}`}>{formatRiskLevel(level)}</span>
  );
}

function StatusPill({
  status
}: {
  status:
    | "PENDING"
    | "RUNNING"
    | "COMPLETED"
    | "FAILED"
    | "COMMENT_FAILED"
    | "SKIPPED";
}) {
  return (
    <span className={`pill ${statusClassName(status)}`}>{formatStatus(status)}</span>
  );
}
