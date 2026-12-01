"use strict";

/**
 * Loaded through NODE_OPTIONS by safe-prisma-generate.cjs. Prisma's bundled
 * generator can request recursive deletion even on individual output files.
 * This guard NEVER performs it. Requests targeting its newly created staging
 * output become no-ops; requests anywhere else throw immediately.
 */
const fs = require("node:fs");
const path = require("node:path");
const { syncBuiltinESMExports } = require("node:module");

const workspace = process.env.MERGELENS_GENERATOR_WORKSPACE
  ? path.resolve(process.env.MERGELENS_GENERATOR_WORKSPACE)
  : null;
const stagingOutput = process.env.MERGELENS_GENERATOR_OUTPUT
  ? path.resolve(process.env.MERGELENS_GENERATOR_OUTPUT)
  : null;

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (
    relative !== ".." && !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
}

const stagingRoots = workspace ? [
  path.join(workspace, ".run-logs"),
  path.join(workspace, "apps", "web", ".run-logs")
] : [];
const isApprovedFreshNext = Boolean(
  workspace && stagingOutput &&
  process.env.MERGELENS_FRESH_NEXT_OUTPUT === "1" &&
  stagingOutput === path.join(workspace, "apps", "web", ".next")
);
const permittedStaging = Boolean(
  isApprovedFreshNext || (workspace && stagingOutput &&
    stagingRoots.some((root) => isInside(root, stagingOutput) &&
      stagingOutput !== root))
);

function interceptRecursive(target, options) {
  if (!options || options.recursive !== true) return false;
  const absolute = path.resolve(String(target));
  if (permittedStaging && isInside(stagingOutput, absolute)) {
    // Deliberately do not delete the requested file or directory.
    return true;
  }
  throw new Error("Recursive deletion blocked by MergeLens filesystem safety guard");
}

const rm = fs.rm;
const rmSync = fs.rmSync;
const rmdir = fs.rmdir;
const rmdirSync = fs.rmdirSync;
const promiseRm = fs.promises.rm;
const promiseRmdir = fs.promises.rmdir;

fs.rm = (target, options, callback) => {
  if (interceptRecursive(target, options)) {
    process.nextTick(() => callback(null));
    return;
  }
  return rm.call(fs, target, options, callback);
};
fs.rmSync = (target, options) => {
  if (interceptRecursive(target, options)) return;
  return rmSync.call(fs, target, options);
};
fs.rmdir = (target, options, callback) => {
  if (interceptRecursive(target, options)) {
    process.nextTick(() => callback(null));
    return;
  }
  return rmdir.call(fs, target, options, callback);
};
fs.rmdirSync = (target, options) => {
  if (interceptRecursive(target, options)) return;
  return rmdirSync.call(fs, target, options);
};
fs.promises.rm = (target, options) => {
  if (interceptRecursive(target, options)) return Promise.resolve();
  return promiseRm.call(fs.promises, target, options);
};
fs.promises.rmdir = (target, options) => {
  if (interceptRecursive(target, options)) return Promise.resolve();
  return promiseRmdir.call(fs.promises, target, options);
};

syncBuiltinESMExports();
