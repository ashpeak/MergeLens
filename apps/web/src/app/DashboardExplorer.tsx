"use client";

import Link from "next/link";
import { useState } from "react";
import {
  Activity, ArrowRight, ArrowUpRight, CheckCircle2, ChevronRight,
  Clock3, FileSearch, FolderGit2, GitPullRequest, Search, X
} from "lucide-react";

import type { DashboardHomeDto } from "@mergelens/shared";
import { formatDate, formatRiskLevel, formatStatus, riskClassName, statusClassName } from "../lib/format";
import { filterDashboardItems, githubPullRequestUrl } from "../lib/review-ui";
import styles from "./explorer.module.css";

type Props = {
  home: DashboardHomeDto;
  analysisBasePath: string;
  dashboardHref: string;
};

function Nothing({ title, description }: { title: string; description: string }) {
  return <div className={styles.empty}>
    <FileSearch size={24} aria-hidden="true" />
    <strong>{title}</strong>
    <p>{description}</p>
  </div>;
}

function StatusTags({ risk, status }: {
  risk: DashboardHomeDto["analyses"][number]["riskLevel"];
  status: DashboardHomeDto["analyses"][number]["status"];
}) {
  return <div className={styles.tags}>
    <span className={`pill ${riskClassName(risk)}`}>{formatRiskLevel(risk)}</span>
    <span className={`pill ${statusClassName(status)}`}>{formatStatus(status)}</span>
  </div>;
}

