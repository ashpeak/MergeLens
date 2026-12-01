import { z } from "zod";

import { prisma } from "../db/prisma.js";
import { createGitHubAppJwt, createInstallationAccessToken } from "../github/github-app-auth.js";
import { fetchWithRateLimitRetry } from "../github/rate-limit.js";
import type { GitHubUserProfile } from "./auth.service.js";

const githubApi = "https://api.github.com";
const maxPages = 20;
const identity = z.object({
  id: z.number().int().positive().safe(),
  login: z.string().min(1).max(100),
  type: z.string()
});
const installationSchema = z.object({
  id: z.number().int().positive().safe(),
  account: identity,
  target_type: z.string().optional(),
  suspended_at: z.string().nullable().optional()
});
const repositorySchema = z.object({
  id: z.number().int().positive().safe(),
  name: z.string().min(1).max(100).regex(/^[\w.-]+$/),
  full_name: z.string().min(3).max(255),
  owner: z.object({ login: z.string().min(1).max(100) }),
  default_branch: z.string().nullable().optional()
});
type RepositoryFromGitHub = z.infer<typeof repositorySchema>;

type SyncTransaction = {
  installation: {
    findUnique(args: unknown): Promise<{ id: string; userId: string | null } | null>;
    upsert(args: unknown): Promise<{ id: string }>;
  };
  repository: {
    upsert(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
};

export type PersonalInstallationSyncStore = {
  $transaction<T>(callback: (tx: SyncTransaction) => Promise<T>): Promise<T>;
};

type FetchInstallationToken = (installationId: number, appJwt: string) => Promise<string>;

/**
 * Reconcile only verified *personal* installations with a GitHub account id
 * equal to the authenticated OAuth profile. Login or repository-owner name
 * matches alone are not authority to claim an organization installation.
 *
 * All GET pages must succeed before any DB mutation for that installation.
 * Login can keep working when GitHub is unavailable; the route catches
 * failures without logging tokens, upstream responses or user profile data.
 */
export async function synchronizePersonalGitHubInstallations(input: {
  profile: GitHubUserProfile;
  userId: string;
  db?: PersonalInstallationSyncStore;
  fetchImpl?: typeof fetch;
  appJwt?: string;
  getInstallationToken?: FetchInstallationToken;
}) {
  if (!Number.isSafeInteger(input.profile.id) || input.profile.id <= 0 || !input.userId) {
    throw new Error("Invalid installation synchronization identity");
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const appJwt = input.appJwt ?? createGitHubAppJwt();
  const database = input.db ?? (prisma as unknown as PersonalInstallationSyncStore);
  const headers = (token: string) => ({
    accept: "application/vnd.github+json",
    authorization: "Bearer " + token,
    "user-agent": "MergeLens",
    "x-github-api-version": "2022-11-28"
  });
  async function readPage(url: string, token: string) {
    const response = await fetchWithRateLimitRetry(url, {
      method: "GET",
      headers: headers(token),
      redirect: "error",
      signal: AbortSignal.timeout(10_000)
    }, fetchImpl);
    if (!response.ok) throw new Error("GitHub installation listing unavailable");
    return { body: await response.json() as unknown, hasNext: response.headers.get("link")?.includes('rel="next"') ?? false };
  }

  const installations: Array<z.infer<typeof installationSchema>> = [];
  for (let page = 1; page <= maxPages; page++) {
    const result = await readPage(`${githubApi}/app/installations?per_page=100&page=${page}`, appJwt);
    installations.push(...z.array(installationSchema).parse(result.body));
    if (!result.hasNext) break;
    if (page === maxPages) throw new Error("GitHub installation listing incomplete");
  }

  let syncedInstallations = 0;
  let syncedRepositories = 0;
  for (const installation of installations) {
    if (installation.account.type !== "User" ||
        (installation.target_type && installation.target_type !== "User") ||
        installation.account.id !== input.profile.id ||
        installation.account.login.toLowerCase() !== input.profile.login.toLowerCase() ||
        installation.suspended_at) continue;

    const getToken = input.getInstallationToken ??
      (async (installationId: number, jwt: string) =>
        (await createInstallationAccessToken({
          installationId, appJwt: jwt, fetchImpl
        })).token);
    const token = await getToken(installation.id, appJwt);
    const repositories: RepositoryFromGitHub[] = [];
    let total: number | undefined;
    for (let page = 1; page <= maxPages; page++) {
      const result = await readPage(
        `${githubApi}/installation/repositories?per_page=100&page=${page}`, token
      );
      const parsed = z.object({
        total_count: z.number().int().nonnegative().safe(),
        repositories: z.array(repositorySchema)
      }).parse(result.body);
      if (total !== undefined && total !== parsed.total_count) {
        throw new Error("GitHub installation repository listing changed during synchronization");
      }
      total = parsed.total_count;
      repositories.push(...parsed.repositories);
      if (!result.hasNext) break;
      if (page === maxPages) throw new Error("GitHub installation repository listing incomplete");
    }
    if (repositories.length !== total ||
        new Set(repositories.map((repo) => repo.id)).size !== repositories.length ||
        repositories.some((repo) =>
          repo.owner.login.toLowerCase() !== installation.account.login.toLowerCase() ||
          repo.full_name.toLowerCase() !==
            `${repo.owner.login}/${repo.name}`.toLowerCase())) {
      throw new Error("GitHub installation repositories could not be verified");
    }

    const applied = await database.$transaction(async (tx) => {
      const key = { githubInstallationId: BigInt(installation.id) };
      const current = await tx.installation.findUnique({ where: key });
      // Do not silently transfer a previously linked installation between
      // MergeLens accounts, even if the remote data now looks different.
      if (current?.userId && current.userId !== input.userId) return false;
      const saved = await tx.installation.upsert({
        where: key,
        update: {
          userId: input.userId,
          accountLogin: installation.account.login,
          accountType: "User"
        },
        create: {
          ...key,
          userId: input.userId,
          accountLogin: installation.account.login,
          accountType: "User"
        }
      });
      const ids = repositories.map((repo) => BigInt(repo.id));
      for (const repo of repositories) {
        await tx.repository.upsert({
          where: { githubRepositoryId: BigInt(repo.id) },
          update: {
            installationId: saved.id,
            owner: repo.owner.login,
            name: repo.name,
            fullName: repo.full_name,
            defaultBranch: repo.default_branch,
            isActive: true
          },
          create: {
            githubRepositoryId: BigInt(repo.id),
            installationId: saved.id,
            owner: repo.owner.login,
            name: repo.name,
            fullName: repo.full_name,
            defaultBranch: repo.default_branch,
            isActive: true
          }
        });
      }
      // Full authenticated listing is authoritative. Preserve historical
      // repository records while marking removed access inactive.
      await tx.repository.updateMany({
        where: {
          installationId: saved.id,
          githubRepositoryId: { notIn: ids }
        },
        data: { isActive: false }
      });
      return true;
    });
    if (applied) {
      syncedInstallations++;
      syncedRepositories += repositories.length;
    }
  }
  return { syncedInstallations, syncedRepositories };
}
