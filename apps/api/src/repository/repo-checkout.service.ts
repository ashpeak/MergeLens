import { execFile } from "node:child_process";
import { lstat, mkdtemp, mkdir, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ownerPattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/;
const repositoryPattern = /^[a-zA-Z0-9_.-]{1,100}$/;
const shaPattern = /^[a-fA-F0-9]{40}$/;

export type CheckoutFilesystem = {
  lstat(targetPath: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>;
  realpath(targetPath: string): Promise<string>;
  mkdir(targetPath: string): Promise<unknown>;
  mkdtemp(prefix: string): Promise<string>;
};

export type CheckoutGitRunner = (
  args: readonly string[],
  cwd: string,
  childEnvironment: Readonly<NodeJS.ProcessEnv>
) => Promise<void>;

export type CheckoutDependencies = {
  files?: CheckoutFilesystem;
  runGit?: CheckoutGitRunner;
};

const defaultFiles: CheckoutFilesystem = { lstat, realpath, mkdir, mkdtemp };

export function getDefaultRepoWorkspaceRoot() {
  // Anchored to this module, never to the process working directory.
  return path.join(projectRoot, ".mergelens", "repos");
}

function ensureContained(parent: string, child: string) {
  const relative = path.relative(parent, child);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)) {
    throw new Error("Repository checkout path must stay inside the project workspace");
  }
}

function validateInput(input: RepoCheckoutInput) {
  if (!ownerPattern.test(input.owner) ||
    !repositoryPattern.test(input.repo) ||
    input.repo === "." || input.repo === ".." ||
    !shaPattern.test(input.headSha)) {
    throw new Error("Invalid GitHub repository identifier or commit SHA");
  }
  if (!/^[\x21-\x7e]{1,4096}$/.test(input.token)) {
    throw new Error("Invalid GitHub installation token");
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === code;
}

async function verifyRealDirectory(files: CheckoutFilesystem, targetPath: string) {
  const info = await files.lstat(targetPath);
  const realPath = path.resolve(await files.realpath(targetPath));
  // Relative comparison is case-insensitive on Windows, avoiding false alarms
  // when realpath changes drive-letter or component casing.
  if (!info.isDirectory() || info.isSymbolicLink() ||
    path.relative(realPath, targetPath) !== "") {
    throw new Error("Repository workspace contains a symlink or non-directory path");
  }
}

/** Create one ancestor at a time, refusing existing symlinks and junctions. */
async function prepareWorkspaceRoot(files: CheckoutFilesystem, workspaceRoot: string) {
  ensureContained(projectRoot, workspaceRoot);
  const designatedWorkspace = getDefaultRepoWorkspaceRoot();
  if (workspaceRoot !== designatedWorkspace) {
    ensureContained(designatedWorkspace, workspaceRoot);
  }
  await verifyRealDirectory(files, projectRoot);
  let current = projectRoot;
  for (const segment of path.relative(projectRoot, workspaceRoot).split(path.sep)) {
    current = path.join(current, segment);
    try {
      await files.mkdir(current);
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }
    await verifyRealDirectory(files, current);
  }
}

export function createGitHubGitAuthHeader(token: string) {
  return `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
}

function gitChildEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  // Strip inherited Git overrides, including ASKPASS, alternate config, object
  // directories, namespaces, templates and preexisting GIT_CONFIG_VALUE_*.
  // Never mutate process.env: simultaneous checkouts may use different tokens.
  for (const key of Object.keys(environment)) {
    if (key.toUpperCase().startsWith("GIT_")) delete environment[key];
  }
  return {
    ...environment,
    // Ignore ambient global/system credentials and credential helpers.
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0"
  };
}

async function runGit(
  args: readonly string[],
  cwd: string,
  childEnvironment: Readonly<NodeJS.ProcessEnv>
) {
  try {
    await execFileAsync("git", [...args], {
      cwd,
      windowsHide: true,
      maxBuffer: 1024 * 1024 * 10,
      env: { ...childEnvironment }
    });
  } catch {
    // Do not propagate stderr, stdout or a command-wrapper error: an upstream
    // Git helper/transport could echo the Authorization header into them.
    throw new Error("Git checkout command failed");
  }
}

export async function checkoutGitHubRepository(
  input: RepoCheckoutInput,
  dependencies: CheckoutDependencies = {}
): Promise<RepoCheckoutResult> {
  validateInput(input);
  const files = dependencies.files ?? defaultFiles;
  const runGitCommand = dependencies.runGit ?? runGit;
  const workspaceRoot = path.resolve(input.workspaceRoot ?? getDefaultRepoWorkspaceRoot());
  await prepareWorkspaceRoot(files, workspaceRoot);

  // Each invocation gets a fresh directory even for identical owner/repo/SHA.
  // A failed Git command leaves its isolated checkout intact, never deletes it.
  const checkoutPath = await files.mkdtemp(path.join(workspaceRoot, "checkout-"));
  ensureContained(workspaceRoot, checkoutPath);
  if (path.dirname(checkoutPath) !== workspaceRoot) {
    throw new Error("Checkout allocator returned a path outside the workspace");
  }
  await verifyRealDirectory(files, checkoutPath);

  // Git reads this per-child env as transient command-scoped config. No token
  // goes to args, the remote URL or a config file that could survive a crash.
  const childEnvironment = gitChildEnvironment();
  // Only the fetch child needs an installation token. Init, remote-add and
  // checkout run with the same sanitized environment but without auth.
  const fetchEnvironment: NodeJS.ProcessEnv = {
    ...childEnvironment,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: createGitHubGitAuthHeader(input.token)
  };
  const commands: readonly (readonly string[])[] = [
    ["init", "--initial-branch=main"],
    ["remote", "add", "origin", `https://github.com/${input.owner}/${input.repo}.git`],
    ["-c", "protocol.version=2", "fetch", "--depth=1", "origin", input.headSha],
    // Check out symlink entries as plain text, never filesystem links.
    ["-c", "core.symlinks=false", "checkout", "--detach", "FETCH_HEAD"]
  ];
  for (const args of commands) {
    await verifyRealDirectory(files, workspaceRoot);
    await verifyRealDirectory(files, checkoutPath);
    await runGitCommand(
      args, checkoutPath, args.includes("fetch") ? fetchEnvironment : childEnvironment
    );
  }
  return { checkoutPath, headSha: input.headSha };
}

/** Legacy worker startup hook. Deliberately non-destructive. */
export async function cleanupOldCheckouts(input?: {
  workspaceRoot?: string;
  maxAgeMs?: number;
}) {
  void input;
  return { removedCount: 0 };
}
