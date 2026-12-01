import { describe, expect, it, vi } from "vitest";

import {
  synchronizePersonalGitHubInstallations,
  type PersonalInstallationSyncStore
} from "./github-installation-sync.service.js";

const profile = {
  id: 41120065, login: "ashpeak", name: null,
  email: null, avatarUrl: null
};
const personal = {
  id: 12345,
  target_type: "User",
  account: { id: profile.id, login: "ashpeak", type: "User" },
  suspended_at: null
};
const repo = {
  id: 67890, name: "project",
  full_name: "ashpeak/project",
  default_branch: "main",
  owner: { login: "ashpeak" }
};

function createDb(existingUserId: string | null = null) {
  const tx = {
    installation: {
      findUnique: vi.fn().mockResolvedValue(existingUserId === null
        ? null : { id: "installation-uuid", userId: existingUserId }),
      upsert: vi.fn().mockResolvedValue({ id: "installation-uuid" })
    },
    repository: {
      upsert: vi.fn().mockResolvedValue({ id: "repo-uuid" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 })
    }
  };
  const db = { $transaction: vi.fn(async (fn: (value: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { db: db as unknown as PersonalInstallationSyncStore, spy: db, tx };
}

function createFetch(installations: unknown[], repos: unknown[] = [repo]) {
  return vi.fn(async (url: string, options?: RequestInit) => {
    if (url.includes("/app/installations?")) {
      expect(options?.headers).toEqual(expect.objectContaining({
        authorization: "Bearer app-jwt"
      }));
      return new Response(JSON.stringify(installations), { status: 200 });
    }
    if (url.includes("/installation/repositories?")) {
      expect(options?.headers).toEqual(expect.objectContaining({
        authorization: "Bearer installation-token"
      }));
      return new Response(JSON.stringify({
        total_count: repos.length,
        repositories: repos
      }), { status: 200 });
    }
    throw new Error("Unexpected GitHub request");
  }) as unknown as typeof fetch;
}

describe("personal GitHub App installation synchronization", () => {
  it("imports an existing personal installation into a fresh DB after verified OAuth identity", async () => {
    const { db, tx, spy } = createDb();
    const getInstallationToken = vi.fn().mockResolvedValue("installation-token");
    const result = await synchronizePersonalGitHubInstallations({
      profile, userId: "logged-in-user-uuid", db,
      appJwt: "app-jwt",
      getInstallationToken,
      fetchImpl: createFetch([personal])
    });
    expect(result).toEqual({ syncedInstallations: 1, syncedRepositories: 1 });
    expect(getInstallationToken).toHaveBeenCalledWith(12345, "app-jwt");
    expect(spy.$transaction).toHaveBeenCalledOnce();
    expect(tx.installation.upsert).toHaveBeenCalledWith({
      where: { githubInstallationId: 12345n },
      update: expect.objectContaining({
        userId: "logged-in-user-uuid", accountType: "User"
      }),
      create: expect.objectContaining({
        userId: "logged-in-user-uuid", accountLogin: "ashpeak"
      })
    });
    expect(tx.repository.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { githubRepositoryId: 67890n },
      create: expect.objectContaining({
        fullName: "ashpeak/project", installationId: "installation-uuid",
        isActive: true
      })
    }));
    expect(tx.repository.updateMany).toHaveBeenCalledWith({
      where: {
        installationId: "installation-uuid",
        githubRepositoryId: { notIn: [67890n] }
      },
      data: { isActive: false }
    });
  });

  it("never claims organizations, other GitHub IDs, or suspended installations", async () => {
    const { db, spy } = createDb();
    const token = vi.fn();
    const result = await synchronizePersonalGitHubInstallations({
      profile, userId: "logged-in-user-uuid", db,
      appJwt: "app-jwt",
      getInstallationToken: token,
      fetchImpl: createFetch([
        { ...personal, target_type: "Organization", account: { ...personal.account, type: "Organization" } },
        { ...personal, id: 54321, account: { ...personal.account, id: 12 } },
        { ...personal, id: 54322, suspended_at: "2026-10-31T12:00:00Z" }
      ])
    });
    expect(result).toEqual({ syncedInstallations: 0, syncedRepositories: 0 });
    expect(token).not.toHaveBeenCalled();
    expect(spy.$transaction).not.toHaveBeenCalled();
  });

  it("does not steal an existing installation from a different MergeLens account", async () => {
    const { db, tx } = createDb("some-other-user-uuid");
    const result = await synchronizePersonalGitHubInstallations({
      profile, userId: "logged-in-user-uuid", db, appJwt: "app-jwt",
      getInstallationToken: async () => "installation-token",
      fetchImpl: createFetch([personal])
    });
    expect(result.syncedInstallations).toBe(0);
    expect(tx.installation.upsert).not.toHaveBeenCalled();
    expect(tx.repository.upsert).not.toHaveBeenCalled();
  });

  it("fails closed without changing the DB on an incomplete repository listing", async () => {
    const { db, spy } = createDb();
    const fetchImpl = vi.fn(async (url: string) => {
      return url.includes("/app/installations?")
        ? new Response(JSON.stringify([personal]), { status: 200 })
        : new Response(JSON.stringify({ total_count: 2, repositories: [repo] }), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(synchronizePersonalGitHubInstallations({
      profile, userId: "logged-in-user-uuid", db, appJwt: "app-jwt",
      getInstallationToken: async () => "installation-token", fetchImpl
    })).rejects.toThrow("could not be verified");
    expect(spy.$transaction).not.toHaveBeenCalled();
  });

  it("never accepts a mismatched repository owner from GitHub", async () => {
    const { db, spy } = createDb();
    await expect(synchronizePersonalGitHubInstallations({
      profile, userId: "logged-in-user-uuid", db, appJwt: "app-jwt",
      getInstallationToken: async () => "installation-token",
      fetchImpl: createFetch([personal], [{
        ...repo, owner: { login: "other" }, full_name: "other/project"
      }])
    })).rejects.toThrow("could not be verified");
    expect(spy.$transaction).not.toHaveBeenCalled();
  });
});
