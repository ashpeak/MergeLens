import Link from "next/link";
import { Code2, KeyRound } from "lucide-react";

export default function LoginPage() {
  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Login setup</p>
          <h1>GitHub OAuth is not configured</h1>
        </div>
        <Link className="icon-button" href="/">
          Dashboard
        </Link>
      </header>

      <section className="setup-grid">
        <div className="panel wide">
          <div className="panel-header">
            <div>
              <h2>Required GitHub OAuth settings</h2>
              <p>
                ReviewForge should not create fake accounts. Configure OAuth on
                the same GitHub App before enabling login.
              </p>
            </div>
          </div>
          <div className="setup-steps">
            <article className="setup-step">
              <div className="metric-icon">
                <Code2 size={20} />
              </div>
              <div>
                <strong>Enable OAuth in the GitHub App</strong>
                <p>
                  Set callback URL to http://localhost:3000/api/auth/github/callback
                  for local development.
                </p>
              </div>
            </article>
            <article className="setup-step">
              <div className="metric-icon">
                <KeyRound size={20} />
              </div>
              <div>
                <strong>Set client credentials</strong>
                <p>
                  Add GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET to apps/api/.env.
                  OAuth route implementation is the next security milestone.
                </p>
              </div>
            </article>
          </div>
        </div>
      </section>
    </main>
  );
}
