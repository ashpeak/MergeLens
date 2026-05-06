import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  createGitHubAppJwt,
  createInstallationAccessToken,
  normalizePrivateKey
} from "./github-app-auth.js";

describe("GitHub App auth", () => {
  it("creates an RS256 GitHub App JWT", () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: {
        type: "pkcs8",
        format: "pem"
      },
      publicKeyEncoding: {
        type: "spki",
        format: "pem"
      }
    });

    const jwt = createGitHubAppJwt({
      appId: "12345",
      privateKey,
      now: () => 1000
    });

    expect(jwt.split(".")).toHaveLength(3);
  });

  it("normalizes escaped private key newlines", () => {
    expect(normalizePrivateKey("a\\nb")).toBe("a\nb");
  });

  it("creates an installation access token through GitHub", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          token: "installation-token",
          expires_at: "2026-07-10T10:00:00Z"
        }),
        {
          status: 201
        }
      )
    );

    await expect(
      createInstallationAccessToken({
        installationId: 123456,
        appJwt: "app-jwt",
        fetchImpl
      })
    ).resolves.toEqual({
      token: "installation-token",
      expiresAt: "2026-07-10T10:00:00Z"
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.github.com/app/installations/123456/access_tokens",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer app-jwt"
        })
      })
    );
  });
});
