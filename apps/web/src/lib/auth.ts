const apiBaseUrl =
  process.env.NEXT_PUBLIC_API_BASE_URL?.replace(/\/$/, "") ??
  "http://localhost:4000";

export type AuthMeResponse = {
  authenticated: boolean;
  user: {
    id: string;
    githubUserId: string | null;
    githubLogin: string | null;
    name: string | null;
    email: string | null;
    avatarUrl: string | null;
  } | null;
};

export function githubLoginUrl() {
  return `${apiBaseUrl}/api/auth/github/login`;
}

export function githubLogoutUrl() {
  return `${apiBaseUrl}/api/auth/logout`;
}

export async function getCurrentUser(cookieHeader?: string) {
  try {
    const response = await fetch(`${apiBaseUrl}/api/auth/me`, {
      cache: "no-store",
      headers: {
        accept: "application/json",
        ...(cookieHeader ? { cookie: cookieHeader } : {})
      }
    });

    if (!response.ok) {
      return null;
    }

    return (await response.json()) as AuthMeResponse;
  } catch {
    return null;
  }
}
