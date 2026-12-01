import { FileSearch } from "lucide-react";

export default function AnalysisLoading() {
  return <main className="app-shell" aria-label="Loading analysis" aria-busy="true">
    <div className="topbar"><div><p className="eyebrow">PULL REQUEST REVIEW</p><h1><FileSearch size={22} className="loading-spinner" /> Loading review evidence…</h1></div></div>
    <div className="loading-skeleton loading-bar" aria-hidden="true" />
    <div className="summary-grid" aria-hidden="true">{[0, 1, 2, 3].map((item) => <div key={item} className="loading-skeleton loading-stat" />)}</div>
    <div className="loading-layout" aria-hidden="true"><div className="loading-skeleton loading-panel" /><div className="loading-skeleton loading-panel" /></div>
  </main>;
}
