import Link from "next/link";
import { headers } from "next/headers";
import { Code2, KeyRound } from "lucide-react";

import { getCurrentUser, githubLoginUrl, githubLogoutUrl } from "../../lib/auth";

export const dynamic = "force-dynamic";

export default async function LoginPage({
  searchParams
}: {
  searchParams?: Promise<{ error?: string; installed?: string }>;
}) {
  const headerList = await headers();
  const auth = await getCurrentUser(headerList.get("cookie") ?? undefined);
  const params = searchParams ? await searchParams : {};

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Account access</p>
          <h1>{auth?.authenticated ? "Signed in" : "Sign in with GitHub"}</h1>
        </div>
        <Link className="icon-button" href="/">
          Dashboard
        </Link>
      </header>

      <section className="setup-grid">
        <div className="panel wide">
          <div className="panel-header">
            <div>
              <h2>GitHub OAuth</h2>
              <p>
                ReviewForge uses the GitHub App OAuth credentials and stores a
                signed HTTP-only session cookie. It does not create fake
                accounts.
              </p>
            </div>
          </div>
          {params.error ? (
            <p className="error-banner">GitHub login failed: {params.error}</p>
          ) : null}
          {params.installed ? (
            <p className="success-banner">
              GitHub App installation completed. Continue with GitHub to create
              your ReviewForge session.
            </p>
          ) : null}
          <div className="setup-steps">
            {auth?.authenticated ? (
              <article className="setup-step">
                <div className="metric-icon">
                  <KeyRound size={20} />
                </div>
                <div>
                  <strong>{auth.user?.githubLogin ?? auth.user?.email}</strong>
                  <p>
                    Your GitHub OAuth session is active. Dashboard data is still
                    limited to connected installations.
                  </p>
                  <a className="primary-link secondary" href={githubLogoutUrl()}>
                    Sign out
                  </a>
                </div>
              </article>
            ) : (
              <>
                <article className="setup-step">
                  <div className="metric-icon">
                    <Code2 size={20} />
                  </div>
                  <div>
                    <strong>Use the GitHub App callback URL</strong>
                    <p>
                      The callback URL configured in GitHub must point to
                      /api/auth/github/callback on the same API origin used by
                      the dashboard.
                    </p>
                  </div>
                </article>
                <article className="setup-step">
                  <div className="metric-icon">
                    <KeyRound size={20} />
                  </div>
                  <div>
                    <strong>Start OAuth</strong>
                    <p>
                      Continue to GitHub, approve the app, and return with a
                      real ReviewForge session.
                    </p>
                  </div>
                </article>
                <a className="primary-link" href={githubLoginUrl()}>
                  Continue with GitHub
                </a>
              </>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
