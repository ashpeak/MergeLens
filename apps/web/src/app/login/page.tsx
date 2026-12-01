import Link from "next/link";
import { headers } from "next/headers";
import { ArrowRight, GitBranch } from "lucide-react";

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
    <main className="login-shell">
      <div className="login-card glass-panel">
        <div className="login-header">
          <div className="logo-glow"></div>
          <h1>MergeLens</h1>
          <p className="subtitle">AI-powered PR risk analysis</p>
        </div>

        {params.error && (
          <p className="error-banner">Login failed: {params.error}</p>
        )}
        {params.installed && (
          <p className="success-banner">
            App installed successfully. Sign in below.
          </p>
        )}

        <div className="login-actions">
          {auth?.authenticated ? (
            <div className="auth-status">
              <div className="user-info">
                <span className="user-name">{auth.user?.githubLogin ?? auth.user?.email}</span>
                <span className="user-badge">Authenticated</span>
              </div>
              <div className="action-buttons">
                <Link href="/" className="btn-primary">
                  Go to Dashboard <ArrowRight size={18} />
                </Link>
                <a href={githubLogoutUrl()} className="btn-secondary">
                  Sign out
                </a>
              </div>
            </div>
          ) : (
            <a href={githubLoginUrl()} className="btn-primary login-btn">
              <GitBranch size={20} />
              Continue with GitHub
            </a>
          )}
        </div>
      </div>
    </main>
  );
}
