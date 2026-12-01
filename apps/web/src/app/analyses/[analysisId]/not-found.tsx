import Link from "next/link";
import { ArrowLeft, FileQuestion } from "lucide-react";

export default function AnalysisNotFound() {
  return <main className="login-shell"><section className="login-card" aria-labelledby="analysis-not-found-title">
    <FileQuestion size={30} style={{ margin: "0 auto 18px", color: "#71717a" }} />
    <h1 id="analysis-not-found-title">Review not found</h1>
    <p className="subtitle" style={{ margin: "12px 0 25px", lineHeight: 1.7 }}>The requested analysis was not found or is not accessible with this account.</p>
    <Link href="/" className="btn-primary"><ArrowLeft size={16} /> Return to dashboard</Link>
  </section></main>;
}
