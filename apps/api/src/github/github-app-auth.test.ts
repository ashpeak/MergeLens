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
  it("rejects invalid installation IDs without an external request", async () => {
    const fetchImpl = vi.fn();
    await expect(createInstallationAccessToken({
      installationId: 0,
      appJwt: "app-jwt",
      fetchImpl
    })).rejects.toThrow("Invalid GitHub installation ID");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not include raw GitHub error bodies or status text in thrown errors", async () => {
    const secret = "secret-credential-from-upstream-error";
    const fetchImpl = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ message: "Authorization " + secret }),
      { status: 403, statusText: "response-" + secret }
    ));
    const call = createInstallationAccessToken({
      installationId: 42,
      appJwt: "app-jwt",
      fetchImpl
    });
    await expect(call).rejects.toThrow("GitHub installation token request failed (HTTP 403)");
    await expect(call).rejects.not.toThrow(secret);
    const options = fetchImpl.mock.calls[0]?.[1];
    expect(options.redirect).toBe("error");
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects invalid JSON and missing credentials with a sanitized error", async () => {
    for (const body of [
      "{private-token-example",
      JSON.stringify({ nope: "test" }),
      JSON.stringify({ token: "t".repeat(12000) })
    ]) {
      const fetchImpl = vi.fn().mockResolvedValue(new Response(body, { status: 201 }));
      await expect(createInstallationAccessToken({
        installationId: 42,
        appJwt: "app-jwt",
        fetchImpl
      })).rejects.toThrow(/GitHub installation token response/);
    }
  });
});
