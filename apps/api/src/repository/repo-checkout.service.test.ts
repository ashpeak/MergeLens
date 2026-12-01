import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  checkoutGitHubRepository,
  cleanupOldCheckouts,
  createGitHubGitAuthHeader,
  getDefaultRepoWorkspaceRoot,
  type CheckoutFilesystem,
  type CheckoutGitRunner
} from "./repo-checkout.service.js";

const repoRoot = path.resolve(getDefaultRepoWorkspaceRoot(), "../..");
const workspaceRoot = path.join(repoRoot, ".mergelens", "repos");
const input = {
  owner: "acme",
  repo: "checkout-service",
  headSha: "a".repeat(40),
  token: "installation-token",
  workspaceRoot
};

function fakeFilesystem() {
  const dirs = new Set([repoRoot]);
  const symlinks = new Set<string>();
  let sequence = 0;
  const lstat = vi.fn(async (target: string) => {
    if (!dirs.has(target) && !symlinks.has(target)) {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }
    return {
      isDirectory: () => dirs.has(target) || symlinks.has(target),
      isSymbolicLink: () => symlinks.has(target)
    };
  });
  const realpath = vi.fn(async (target: string) =>
    symlinks.has(target) ? path.join(repoRoot, "elsewhere") : target);
  const mkdir = vi.fn(async (target: string) => {
    if (!dirs.has(path.dirname(target))) {
      throw Object.assign(new Error("missing parent"), { code: "ENOENT" });
    }
    if (dirs.has(target) || symlinks.has(target)) {
      throw Object.assign(new Error("exists"), { code: "EEXIST" });
    }
    dirs.add(target);
  });
  const mkdtemp = vi.fn(async (prefix: string) => {
    if (!dirs.has(path.dirname(prefix))) throw new Error("workspace does not exist");
    const target = `${prefix}${++sequence}`;
    dirs.add(target);
    return target;
  });
  return {
    files: { lstat, realpath, mkdir, mkdtemp } as CheckoutFilesystem,
    dirs, symlinks, mkdir, mkdtemp, lstat
  };
}

