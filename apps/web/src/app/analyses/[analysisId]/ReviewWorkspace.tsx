import Link from "next/link";
import {
  Activity, AlertCircle, ArrowLeft, ArrowUpRight, BadgeCheck, BookOpenCheck,
  Braces, CheckCircle2, Clock3, Code2, FileSearch,
  GitBranch, GitPullRequest, Info, Layers3, MessageSquare,
  ShieldAlert, ShieldCheck, Sparkles, TestTubeDiagonal
} from "lucide-react";

import type { DashboardAnalysisDetailDto, DashboardReviewFindingDto } from "@mergelens/shared";
import { formatDate, formatRiskLevel, formatStatus, riskClassName, statusClassName } from "../../../lib/format";
import { confidencePercent, findingProvenance, githubPullRequestUrl, safeSeverity, statusExplanation } from "../../../lib/review-ui";
import styles from "./review.module.css";

type Props = {
  analysis: DashboardAnalysisDetailDto;
  backHref: string;
  backLabel: string;
};

const isTerminal = (status: DashboardAnalysisDetailDto["status"]) =>
  ["COMPLETED", "COMMENT_FAILED", "FAILED", "SKIPPED"].includes(status);

function Severity({ severity }: { severity: string }) {
  const level = safeSeverity(severity);
  return <span className={`${styles.severity} ${styles[`severity_${level}`]}`}>{level === "unknown" ? severity : level}</span>;
}

function EmptyResult({ title, explanation }: { title: string; explanation: string }) {
  return (
    <div className={styles.empty}>
      <FileSearch size={23} aria-hidden="true" />
      <strong>{title}</strong>
      <p>{explanation}</p>
    </div>
  );
}

function Finding({ finding, index }: { finding: DashboardReviewFindingDto; index: number }) {
  const provenance = findingProvenance(finding.source);
  return (
    <article className={styles.finding} id={`finding-${index + 1}`}>
      <div className={styles.findingTitle}>
        <div className={styles.findingNumber}>{String(index + 1).padStart(2, "0")}</div>
        <div className={styles.findingHeading}>
          <div className={styles.findingBadges}>
            <Severity severity={finding.severity} />
            {finding.lifecycle === "dismissed" ? <span className={styles.category}>Dismissed by maintainer</span> : null}
            <span className={styles.category}>{finding.category.replaceAll("-", " ")}</span>
            <span className={`${styles.provenance} ${styles[`provenance_${provenance.kind}`]}`}>
              {provenance.kind === "static" ? <ShieldCheck size={12} /> :
                provenance.kind === "matched" ? <Sparkles size={12} /> : <Info size={12} />}
              {provenance.label}
            </span>
          </div>
          <h3>{finding.title}</h3>
          <p className={styles.findingLocation}><Code2 size={14} /> <code>{finding.path}:{finding.line}</code></p>
        </div>
      </div>

      <p className={styles.findingText}>{finding.description}</p>
      <div className={styles.evidenceSection}>
        <div className={styles.evidenceHeader}><span><Braces size={14} /> Stored code evidence</span><span>Line {finding.line}</span></div>
        <pre className={styles.code}><code>{finding.evidence}</code></pre>
      </div>

      <div className={styles.findingDetails}>
        <div><small>WHY IT MATTERS</small><p>{finding.impact}</p></div>
        <div><small>RECOMMENDED REVIEW</small><p>{finding.recommendation}</p></div>
      </div>
      <div className={styles.provenanceNote}>
        <Info size={15} aria-hidden="true" />
        <span>{provenance.description} Confidence: <strong>{confidencePercent(finding.confidence)}</strong> (model/rule estimate, not a test result).</span>
      </div>
      {/^[A-Za-z0-9_./:@-]{1,200}$/.test(finding.fingerprint) ? (
        <details className={styles.disclosure}>
          <summary>Explain or dismiss this finding on GitHub</summary>
          <p>Add one of these commands as a new PR conversation comment. Repository write permission is required.</p>
          <pre>{"/mergelens explain " + finding.fingerprint}</pre>
          <pre>{"/mergelens ignore " + finding.fingerprint}</pre>
        </details>
      ) : null}
    </article>
  );
}

