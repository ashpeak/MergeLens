import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";

type GoogleServiceAccountCredentials = {
  client_email: string;
  private_key: string;
  token_uri?: string;
};

function base64UrlEncode(value: string | Buffer) {
  return Buffer.from(value)
    .toString("base64")
    .replaceAll("=", "")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

function parseServiceAccountJson(value: string) {
  return JSON.parse(value) as GoogleServiceAccountCredentials;
}

export async function loadGoogleServiceAccountCredentials(input: {
  credentialsJson?: string;
  credentialsFile?: string;
}) {
  if (input.credentialsJson) {
    return parseServiceAccountJson(input.credentialsJson);
  }

  if (input.credentialsFile) {
    return parseServiceAccountJson(await readFile(input.credentialsFile, "utf8"));
  }

  throw new Error(
    "Vertex AI requires GOOGLE_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS."
  );
}

export function createGoogleServiceAccountJwt(input: {
  credentials: GoogleServiceAccountCredentials;
  scope: string;
  now?: () => number;
}) {
  const now = input.now ?? (() => Math.floor(Date.now() / 1000));
  const issuedAt = now();
  const expiresAt = issuedAt + 3600;
  const header = base64UrlEncode(
    JSON.stringify({
      alg: "RS256",
      typ: "JWT"
    })
  );
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: input.credentials.client_email,
      scope: input.scope,
      aud: input.credentials.token_uri ?? "https://oauth2.googleapis.com/token",
      iat: issuedAt,
      exp: expiresAt
    })
  );
  const signingInput = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .sign(input.credentials.private_key.replaceAll("\\n", "\n"));

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export async function createGoogleAccessToken(input: {
  credentialsJson?: string;
  credentialsFile?: string;
  fetchImpl?: typeof fetch;
}) {
  const credentials = await loadGoogleServiceAccountCredentials(input);
  const tokenUri = credentials.token_uri ?? "https://oauth2.googleapis.com/token";
  const assertion = createGoogleServiceAccountJwt({
    credentials,
    scope: "https://www.googleapis.com/auth/cloud-platform"
  });
  const response = await (input.fetchImpl ?? fetch)(tokenUri, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    })
  });

  if (!response.ok) {
    throw new Error(
      `Google OAuth token request failed: ${response.status} ${response.statusText} ${await response.text()}`
    );
  }

  const body = (await response.json()) as {
    access_token?: string;
  };

  if (!body.access_token) {
    throw new Error("Google OAuth response did not include an access token.");
  }

  return body.access_token;
}
