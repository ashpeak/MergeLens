"use client";

import Link from "next/link";
import { AlertCircle, RefreshCw } from "lucide-react";

/** Never echo thrown error messages, which can contain API internals. */
export default function DashboardError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <main className="login-shell">
    <section className="login-card" role="alert" aria-labelledby="dashboard-error-title">
      <AlertCircle size={28} style={{ margin: "0 auto 18px", color: "#71717a" }} />
      <h1 id="dashboard-error-title">Unable to display this view</h1>
      <p className="subtitle" style={{ margin: "12px 0 25px", lineHeight: 1.7 }}>Something went wrong while loading this page. Try again; no settings were changed.</p>
      <div className="action-buttons">
        <button type="button" className="btn-primary" onClick={reset}><RefreshCw size={16} /> Try again</button>
        <Link href="/" className="btn-secondary">Dashboard</Link>
      </div>
    </section>
  </main>;
}
