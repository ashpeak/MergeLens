import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_API_URL = "https://api.github.com";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

export type AuthPersistence = {
  installation?: {
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  user: {
    upsert(args: unknown): Promise<AuthUserRecord>;
  };
  session: {
    create(args: unknown): Promise<AuthSessionRecord>;
    findUnique(args: unknown): Promise<AuthSessionWithUserRecord | null>;
    update(args: unknown): Promise<AuthSessionRecord>;
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
};

export type AuthUserRecord = {
  id: string;
  githubUserId?: bigint | number | null;
  githubLogin?: string | null;
  name?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
};

export type AuthSessionRecord = {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
};

export type AuthSessionWithUserRecord = AuthSessionRecord & {
  user: AuthUserRecord;
};

export type GitHubUserProfile = {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
};

type GitHubTokenResponse = {
  access_token?: string;
  error?: string;
  error_description?: string;
};

type GitHubUserResponse = {
  id: number;
  login: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
};

type GitHubEmailResponse = Array<{
  email: string;
  primary: boolean;
  verified: boolean;
}>;

function base64Url(buffer: Buffer) {
  return buffer
    .toString("base64")
    .replaceAll("=", "")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function signValue(value: string, secret: string) {
  return base64Url(createHmac("sha256", secret).update(value).digest());
}

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function authDb(db: AuthPersistence = prisma as unknown as AuthPersistence) {
  return db;
}

export function createOAuthState(secret = env.SESSION_SECRET) {
  if (!secret) {
    throw new Error("SESSION_SECRET is required for GitHub OAuth state.");
  }

  const state = base64Url(randomBytes(32));

  return `${state}.${signValue(state, secret)}`;
}

export function verifyOAuthState(input: {
  signedState: string | undefined;
  returnedState: string | undefined;
  secret?: string;
}) {
  const secret = input.secret ?? env.SESSION_SECRET;

  if (!secret || !input.signedState || !input.returnedState) {
    return false;
  }

  const [state, signature] = input.signedState.split(".");

  if (!state || !signature || state !== input.returnedState) {
    return false;
  }

  return safeEqual(signature, signValue(state, secret));
}

export function buildGitHubOAuthAuthorizeUrl(input: {
  clientId?: string;
  state: string;
}) {
  const clientId = input.clientId ?? env.GITHUB_CLIENT_ID;

  if (!clientId) {
    throw new Error("GITHUB_CLIENT_ID is required for GitHub OAuth login.");
  }

  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("state", input.state.split(".")[0] ?? input.state);
  url.searchParams.set("scope", "read:user user:email");

  return url.toString();
}

export async function exchangeGitHubOAuthCode(input: {
  code: string;
  clientId?: string;
  clientSecret?: string;
  fetchImpl?: typeof fetch;
}) {
  const clientId = input.clientId ?? env.GITHUB_CLIENT_ID;
  const clientSecret = input.clientSecret ?? env.GITHUB_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error("GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required.");
  }

  const response = await (input.fetchImpl ?? fetch)(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code: input.code
    })
  });

  if (!response.ok) {
    throw new Error(
      `GitHub OAuth token request failed: ${response.status} ${response.statusText}`
    );
  }

  const body = (await response.json()) as GitHubTokenResponse;

  if (!body.access_token) {
    throw new Error(
      body.error_description ??
        body.error ??
        "GitHub OAuth response did not include an access token."
    );
  }

  return body.access_token;
}

export async function fetchGitHubUserProfile(input: {
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<GitHubUserProfile> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const userResponse = await fetchImpl(`${GITHUB_API_URL}/user`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${input.accessToken}`,
      "user-agent": "ReviewForge"
    }
  });

  if (!userResponse.ok) {
    throw new Error(
      `GitHub user request failed: ${userResponse.status} ${userResponse.statusText}`
    );
  }

  const user = (await userResponse.json()) as GitHubUserResponse;
  let email = user.email ?? null;

  if (!email) {
    const emailResponse = await fetchImpl(`${GITHUB_API_URL}/user/emails`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${input.accessToken}`,
        "user-agent": "ReviewForge"
      }
    });

    if (emailResponse.ok) {
      const emails = (await emailResponse.json()) as GitHubEmailResponse;
      email =
        emails.find((candidate) => candidate.primary && candidate.verified)
          ?.email ??
        emails.find((candidate) => candidate.verified)?.email ??
        null;
    }
  }

  return {
    id: user.id,
    login: user.login,
    name: user.name ?? null,
    email,
    avatarUrl: user.avatar_url ?? null
  };
}

export async function upsertGitHubUser(input: {
  profile: GitHubUserProfile;
  db?: AuthPersistence;
}) {
  const db = authDb(input.db);
  const user = await db.user.upsert({
    where: {
      githubUserId: BigInt(input.profile.id)
    },
    update: {
      githubLogin: input.profile.login,
      name: input.profile.name,
      email: input.profile.email,
      avatarUrl: input.profile.avatarUrl
    },
    create: {
      githubUserId: BigInt(input.profile.id),
      githubLogin: input.profile.login,
      name: input.profile.name,
      email: input.profile.email,
      avatarUrl: input.profile.avatarUrl
    }
  });

  await db.installation?.updateMany({
    where: {
      userId: null,
      OR: [
        {
          accountLogin: input.profile.login,
          OR: [
            {
              accountType: "User"
            },
            {
              accountType: null
            }
          ]
        },
        {
          repositories: {
            some: {
              owner: input.profile.login
            }
          }
        }
      ]
    },
    data: {
      userId: user.id
    }
  });

  return user;
}

export async function createSession(input: {
  userId: string;
  db?: AuthPersistence;
  now?: Date;
}) {
  const token = base64Url(randomBytes(32));
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);

  await authDb(input.db).session.create({
    data: {
      userId: input.userId,
      tokenHash: tokenHash(token),
      expiresAt
    }
  });

  return {
    token,
    expiresAt,
    maxAge: SESSION_TTL_SECONDS
  };
}

export async function findSessionUser(input: {
  token: string | undefined;
  db?: AuthPersistence;
  now?: Date;
}) {
  if (!input.token) {
    return null;
  }

  const session = await authDb(input.db).session.findUnique({
    where: {
      tokenHash: tokenHash(input.token)
    },
    include: {
      user: true
    }
  });

  if (!session) {
    return null;
  }

  const now = input.now ?? new Date();

  if (session.expiresAt <= now) {
    await authDb(input.db).session.deleteMany({
      where: {
        tokenHash: session.tokenHash
      }
    });

    return null;
  }

  await authDb(input.db).session.update({
    where: {
      tokenHash: session.tokenHash
    },
    data: {
      lastUsedAt: now
    }
  });

  return session.user;
}

export async function deleteSession(input: {
  token: string | undefined;
  db?: AuthPersistence;
}) {
  if (!input.token) {
    return { count: 0 };
  }

  return authDb(input.db).session.deleteMany({
    where: {
      tokenHash: tokenHash(input.token)
    }
  });
}
