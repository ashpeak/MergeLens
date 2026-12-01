"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const workspace = path.resolve(__dirname, "../../..");
const webRoot = path.resolve(__dirname, "..");
const suffix = randomUUID();
const webLogs = path.join(webRoot, ".run-logs");
const scratch = path.join(webLogs, "next-tmp-" + suffix);
const backup = path.join(webLogs, "previous-next-build-" + suffix);
const failedOutput = path.join(webLogs, "failed-next-build-" + suffix);
const current = path.join(webRoot, ".next");
const nextCli = path.join(workspace, "node_modules", "next", "dist", "bin", "next");
const guard = path.join(workspace, "apps", "api", "scripts",
  "prisma-no-recursive-delete-guard.cjs");

function checkPath(value) {
  const resolved = path.resolve(value);
  const relative = path.relative(workspace, resolved);
  if (!relative || relative === ".." ||
      relative.startsWith(".." + path.sep) ||
      path.isAbsolute(relative)) {
    throw new Error("MergeLens Next build path escaped the workspace");
  }
  let cursor = resolved;
  while (cursor !== workspace) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) {
      throw new Error("MergeLens Next build refused a symlink/junction target");
    }
    cursor = path.dirname(cursor);
  }
}

function run() {
  for (const p of [webRoot, nextCli, guard, current, webLogs,
    scratch, backup, failedOutput]) checkPath(p);
  for (const file of [nextCli, guard]) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new Error("Required guarded Next.js build tool is unavailable");
    }
  }
  fs.mkdirSync(webLogs, { recursive: true });
  fs.mkdirSync(scratch, { recursive: true });
  if (fs.existsSync(backup) || fs.existsSync(failedOutput)) {
    throw new Error("Fresh Next.js build backup path already exists");
  }

  // Move, do not delete, the old .next before building. This means Next.js
  // writes to a genuinely fresh default output directory, so its generated
  // relative TypeScript validator paths remain valid after the build.
  let movedPrevious = false;
  if (fs.existsSync(current)) {
    fs.renameSync(current, backup);
    movedPrevious = true;
  }

  const childEnv = {
    ...process.env,
    MERGELENS_GENERATOR_WORKSPACE: workspace,
    MERGELENS_GENERATOR_OUTPUT: current,
    MERGELENS_FRESH_NEXT_OUTPUT: "1",
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--require=" + guard]
      .filter(Boolean).join(" "),
    NEXT_TELEMETRY_DISABLED: "1",
    CI: "1",
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch,
    HOME: scratch,
    USERPROFILE: scratch,
    APPDATA: scratch,
    LOCALAPPDATA: scratch,
    XDG_CACHE_HOME: scratch,
    npm_config_cache: scratch
  };
  try {
    const result = spawnSync(process.execPath, [nextCli, "build"], {
      cwd: webRoot,
      env: childEnv,
      stdio: "inherit",
      windowsHide: true,
      timeout: 240_000
    });
    if (result.status !== 0 || result.error) {
      throw new Error("Guarded Next.js build failed");
    }
    for (const required of ["BUILD_ID", "build-manifest.json", "server"]) {
      if (!fs.existsSync(path.join(current, required))) {
        throw new Error("New Next.js production output was incomplete");
      }
    }
  } catch {
    // A failed build is also preserved by a directory rename, never deleted.
    if (fs.existsSync(current)) {
      fs.renameSync(current, failedOutput);
    }
    if (movedPrevious) {
      fs.renameSync(backup, current);
    }
    throw new Error("Guarded Next.js build failed; previous build restored " +
      "without recursive deletion");
  }
  console.info("MergeLens guarded Next.js build completed. Previous output " +
    (movedPrevious ? "preserved under ignored .run-logs/." : "was absent.") +
    " No recursive deletion performed.");
}

try {
  run();
} catch (error) {
  console.error(error instanceof Error ? error.message :
    "MergeLens Next.js build was aborted safely");
  process.exitCode = 1;
}
