import { execFile } from "node:child_process";
import { access, mkdtemp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type RepoCheckoutInput = {
  owner: string;
  repo: string;
  headSha: string;
  token: string;
  workspaceRoot?: string;
};

export type RepoCheckoutResult = {
  checkoutPath: string;
  headSha: string;
};

const repoSegmentPattern = /[^A-Za-z0-9_.-]/g;

function sanitizePathSegment(value: string) {
  return value.replace(repoSegmentPattern, "-");
}

export function getDefaultRepoWorkspaceRoot() {
  return path.resolve(process.cwd(), "..", "..", ".reviewforge", "repos");
}

async function pathExists(inputPath: string) {
  try {
    await access(inputPath);
    return true;
  } catch {
    return false;
  }
}

function assertInsideWorkspace(workspaceRoot: string, targetPath: string) {
  const relativePath = path.relative(workspaceRoot, targetPath);

  if (
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath) ||
    relativePath === ""
  ) {
    throw new Error(`Unsafe repository checkout path: ${targetPath}`);
  }
}

export function createGitHubGitAuthHeader(token: string) {
  return `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
}

async function runGit(args: string[], cwd: string, gitConfigPath: string) {
  await execFileAsync("git", ["-c", `include.path=${gitConfigPath}`, ...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 1024 * 1024 * 10,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0"
    }
  });
}

export async function checkoutGitHubRepository({
  owner,
  repo,
  headSha,
  token,
  workspaceRoot = getDefaultRepoWorkspaceRoot()
}: RepoCheckoutInput): Promise<RepoCheckoutResult> {
  if (!token) {
    throw new Error("GitHub installation token is required for repo checkout.");
  }

  const resolvedWorkspaceRoot = path.resolve(workspaceRoot);
  const checkoutPath = path.join(
    resolvedWorkspaceRoot,
    sanitizePathSegment(owner),
    sanitizePathSegment(repo),
    sanitizePathSegment(headSha)
  );

  assertInsideWorkspace(resolvedWorkspaceRoot, checkoutPath);
  await mkdir(checkoutPath, { recursive: true });

  const hasGitDirectory = await pathExists(path.join(checkoutPath, ".git", "HEAD"));

  if (!hasGitDirectory) {
    await rm(checkoutPath, { recursive: true, force: true });
    await mkdir(checkoutPath, { recursive: true });
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), "reviewforge-git-"));
  const gitConfigPath = path.join(tempDir, "gitconfig");

  try {
    await writeFile(
      gitConfigPath,
      `[http "https://github.com/"]\n\textraheader = ${createGitHubGitAuthHeader(token)}\n`,
      "utf8"
    );

    await runGit(["init"], checkoutPath, gitConfigPath);
    await runGit(["remote", "remove", "origin"], checkoutPath, gitConfigPath).catch(
      () => undefined
    );
    await runGit(
      ["remote", "add", "origin", `https://github.com/${owner}/${repo}.git`],
      checkoutPath,
      gitConfigPath
    );
    await runGit(["fetch", "--depth=1", "origin", headSha], checkoutPath, gitConfigPath);
    await runGit(["checkout", "--force", "FETCH_HEAD"], checkoutPath, gitConfigPath);
    await runGit(["clean", "-fdx"], checkoutPath, gitConfigPath);

    return {
      checkoutPath,
      headSha
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

const defaultCheckoutMaxAgeMs = 24 * 60 * 60 * 1000;

export async function cleanupOldCheckouts(input?: {
  workspaceRoot?: string;
  maxAgeMs?: number;
}) {
  const workspaceRoot = path.resolve(
    input?.workspaceRoot ?? getDefaultRepoWorkspaceRoot()
  );
  const maxAgeMs = input?.maxAgeMs ?? defaultCheckoutMaxAgeMs;
  const cutoff = Date.now() - maxAgeMs;
  let removedCount = 0;

  try {
    const ownerDirs = await readdir(workspaceRoot);

    for (const ownerDir of ownerDirs) {
      const ownerPath = path.join(workspaceRoot, ownerDir);
      const ownerStat = await stat(ownerPath).catch(() => undefined);

      if (!ownerStat?.isDirectory()) {
        continue;
      }

      const repoDirs = await readdir(ownerPath);

      for (const repoDir of repoDirs) {
        const repoPath = path.join(ownerPath, repoDir);
        const repoStat = await stat(repoPath).catch(() => undefined);

        if (!repoStat?.isDirectory()) {
          continue;
        }

        const shaDirs = await readdir(repoPath);

        for (const shaDir of shaDirs) {
          const shaPath = path.join(repoPath, shaDir);
          const shaStat = await stat(shaPath).catch(() => undefined);

          if (!shaStat?.isDirectory()) {
            continue;
          }

          if (shaStat.mtimeMs < cutoff) {
            await rm(shaPath, { recursive: true, force: true });
            removedCount += 1;
          }
        }
      }
    }
  } catch {
    // Workspace root may not exist yet
  }

  return { removedCount };
}
