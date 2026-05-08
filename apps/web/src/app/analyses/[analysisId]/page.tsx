import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft, GitBranch, MessageSquare, ShieldAlert } from "lucide-react";

import type { DashboardAnalysisDetailDto } from "@reviewforge/shared";

import { ApiRequestError, getAnalysisDetail } from "../../../lib/api";
import {
  formatDate,
  formatRiskLevel,
  formatStatus,
  riskClassName,
  statusClassName
} from "../../../lib/format";

export const dynamic = "force-dynamic";

export default async function AnalysisDetailPage({
  params
}: {
  params: Promise<{ analysisId: string }>;
}) {
  const { analysisId } = await params;
  const headerList = await headers();
  let analysis: DashboardAnalysisDetailDto;

  try {
    analysis = await getAnalysisDetail(
      analysisId,
      headerList.get("cookie") ?? undefined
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

export function AnalysisDetailContent({
  analysis,
  backHref,
  backLabel
}: {
  analysis: DashboardAnalysisDetailDto;
  backHref: string;
  backLabel: string;
}) {
  const report = analysis.report;

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <Link className="back-link" href={backHref}>
            <ArrowLeft size={16} />
            {backLabel}
          </Link>
          <p className="eyebrow">
            {analysis.repositoryFullName} · PR #{analysis.pullRequestNumber}
          </p>
          <h1>{analysis.pullRequestTitle}</h1>
        </div>
        <div className="topbar-actions">
          <span className={`pill ${riskClassName(analysis.riskLevel)}`}>
            {formatRiskLevel(analysis.riskLevel)}
          </span>
          <span className={`pill ${statusClassName(analysis.status)}`}>
            {formatStatus(analysis.status)}
          </span>
        </div>
      </header>

      <section className="detail-grid">
        <div className="panel wide">
          <div className="panel-header">
            <div>
              <h2>Report</h2>
              <p>Structured output stored from the analysis run.</p>
            </div>
          </div>
          {report ? (
            <div className="report">
              <p className="report-summary">{report.summary}</p>
              <ReportSection title="Main Risks" items={report.mainRisks} />
              <ReportSection
                title="Reviewer Checklist"
                items={report.reviewerChecklist}
              />
              <ReportSection
                title="Possible Breaking Changes"
                items={report.possibleBreakingChanges}
              />
              <ReportSection
                title="Suggested Improvements"
                items={report.suggestedImprovements}
              />
              <div className="recommendation">
                <strong>Final recommendation</strong>
                <p>{report.finalRecommendation}</p>
              </div>
            </div>
          ) : (
            <p className="empty-state">No structured report has been stored yet.</p>
          )}
        </div>

        <aside className="panel">
          <div className="panel-header">
            <div>
              <h2>Run Metadata</h2>
              <p>Analysis and comment status.</p>
            </div>
          </div>
          <div className="metadata-list">
            <span>
              <GitBranch size={16} />
              {analysis.headSha.slice(0, 12)}
            </span>
            <span>
              <ShieldAlert size={16} />
              Score {analysis.riskScore ?? "pending"}/100
            </span>
            <span>
              <MessageSquare size={16} />
              {analysis.githubCommentId
                ? `GitHub comment ${analysis.githubCommentId}`
                : "No GitHub comment ID"}
            </span>
            <span>Started {formatDate(analysis.startedAt)}</span>
            <span>Completed {formatDate(analysis.completedAt)}</span>
            {analysis.errorMessage ? (
              <span className="error-text">{analysis.errorMessage}</span>
            ) : null}
          </div>
        </aside>
      </section>

      <section className="content-grid">
        <div className="panel">
          <div className="panel-header">
            <div>
              <h2>Risk Findings</h2>
              <p>Deterministic rules contributing to the score.</p>
            </div>
          </div>
          <div className="list">
            {analysis.riskFindings.map((finding) => (
              <article className="list-item" key={finding.id}>
                <div>
                  <strong>{finding.code}</strong>
                  <span>{finding.message}</span>
                </div>
                <span className="pill tone-high">{finding.severity}</span>
              </article>
            ))}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <h2>Suggested Tests</h2>
              <p>Test recommendations from analysis output.</p>
            </div>
          </div>
          <div className="list">
            {analysis.testRecommendations.length > 0 ? (
              analysis.testRecommendations.map((test) => (
                <article className="list-item" key={test.id}>
                  <div>
                    <strong>{test.testPath}</strong>
                    <span>{test.reason}</span>
                  </div>
                  <span className="pill tone-medium">{test.confidence}</span>
                </article>
              ))
            ) : (
              <p className="empty-state">No test recommendations stored yet.</p>
            )}
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Changed Files</h2>
            <p>Parsed diff signals persisted for this run.</p>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Path</th>
                <th>Status</th>
                <th>Lines</th>
                <th>Tags</th>
              </tr>
            </thead>
            <tbody>
              {analysis.fileChanges.map((file) => (
                <tr key={file.id}>
                  <td>
                    <strong>{file.path}</strong>
                    {file.previousPath ? <span>{file.previousPath}</span> : null}
                  </td>
                  <td>{file.status}</td>
                  <td>
                    +{file.additions} / -{file.deletions}
                  </td>
                  <td>
                    <div className="tag-row">
                      {file.riskTags.map((tag) => (
                        <span className="tag" key={tag}>
                          {tag}
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}

function ReportSection({ title, items }: { title: string; items: string[] }) {
  return (
    <section className="report-section">
      <h3>{title}</h3>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </section>
  );
}
