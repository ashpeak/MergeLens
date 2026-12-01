import { mkdtemp, mkdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { ParsedFileChange } from "../diff/diff-parser.js";
import { buildRepositoryImpactContext } from "./repository-impact-context.js";

const changed: ParsedFileChange = {
  path: "src/lib.ts", status: "modified", additions: 2, deletions: 1,
  totalChanges: 3, riskTags: [], isTestFile: false, isConfigFile: false,
  isMigrationFile: false, isDependencyFile: false,
  patch: "@@ -1 +1 @@\n-export function parse(input: string) { return input; }\n+export function parse(input: string) { return input.trim(); }"
};

describe("bounded repository impact context", () => {
  it("links unchanged importers and tests to changed code with real call evidence", async () => {
    // Only creates exact known files inside this workspace; no recursive deletion.
    const root = await mkdtemp(path.join(process.cwd(), ".mergelens-impact-test-"));
    const src = path.join(root, "src");
    const lib = path.join(src, "lib.ts");
    const consumer = path.join(src, "consumer.ts");
    const test = path.join(src, "lib.spec.ts");
    try {
      await mkdir(src);
      await writeFile(lib, "export function parse(input: string) { return input.trim(); }\n");
      await writeFile(consumer, [
        "import { parse } from './lib';",
        "export const parseCustomer = (value: string | null) => parse(value!);"
      ].join("\n"));
      await writeFile(test, [
        "import { parse } from './lib';",
        "describe('parse', () => { it('works', () => parse(' sample ')); });"
      ].join("\n"));

      const result = await buildRepositoryImpactContext({
        checkoutPath: root,
        fileChanges: [changed]
      });
      expect(result.scannedSourceFiles).toBe(2);
      expect(result.scanLimitReached).toBe(false);
      expect(result.relatedFiles).toEqual(expect.arrayContaining([
        expect.objectContaining({
          path: "src/consumer.ts",
          changedPath: "src/lib.ts",
          relationship: "caller",
          symbols: ["parse"],
          excerpt: expect.stringContaining("parse(value!)")
        }),
        expect.objectContaining({
          path: "src/lib.spec.ts",
          changedPath: "src/lib.ts",
          relationship: "test"
        })
      ]));
      const text = await readFile(consumer, "utf8");
      expect(text).toContain("parse(value!)");
    } finally {
      await unlink(test).catch(() => undefined);
      await unlink(consumer).catch(() => undefined);
      await unlink(lib).catch(() => undefined);
      await rmdir(src).catch(() => undefined);
      await rmdir(root).catch(() => undefined);
    }
  });

  it("does not classify package imports or path traversal as changed-code dependencies", async () => {
    const root = await mkdtemp(path.join(process.cwd(), ".mergelens-impact-test-"));
    const file = path.join(root, "entry.ts");
    try {
      await writeFile(file, [
        "import { parse } from 'other-package';",
        "import { wrong } from '../outside/src/lib';"
      ].join("\n"));
      const result = await buildRepositoryImpactContext({
        checkoutPath: root,
        fileChanges: [changed],
        maxFiles: 1
      });
      expect(result.relatedFiles).toEqual([]);
    } finally {
      await unlink(file).catch(() => undefined);
      await rmdir(root).catch(() => undefined);
    }
  });
});