export function ReviewWorkspace({ analysis, backHref, backLabel }: Props) {
  const report = analysis.report;
  const coverage = analysis.reviewCoverage;
  const prUrl = githubPullRequestUrl(analysis.repositoryFullName, analysis.pullRequestNumber);
  const hasComment = Boolean(analysis.githubCommentId);
  const issueCount = analysis.reviewFindings.filter((finding) => finding.lifecycle !== "dismissed").length;
  const knownTests = analysis.testRecommendations.filter((item) =>
    item.confidence.toLowerCase() === "existing file"
  ).length;
  const suggestedTests = analysis.testRecommendations.length - knownTests;
  const coveragePartial = coverage?.partial ?? false;
  const finished = isTerminal(analysis.status);

  return (
    <main className={styles.shell}>
      <nav aria-label="Breadcrumb" className={styles.breadcrumb}>
        <Link href={backHref}><ArrowLeft size={15} /> {backLabel}</Link>
        <span aria-hidden="true">/</span>
        <span>{analysis.repositoryFullName}</span>
        <span aria-hidden="true">/</span>
        <strong>PR #{analysis.pullRequestNumber}</strong>
      </nav>

      <header className={styles.hero}>
        <div className={styles.heroMain}>
          <p className={styles.eyebrow}><GitPullRequest size={15} /> PULL REQUEST REVIEW / #{analysis.pullRequestNumber}</p>
          <h1>{analysis.pullRequestTitle}</h1>
          <p className={styles.heroSubtitle}>In <strong>{analysis.repositoryFullName}</strong> · opened by {analysis.authorLogin}</p>
          <div className={styles.heroBadges}>
            <span className={`pill ${riskClassName(analysis.riskLevel)}`}>{formatRiskLevel(analysis.riskLevel)} risk</span>
            <span className={`pill ${statusClassName(analysis.status)}`}>{formatStatus(analysis.status)}</span>
            {coveragePartial ? <span className={styles.partialLabel}><AlertCircle size={13} /> Partial coverage</span> : null}
          </div>
        </div>
        {prUrl ? <a className={styles.githubLink} href={prUrl} rel="noopener noreferrer" target="_blank">View on GitHub <ArrowUpRight size={16} /></a> : null}
      </header>

      <section className={styles.statusBanner} aria-label="Current run status">
        {analysis.status === "COMPLETED" ? <CheckCircle2 size={21} /> :
          analysis.status === "RUNNING" || analysis.status === "PENDING" ? <Clock3 size={21} /> : <AlertCircle size={21} />}
        <div>
          <strong>{formatStatus(analysis.status)}</strong>
          <p>{statusExplanation(analysis.status, hasComment)}</p>
        </div>
      </section>

      <div className={styles.statGrid} aria-label="Review summary">
        <div className={styles.stat}><small>DETERMINISTIC RISK</small><strong>{analysis.riskScore === null ? "—" : `${analysis.riskScore}/100`}</strong><span>{analysis.riskLevel ? `${formatRiskLevel(analysis.riskLevel)} classification` : "Not scored yet"}</span></div>
        <div className={styles.stat}><small>STORED REVIEW FINDINGS</small><strong>{issueCount}</strong><span>Issues requiring human review</span></div>
        <div className={styles.stat}><small>CHANGED FILES SHOWN</small><strong>{analysis.fileChanges.length}</strong><span>Persisted file records</span></div>
        <div className={styles.stat}><small>TEST REFERENCES</small><strong>{analysis.testRecommendations.length}</strong><span>{knownTests} discovered · {suggestedTests} unverified</span></div>
      </div>

      <nav aria-label="Report sections" className={styles.sectionNav}>
        <a href="#overview">Overview</a>
        <a href="#findings">Code findings <span>{issueCount}</span></a>
        {analysis.resolvedFindings?.length ? <a href="#no-longer-reported">No longer reported <span>{analysis.resolvedFindings.length}</span></a> : null}
        <a href="#coverage">Coverage</a>
        <a href="#tests">Tests</a>
        <a href="#changes">Changed files</a>
        <a href="#history">Run history</a>
      </nav>

      <div className={styles.mainGrid}>
        <div className={styles.primaryColumn}>
          <section className={styles.panel} id="overview" aria-labelledby="overview-heading">
            <div className={styles.panelHeader}><span className={styles.sectionIndex}>01</span><div><h2 id="overview-heading">Review overview</h2><p>Stored report from this analysis run</p></div></div>
            {report ? (
              <div className={styles.panelBody}>
                <p className={styles.reportSummary}>{report.summary}</p>
                <div className={styles.recommendation}><BadgeCheck size={19} /><div><strong>Final recommendation</strong><p>{report.finalRecommendation}</p></div></div>
                <div className={styles.twoColumns}>
                  <ReportList title="Main risks" items={report.mainRisks} empty="No main risks were listed in the report." />
                  <ReportList title="Reviewer checklist" items={report.reviewerChecklist} empty="No checklist was supplied." />
                  <ReportList title="Potential breaking changes" items={report.possibleBreakingChanges} empty="None were listed; this is not a guarantee of compatibility." />
                  <ReportList title="Suggested improvements" items={report.suggestedImprovements} empty="No improvements were listed." />
                </div>
              </div>
            ) : <EmptyResult title="No structured report yet" explanation={finished ? "The run has no saved structured report." : "A report will appear if this analysis successfully completes."} />}
          </section>

          <section className={styles.panel} id="findings" aria-labelledby="findings-heading">
            <div className={styles.panelHeader}><span className={styles.sectionIndex}>02</span><div><h2 id="findings-heading">Evidence-backed code findings</h2><p>Stored issue candidates with file, line and supporting evidence</p></div><span className={styles.count}>{issueCount}</span></div>
            {analysis.reviewFindings.length ? (
              <div className={styles.findings}>
                <p className={styles.readingNote}><Info size={15} /> A line match or static rule finding is not the same as a reproduced bug. Validate these suggestions against the actual source and tests.</p>
                {analysis.reviewFindings.map((finding, index) => <Finding finding={finding} index={index} key={finding.id} />)}
              </div>
            ) : <EmptyResult title="No stored code findings" explanation={coveragePartial ? "The review was partial; missing findings do not imply the PR is safe." : "No evidence-backed issues were recorded in this run. This does not prove the PR is defect-free."} />}
          </section>

          {analysis.resolvedFindings?.length ? (
            <section className={styles.panel} id="no-longer-reported" aria-labelledby="no-longer-reported-heading">
              <div className={styles.panelHeader}>
                <CheckCircle2 size={18} aria-hidden="true" />
                <div>
                  <h2 id="no-longer-reported-heading">No longer reported in this scan</h2>
                  <p>Compared with the previous completed scan of this PR</p>
                </div>
                <span className={styles.count}>{analysis.resolvedFindings.length}</span>
              </div>
              <div className={styles.ruleList}>
                <p className={styles.readingNote}>These findings disappeared from this review. They might be fixed, dismissed, or missed because coverage changed. No GitHub thread was automatically resolved.</p>
                {analysis.resolvedFindings.map((finding) => (
                  <article className={styles.rule} key={finding.fingerprint}>
                    <div><strong>{finding.title}</strong><Severity severity={finding.severity} /></div>
                    <p>Previously reported at <code>{finding.path}:{finding.lastKnownLine}</code></p>
                  </article>
                ))}
              </div>
            </section>
          ) : null}

          <section className={styles.panel} id="changes" aria-labelledby="changes-heading">
            <div className={styles.panelHeader}><span className={styles.sectionIndex}>05</span><div><h2 id="changes-heading">Changed files</h2><p>File metadata available from the stored diff</p></div><span className={styles.count}>{analysis.fileChanges.length}</span></div>
            {analysis.fileChanges.length ? (
              <div className={styles.tableScroll}>
                <table className={styles.filesTable}>
                  <thead><tr><th scope="col">File</th><th scope="col">Change</th><th scope="col">Diff size</th><th scope="col">Risk signals</th></tr></thead>
                  <tbody>{analysis.fileChanges.map((file) => (
                    <tr key={file.id}>
                      <td><code>{file.path}</code>{file.previousPath ? <small>From {file.previousPath}</small> : null}</td>
                      <td><span className={styles.changeStatus}>{file.status.toLowerCase()}</span></td>
                      <td><span className={styles.additions}>+{file.additions}</span> <span className={styles.deletions}>−{file.deletions}</span></td>
                      <td><div className={styles.tagList}>{file.riskTags.length ? file.riskTags.map((tag) => <span key={tag}>{tag}</span>) : <span>No tags</span>}</div></td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            ) : <EmptyResult title="No changed files stored" explanation="Diff metadata may not have been persisted or the run did not reach this step." />}
          </section>
        </div>

        <aside className={styles.secondaryColumn} aria-label="Coverage, tests and run metadata">
          <section className={styles.panel} id="coverage" aria-labelledby="coverage-heading">
            <div className={styles.panelHeader}><span className={styles.sectionIndex}>03</span><div><h2 id="coverage-heading">Review coverage</h2><p>What this run actually examined</p></div></div>
            {coverage ? (
              <div className={styles.sideBody}>
                <CoverageMeter label="Files with diff patches" value={coverage.filesWithPatch} total={coverage.selectedFiles} />
                <div className={styles.coverageRow}><span>Selected file records</span><strong>{coverage.selectedFiles}</strong></div>
                <div className={styles.coverageRow}><span>Files without patches</span><strong>{coverage.filesWithoutPatch}</strong></div>
                <div className={styles.coverageRow}><span>AI diff snippets supplied</span><strong>{coverage.modelDiffSnippets}</strong></div>
                <div className={styles.coverageRow}><span>AI specialist passes completed</span><strong>{coverage.specialistPassesCompleted}/3</strong></div>
                <div className={styles.coverageRow}><span>AI report fallback</span><strong>{coverage.aiFallback ? "Yes" : "No"}</strong></div>
                <div className={coverage.partial ? styles.warning : styles.infoNotice}><Info size={16} /><span>{coverage.partial ? "Coverage is partial. Unreviewed code may contain defects." : "The recorded review stages completed without a partial-coverage flag. This is not a full-project or runtime verification."}</span></div>
              </div>
            ) : <div className={styles.sideBody}><div className={styles.warning}><Info size={16} /><span>Coverage telemetry is unavailable for this run. Do not assume all files or checks were covered.</span></div></div>}
          </section>

          <section className={styles.panel} id="tests" aria-labelledby="tests-heading">
            <div className={styles.panelHeader}><span className={styles.sectionIndex}>04</span><div><h2 id="tests-heading">Test references</h2><p>Discovered files vs. unverified suggestions</p></div></div>
            {analysis.testRecommendations.length ? <div className={styles.tests}>{analysis.testRecommendations.map((test) => {
              const isExisting = test.confidence.toLowerCase() === "existing file";
              return <article className={styles.testItem} key={test.id}>
                <span className={isExisting ? styles.existingTest : styles.unverifiedTest}>{isExisting ? <CheckCircle2 size={13} /> : <Info size={13} />}{isExisting ? "File discovered" : "Not verified"}</span>
                <code>{test.testPath}</code>
                <p>{test.reason}</p>
              </article>;
            })}<p className={styles.readingNote}><TestTubeDiagonal size={15} /> Discovered test files are not proof that tests ran or passed. Suggested paths might not exist.</p></div> : <EmptyResult title="No test references stored" explanation="No discovered test files or unverified suggestions are available for this run." />}
          </section>

          <section className={styles.panel} aria-labelledby="risk-rules-heading">
            <div className={styles.panelHeader}><ShieldAlert size={18} /><div><h2 id="risk-rules-heading">Deterministic risk signals</h2><p>Rules used for risk scoring</p></div><span className={styles.count}>{analysis.riskFindings.length}</span></div>
            {analysis.riskFindings.length ? <div className={styles.ruleList}>{analysis.riskFindings.map((finding) =>
              <article key={finding.id} className={styles.rule}>
                <div><code>{finding.code}</code><Severity severity={finding.severity} /></div>
                <p>{finding.message}</p>
              </article>
            )}</div> : <EmptyResult title="No recorded risk rules" explanation="No deterministic risk findings were persisted." />}
          </section>

          <section className={styles.panel} id="history" aria-labelledby="history-heading">
            <div className={styles.panelHeader}><span className={styles.sectionIndex}>06</span><div><h2 id="history-heading">Run lifecycle</h2><p>Recorded timestamps, not a full PR history</p></div></div>
            <div className={styles.timeline}>
              <LifecycleEvent icon={<Activity size={14} />} label="Created" value={analysis.createdAt} />
              <LifecycleEvent icon={<Clock3 size={14} />} label="Started" value={analysis.startedAt} />
              <LifecycleEvent icon={<CheckCircle2 size={14} />} label="Completed" value={analysis.completedAt} />
              <LifecycleEvent icon={<AlertCircle size={14} />} label="Failed" value={analysis.failedAt} />
            </div>
            <div className={styles.runIds}>
              <span><GitBranch size={14} /> Head <code>{analysis.headSha.slice(0, 12)}</code></span>
              {analysis.baseSha ? <span><Layers3 size={14} /> Base <code>{analysis.baseSha.slice(0, 12)}</code></span> : null}
              <span><MessageSquare size={14} /> GitHub comment: {hasComment ? "Recorded" : "Not recorded"}</span>
            </div>
            {analysis.errorMessage ? <p className={styles.sensitiveNote}>The run stored an error. Raw internal error details are hidden here to avoid revealing secrets.</p> : null}
          </section>
        </aside>
      </div>
      <footer className={styles.footer}>
        <span><BookOpenCheck size={15} /> Review evidence is advisory; confirm findings before acting.</span>
        <Link href={backHref}>Back to {backLabel} <ArrowLeft size={14} /></Link>
      </footer>
    </main>
  );
}

function ReportList({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return <section className={styles.reportList}><h3>{title}</h3>{items.length
    ? <ul>{items.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul>
    : <p className={styles.muted}>{empty}</p>}</section>;
}

function CoverageMeter({ label, value, total }: { label: string; value: number; total: number }) {
  const ratio = total > 0 ? Math.min(100, Math.max(0, (value / total) * 100)) : 0;
  return <div className={styles.meter}><div><span>{label}</span><strong>{value} / {total}</strong></div>
    <div className={styles.meterTrack} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={Math.max(0, total)} aria-valuenow={Math.max(0, Math.min(value, total))}><span style={{ width: `${ratio}%` }} /></div></div>;
}

function LifecycleEvent({ icon, label, value }: { icon: React.ReactNode; label: string; value: string | null }) {
  return <div className={styles.timelineEvent}><span className={styles.timelineIcon}>{icon}</span><div><strong>{label}</strong><span>{value ? formatDate(value) : "Not recorded"}</span></div></div>;
}
