import { RefreshCw } from "lucide-react";

/** App Router streaming fallback; never displays placeholder account data. */
export default function DashboardLoading() {
  return <main className="app-shell dashboard-shell" aria-busy="true" aria-label="Loading your dashboard">
    <header className="topbar">
      <div><p className="eyebrow">PR QUALITY WORKSPACE</p><h1>MergeLens</h1><p className="dashboard-subtitle"><RefreshCw size={14} className="loading-spinner" /> Loading your dashboard…</p></div>
    </header>
    <div className="summary-grid dashboard-summary" aria-hidden="true">{[0, 1, 2, 3].map((index) => <div className="loading-skeleton loading-stat" key={index} />)}</div>
    <div className="loading-skeleton loading-bar" aria-hidden="true" />
    <div className="loading-layout" aria-hidden="true"><div className="loading-skeleton loading-panel" /><div className="loading-skeleton loading-panel" /></div>
  </main>;
}