export function DashboardExplorer({ home, analysisBasePath, dashboardHref }: Props) {
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const { selected, visibleRepos, visiblePrs, visibleReports } =
    filterDashboardItems(home, selectedRepo, normalizedQuery);

  const hasActiveFilters = Boolean(selected || normalizedQuery);
  return (
    <section className={styles.workspace} aria-label="Repository and pull request explorer">
      <div className={styles.heading}>
        <div><p className={styles.eyebrow}>REVIEW WORKSPACE</p><h2>Explore your reviews</h2><p>Navigate connected repositories, pull requests and stored analysis runs.</p></div>
        <span className={styles.count}>{home.repositories.length} repositories · {home.pullRequests.length} tracked PRs</span>
      </div>

      <div className={styles.filterBar}>
        <label className={styles.search}>
          <Search size={17} aria-hidden="true" />
          <span className={styles.visuallyHidden}>Search repositories, pull requests and reports</span>
          <input type="search" placeholder="Find a repository, PR title, author or number" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        {hasActiveFilters ? <button type="button" className={styles.clear} onClick={() => { setQuery(""); setSelectedRepo(null); }}><X size={15} /> Clear filters</button> : null}
      </div>

      <div className={styles.columns}>
        <aside className={styles.repoPanel} aria-label="Repositories">
          <div className={styles.panelHeading}><h3>Repositories</h3><span>{visibleRepos.length}</span></div>
          <div className={styles.repoList}>
            <button type="button" className={`${styles.repoItem} ${!selected ? styles.activeRepo : ""}`} aria-pressed={!selected} onClick={() => setSelectedRepo(null)}>
              <span className={styles.repoIcon}><FolderGit2 size={17} /></span>
              <span className={styles.repoText}><strong>All repositories</strong><small>All tracked activity</small></span>
              <ChevronRight size={15} />
            </button>
            {visibleRepos.map((repository) => (
              <button type="button" key={repository.id}
                className={`${styles.repoItem} ${selectedRepo === repository.id ? styles.activeRepo : ""}`}
                aria-pressed={selectedRepo === repository.id}
                onClick={() => setSelectedRepo(repository.id)}>
                <span className={styles.repoIcon}><FolderGit2 size={17} /></span>
                <span className={styles.repoText}><strong>{repository.fullName}</strong><small>{repository.isActive ? "Connected" : "Inactive"} · {repository.pullRequestCount} PRs</small></span>
                <ChevronRight size={15} />
              </button>
            ))}
            {visibleRepos.length === 0 && <Nothing title="No matching repositories" description={normalizedQuery ? "Try a different search or clear the filters." : "No repositories have been connected to this account."} />}
          </div>
          <div className={styles.repoFooter}>{home.demo ? "Demo repository data" : "Showing repositories returned by your GitHub installations"}</div>
        </aside>

        <div className={styles.activityPanel}>
          <div className={styles.panelHeading}>
            <div><p className={styles.eyebrow}>{selected ? selected.fullName : "ALL REPOSITORIES"}</p><h3>Pull requests</h3></div>
            <span>{visiblePrs.length}</span>
          </div>
          <div className={styles.activityList}>
            {visiblePrs.length ? visiblePrs.map((pr) => {
              const reportHref = pr.latestAnalysis ? `${analysisBasePath}/${pr.latestAnalysis.id}` : null;
              const githubHref = githubPullRequestUrl(pr.repositoryFullName, pr.number);
              return <article className={styles.activityCard} key={pr.id}>
                <div className={styles.activityIcon}><GitPullRequest size={19} /></div>
                <div className={styles.activityInfo}>
                  <p className={styles.itemEyebrow}>{pr.repositoryFullName} <span>·</span> #{pr.number} <span>·</span> {pr.isDraft ? "Draft" : pr.state}</p>
                  <h4>{reportHref
                    ? <Link href={reportHref}>{pr.title} <ChevronRight size={14} /></Link>
                    : githubHref ? <a href={githubHref} target="_blank" rel="noopener noreferrer">{pr.title} <ArrowUpRight size={14} /></a> : pr.title}</h4>
                  <p className={styles.itemSub}>By {pr.authorLogin} · updated {formatDate(pr.updatedAt)}</p>
                  {pr.latestAnalysis ? <div className={styles.bottomMeta}><StatusTags risk={pr.latestAnalysis.riskLevel} status={pr.latestAnalysis.status} />{reportHref && <Link href={reportHref} className={styles.reportLink}>View analysis <ArrowRight size={14} /></Link>}</div>
                    : <span className={styles.awaiting}><Clock3 size={13} /> No analysis stored for this PR</span>}
                </div>
              </article>;
            }) : <Nothing title={hasActiveFilters ? "No PRs in this view" : "No pull requests tracked yet"} description={hasActiveFilters ? "Try another repository or a broader search." : "Pull requests will appear here as MergeLens receives events from your installed repositories."} />}
          </div>
        </div>
      </div>

      <section className={styles.historyPanel} aria-labelledby="run-history-heading">
        <div className={styles.panelHeading}>
          <div><p className={styles.eyebrow}>ANALYSIS RUNS</p><h3 id="run-history-heading">Recent review history</h3><p>Stored runs with their actual processing and publication statuses.</p></div>
          <span>{visibleReports.length}</span>
        </div>
        {visibleReports.length ? <div className={styles.runList}>{visibleReports.map((analysis) => (
          <Link href={`${analysisBasePath}/${analysis.id}`} key={analysis.id} className={styles.runItem}>
            <span className={styles.runIcon}>{analysis.status === "COMPLETED" ? <CheckCircle2 size={16} /> : <Activity size={16} />}</span>
            <span className={styles.runInfo}><strong>#{analysis.pullRequestNumber} {analysis.pullRequestTitle}</strong><small>{analysis.repositoryFullName} · {formatDate(analysis.createdAt)}</small></span>
            <StatusTags risk={analysis.riskLevel} status={analysis.status} />
            <ArrowRight size={16} className={styles.runArrow} />
          </Link>
        ))}</div> : <Nothing title="No review runs to show" description={hasActiveFilters ? "No run matched your current filters." : "Analysis run history will appear after your first processed pull request."} />}
      </section>
      {!home.demo && home.repositories.length === 0 && <div className={styles.setupBanner}><FolderGit2 size={19} /><span>Start by installing the GitHub App and connecting a repository.</span><Link href="/login">Manage GitHub sign-in <ArrowRight size={15} /></Link></div>}
      <div className={styles.footnote}><Activity size={14} /> Repository and PR lists show the recent records provided by the dashboard API. <Link href={dashboardHref}>Refresh data</Link> to check for newer events.</div>
    </section>
  );
}
