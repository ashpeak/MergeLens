import { createSign } from "node:crypto";

import { env } from "../config/env.js";

export type GitHubAppAuthConfig = {
  appId?: string;
  privateKey?: string;
  now?: () => number;
};

function base64UrlEncode(value: string | Buffer) {
  return Buffer.from(value)
    .toString("base64")
    .replaceAll("=", "")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

export function normalizePrivateKey(privateKey: string) {
  return privateKey.replaceAll("\\n", "\n");
}

export function createGitHubAppJwt({
  appId = env.GITHUB_APP_ID,
  privateKey = env.GITHUB_APP_PRIVATE_KEY,
  now = () => Math.floor(Date.now() / 1000)
}: GitHubAppAuthConfig = {}) {
  if (!appId) {
    throw new Error("GITHUB_APP_ID is required for GitHub App authentication.");
  }

  if (!privateKey) {
    throw new Error(
      "GITHUB_APP_PRIVATE_KEY is required for GitHub App authentication."
    );
  }

  const issuedAt = now() - 60;
  const expiresAt = issuedAt + 9 * 60;
  const header = base64UrlEncode(
    JSON.stringify({
      alg: "RS256",
      typ: "JWT"
    })
  );
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: issuedAt,
      exp: expiresAt,
      iss: appId
    })
  );
  const signingInput = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .sign(normalizePrivateKey(privateKey));

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export async function createInstallationAccessToken(input: {
  installationId: number;
  appJwt?: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
}) {
  if (!Number.isSafeInteger(input.installationId) || input.installationId <= 0) {
    throw new Error("Invalid GitHub installation ID");
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const appJwt = input.appJwt ?? createGitHubAppJwt();
  const apiBaseUrl = input.apiBaseUrl ?? "https://api.github.com";
  const response = await fetchImpl(
    `${apiBaseUrl}/app/installations/${input.installationId}/access_tokens`,
    {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${appJwt}`,
        "user-agent": "MergeLens",
        "x-github-api-version": "2022-11-28"
      }
    }
  );

  if (!response.ok) {
    throw new Error(
      "GitHub installation token request failed (HTTP " + response.status + ")"
    );
  }

  let rawBody: unknown;
  try {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("empty response");
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytesRead += part.value.byteLength;
      if (bytesRead > 8192) {
        void reader.cancel().catch(() => undefined);
        throw new Error("response too large");
      }
      chunks.push(Buffer.from(part.value));
    }
    rawBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("GitHub installation token response invalid.");
  }
  const body = (rawBody ?? {}) as {
    token?: string;
    expires_at?: string;
  };

  if (typeof body.token !== "string" || body.token.length === 0 ||
      body.token.length > 4096) {
    throw new Error("GitHub installation token response did not include a token.");
  }

  return {
    token: body.token,
    expiresAt: body.expires_at
  };
}