describe("repo checkout service", () => {
  it("builds a GitHub-compatible git auth header without embedding tokens in remotes", () => {
    expect(createGitHubGitAuthHeader("installation-token")).toBe(
      `AUTHORIZATION: basic ${Buffer.from("x-access-token:installation-token").toString("base64")}`
    );
  });

  it("uses a project-anchored workspace independent of the caller's cwd", () => {
    expect(getDefaultRepoWorkspaceRoot()).toBe(workspaceRoot);
    expect(path.relative(repoRoot, workspaceRoot)).toBe(path.join(".mergelens", "repos"));
  });

  it("isolates parallel same-SHA checkouts with non-destructive git calls", async () => {
    const fs = fakeFilesystem();
    const commands: Array<{
      args: readonly string[];
      cwd: string;
      environment: Readonly<NodeJS.ProcessEnv>;
    }> = [];
    const git: CheckoutGitRunner = vi.fn(async (args, cwd, environment) => {
      expect(path.relative(workspaceRoot, cwd).startsWith("checkout-")).toBe(true);
      expect(environment.GIT_CONFIG_GLOBAL).toBeTruthy();
      expect(environment.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(environment.GIT_TERMINAL_PROMPT).toBe("0");
      if (args.includes("fetch")) {
        expect(environment).toMatchObject({
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
          GIT_CONFIG_VALUE_0: createGitHubGitAuthHeader(input.token)
        });
      } else {
        expect(environment.GIT_CONFIG_COUNT).toBeUndefined();
        expect(environment.GIT_CONFIG_KEY_0).toBeUndefined();
        expect(environment.GIT_CONFIG_VALUE_0).toBeUndefined();
      }
      commands.push({ args, cwd, environment });
    });

    const [first, second] = await Promise.all([
      checkoutGitHubRepository(input, { files: fs.files, runGit: git }),
      checkoutGitHubRepository(input, { files: fs.files, runGit: git })
    ]);

    expect(first.checkoutPath).not.toBe(second.checkoutPath);
    expect(first.headSha).toBe(input.headSha);
    expect(second.headSha).toBe(input.headSha);
    expect(commands).toHaveLength(8);
    expect(commands.map((entry) => entry.args.join(" ")).join("\n"))
      .not.toMatch(/\b(clean|reset|push|rm)\b|--force/);
    expect(commands.filter((entry) => entry.args[0] === "fetch")).toHaveLength(0);
    expect(commands.filter((entry) => entry.args.includes("fetch"))).toHaveLength(2);
    expect(commands.every((entry) =>
      !JSON.stringify(entry.args).includes(input.token) &&
      !entry.cwd.includes(input.token) &&
      !JSON.stringify(entry.args).includes("AUTHORIZATION:")
    )).toBe(true);
    expect(Object.keys(fs.files).sort()).toEqual(["lstat", "mkdir", "mkdtemp", "realpath"]);
    expect(fs.dirs.has(first.checkoutPath)).toBe(true);
    expect(fs.dirs.has(second.checkoutPath)).toBe(true);
  });

  it("does not remove checkout directories when git fetch fails", async () => {
    const fs = fakeFilesystem();
    const git = vi.fn(async (args: readonly string[]) => {
      if (args.includes("fetch")) throw new Error("offline");
    });
    await expect(checkoutGitHubRepository(input, { files: fs.files, runGit: git }))
      .rejects.toThrow("offline");
    expect(fs.mkdtemp).toHaveBeenCalledOnce();
    expect([...fs.dirs].filter((dir) => path.basename(dir).startsWith("checkout-")))
      .toHaveLength(1);
  });

  it("never opens persistent credential files, even when a git command fails", async () => {
    const fs = fakeFilesystem();
    const writeFile = vi.fn(() => { throw new Error("should not write credentials"); });
    const unlink = vi.fn(() => { throw new Error("should not unlink credentials"); });
    const extendedFiles = { ...fs.files, writeFile, unlink };
    const git = vi.fn(async () => { throw new Error("checkout failed"); });
    await expect(checkoutGitHubRepository(input, { files: extendedFiles, runGit: git }))
      .rejects.toThrow("checkout failed");
    expect(writeFile).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
    expect(git).toHaveBeenCalledOnce();
    expect(fs.mkdtemp).toHaveBeenCalledOnce();
  });

  it("isolates different installation tokens between simultaneous fetch child environments", async () => {
    const fs = fakeFilesystem();
    const observed: Array<{ cwd: string; environment: Readonly<NodeJS.ProcessEnv> }> = [];
    const git: CheckoutGitRunner = vi.fn(async (args, cwd, environment) => {
      if (args.includes("fetch")) observed.push({ cwd, environment });
    });
    const otherToken = "second-installation-token";
    const [first, second] = await Promise.all([
      checkoutGitHubRepository(input, { files: fs.files, runGit: git }),
      checkoutGitHubRepository({ ...input, token: otherToken }, { files: fs.files, runGit: git })
    ]);
    expect(first.checkoutPath).not.toBe(second.checkoutPath);
    expect(observed).toHaveLength(2);
    expect(observed.map((entry) => entry.environment.GIT_CONFIG_VALUE_0)).toEqual([
      createGitHubGitAuthHeader(input.token),
      createGitHubGitAuthHeader(otherToken)
    ]);
    expect(observed[0]?.environment).not.toBe(observed[1]?.environment);
  });

  it("scrubs inherited Git configuration, askpass and location overrides for every child", async () => {
    const fs = fakeFilesystem();
    vi.stubEnv("GIT_CONFIG_COUNT", "100");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.hooksPath");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "unsafe/hooks");
    vi.stubEnv("GIT_CONFIG_KEY_1", "http.proxy");
    vi.stubEnv("GIT_CONFIG_VALUE_1", "https://unsafe.proxy");
    vi.stubEnv("GIT_ASKPASS", "credential-exfiltrator");
    vi.stubEnv("GIT_DIR", "different-repository");
    vi.stubEnv("GIT_TEMPLATE_DIR", "insecure-template");
    const git: CheckoutGitRunner = vi.fn(async (args, _cwd, environment) => {
      expect(environment.GIT_CONFIG_GLOBAL).toBeTruthy();
      expect(environment.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(environment.GIT_TERMINAL_PROMPT).toBe("0");
      expect(environment.GIT_ASKPASS).toBeUndefined();
      expect(environment.GIT_DIR).toBeUndefined();
      expect(environment.GIT_TEMPLATE_DIR).toBeUndefined();
      expect(environment.GIT_CONFIG_KEY_1).toBeUndefined();
      expect(environment.GIT_CONFIG_VALUE_1).toBeUndefined();
      if (args.includes("fetch")) {
        expect(environment.GIT_CONFIG_COUNT).toBe("1");
        expect(environment.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
        expect(environment.GIT_CONFIG_VALUE_0).toBe(createGitHubGitAuthHeader(input.token));
      } else {
        expect(environment.GIT_CONFIG_COUNT).toBeUndefined();
        expect(environment.GIT_CONFIG_KEY_0).toBeUndefined();
        expect(environment.GIT_CONFIG_VALUE_0).toBeUndefined();
      }
    });
    try {
      await checkoutGitHubRepository(input, { files: fs.files, runGit: git });
      expect(git).toHaveBeenCalledTimes(4);
      expect(process.env.GIT_ASKPASS).toBe("credential-exfiltrator");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { owner: "../escape" },
    { owner: "-bad" },
    { repo: "../escape" },
    { repo: ".." },
    { repo: "evil\npath" },
    { headSha: "HEAD" },
    { headSha: "a".repeat(39) },
    { token: "secret\nextraheader = leaked" },
    { token: "" }
  ])("rejects untrusted repository input before filesystem activity: %j", async (unsafe) => {
    const fs = fakeFilesystem();
    const git = vi.fn();
    await expect(checkoutGitHubRepository({ ...input, ...unsafe },
      { files: fs.files, runGit: git })).rejects.toThrow();
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.mkdtemp).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });

  it("rejects absolute workspace directories outside the actual project root", async () => {
    const fs = fakeFilesystem();
    await expect(checkoutGitHubRepository({
      ...input, workspaceRoot: path.resolve(repoRoot, "..", "not-the-project", "repos")
    }, { files: fs.files, runGit: vi.fn() })).rejects.toThrow(/inside the project workspace/);
    expect(fs.mkdtemp).not.toHaveBeenCalled();
  });

  it("refuses a source-tree checkout target even if it is inside the project root", async () => {
    const fs = fakeFilesystem();
    await expect(checkoutGitHubRepository({
      ...input, workspaceRoot: path.join(repoRoot, "apps", "api", "src")
    }, { files: fs.files, runGit: vi.fn() })).rejects.toThrow(/inside the project workspace/);
    expect(fs.mkdtemp).not.toHaveBeenCalled();
  });

  it("rejects existing symlink ancestors and never follows them", async () => {
    const fs = fakeFilesystem();
    fs.symlinks.add(path.join(repoRoot, ".mergelens"));
    const git = vi.fn();
    await expect(checkoutGitHubRepository(input, { files: fs.files, runGit: git }))
      .rejects.toThrow(/symlink/);
    expect(fs.mkdtemp).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });

  it("rejects a compromised allocator that supplies an outside checkout", async () => {
    const fs = fakeFilesystem();
    fs.files.mkdtemp = vi.fn().mockResolvedValue(path.resolve(repoRoot, "..", "untrusted"));
    const git = vi.fn();
    await expect(checkoutGitHubRepository(input, { files: fs.files, runGit: git }))
      .rejects.toThrow(/inside the project workspace/);
    expect(git).not.toHaveBeenCalled();
  });

  it("rejects a compromised allocator that supplies a symlinked checkout", async () => {
    const fs = fakeFilesystem();
    const unsafe = path.join(workspaceRoot, "checkout-symlink");
    fs.files.mkdtemp = vi.fn(async () => {
      fs.symlinks.add(unsafe);
      return unsafe;
    });
    const git = vi.fn();
    await expect(checkoutGitHubRepository(input, { files: fs.files, runGit: git }))
      .rejects.toThrow(/symlink/);
    expect(git).not.toHaveBeenCalled();
  });

  it("keeps legacy cleanup non-destructive even for hostile paths", async () => {
    await expect(cleanupOldCheckouts({ workspaceRoot: path.resolve(repoRoot, "..") }))
      .resolves.toEqual({ removedCount: 0 });
  });
});
