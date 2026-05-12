import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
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
    await readFile(inputPath);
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
