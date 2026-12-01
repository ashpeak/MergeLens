import { readdir } from "node:fs/promises";
import path from "node:path";

import type { ParsedFileChange } from "../diff/diff-parser.js";

const testFilePattern = /(?:^|[./_-])(?:test|spec)s?\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/.*\.[cm]?[jt]sx?$/i;
const sourceFilePattern = /\.[cm]?[jt]sx?$/i;
const ignoredDirectories = new Set([
  ".git", "node_modules", "dist", "build", ".next", "coverage", ".turbo", ".mergelens"
]);

function normalize(relativePath: string) {
  return relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
}

/**
 * Read-only, bounded workspace traversal. Never follows symlinks, executes a
 * shell, deletes any files or scans outside the checkout root.
 */
export async function listExistingTestFiles(input: {
  checkoutPath: string;
  maxEntries?: number;
  maxDepth?: number;
}): Promise<string[]> {
  const checkoutRoot = path.resolve(input.checkoutPath);
  const maxEntries = Math.min(Math.max(input.maxEntries ?? 4_000, 1), 10_000);
  const maxDepth = Math.min(Math.max(input.maxDepth ?? 9, 1), 16);
  const discovered: string[] = [];
  const stack = [{ folder: checkoutRoot, depth: 0 }];
  let scanned = 0;

  while (stack.length && scanned < maxEntries) {
    const current = stack.pop();
    if (!current) break;
    const entries = await readdir(current.folder, { withFileTypes: true });
    for (const entry of entries) {
      scanned++;
      if (scanned > maxEntries) break;
      if (entry.isSymbolicLink()) continue;
      const target = path.resolve(current.folder, entry.name);
      const relative = path.relative(checkoutRoot, target);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
      if (entry.isDirectory() && current.depth < maxDepth &&
          !ignoredDirectories.has(entry.name)) {
        stack.push({ folder: target, depth: current.depth + 1 });
      } else if (entry.isFile() && testFilePattern.test(normalize(relative))) {
        discovered.push(normalize(relative));
      }
    }
  }

  return discovered;
}

function sourceStem(filePath: string) {
  return normalize(filePath)
    .replace(/\.[cm]?[jt]sx?$/i, "")
    .replace(/\.(?:test|spec)$/i, "");
}

function testStem(filePath: string) {
  return sourceStem(filePath).replace(/(?:^|\/)__tests__\//, "/");
}

/**
 * Return only test files discovered in the actual checkout. An empty result
 * means no known relevant existing tests, not that tests don't exist.
 */
export async function recommendExistingTests(input: {
  checkoutPath: string;
  fileChanges: ParsedFileChange[];
  listFiles?: (checkoutPath: string) => Promise<string[]>;
  maxSuggestions?: number;
}): Promise<string[]> {
  const files = await (input.listFiles ??
    ((checkoutPath: string) => listExistingTestFiles({ checkoutPath })))(input.checkoutPath);
  const existingTests = [...new Set(files.map(normalize))]
    .filter((file) => testFilePattern.test(file));
  const sources = input.fileChanges
    .filter((file) => !file.isTestFile && !file.isDependencyFile &&
      !file.isConfigFile && sourceFilePattern.test(file.path))
    .map((file) => sourceStem(file.path));

  const scored = existingTests.map((testFile) => {
    const stem = testStem(testFile);
    let score = 0;
    for (const source of sources) {
      if (stem === source) score = Math.max(score, 100);
      if (path.posix.basename(stem) === path.posix.basename(source)) {
        score = Math.max(score, 70);
      }
      const sourceDirectory = path.posix.dirname(source);
      if (score < 70 && path.posix.dirname(stem) === sourceDirectory) {
        score = Math.max(score, 25);
      }
    }
    return { testFile, score };
  }).filter((item) => item.score >= 70);

  return scored
    .sort((left, right) => right.score - left.score ||
      left.testFile.localeCompare(right.testFile))
    .slice(0, Math.max(0, Math.min(input.maxSuggestions ?? 6, 30)))
    .map((item) => item.testFile);
}
