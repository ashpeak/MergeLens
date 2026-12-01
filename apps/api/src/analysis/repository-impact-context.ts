import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import ts from "typescript";

import type { ParsedFileChange } from "../diff/diff-parser.js";

export type RelatedSourceContext = {
  path: string;
  changedPath: string;
  relationship: "caller" | "dependency" | "test";
  symbols: string[];
  line: number;
  excerpt: string;
};

export type RepositoryImpactContext = {
  scannedSourceFiles: number;
  scanLimitReached: boolean;
  relatedFiles: RelatedSourceContext[];
};

const sourceExtension = /\.[cm]?[jt]sx?$/i;
const ignored = new Set([".git", ".next", "dist", "build", "coverage", "node_modules", ".turbo", ".mergelens"]);
const testPath = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|\/__tests__\/)/i;
const maxFileBytes = 180_000;

function normalize(filePath: string) {
  return filePath.replaceAll("\\", "/");
}

function isInside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." &&
    !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function moduleStem(filePath: string) {
  return normalize(filePath).replace(sourceExtension, "").replace(/\/index$/, "");
}

function resolvesToFile(importing: string, specifier: string, changed: string) {
  if (!specifier.startsWith(".")) return false;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(importing), specifier));
  return target !== ".." && !target.startsWith("../") &&
    moduleStem(target) === moduleStem(changed);
}

function classifyImport(
  sourcePath: string,
  source: ts.SourceFile,
  changedPaths: readonly string[]
) {
  const results: Array<{ changedPath: string; symbols: string[]; relationship: "caller" | "test" }> = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const matching = changedPaths.find((changed) =>
      resolvesToFile(sourcePath, specifier, changed));
    if (!matching) continue;
    const names: string[] = [];
    const clause = statement.importClause;
    if (clause?.name) names.push(clause.name.text);
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const name of clause.namedBindings.elements) names.push(name.name.text);
    }
    if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      names.push(clause.namedBindings.name.text);
    }
    results.push({
      changedPath: matching,
      symbols: names.slice(0, 12),
      relationship: testPath.test(sourcePath) ? "test" : "caller"
    });
  }
  return results;
}

function callerEvidence(source: ts.SourceFile, importedNames: string[]) {
  let found: ts.Node | undefined;
  const wanted = new Set(importedNames);
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      if ((ts.isIdentifier(expression) && wanted.has(expression.text)) ||
          (ts.isPropertyAccessExpression(expression) &&
            ts.isIdentifier(expression.expression) && wanted.has(expression.expression.text))) {
        found = node;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const first = found ?? source.statements.find(ts.isImportDeclaration);
  if (!first) return { line: 1, excerpt: "" };
  const line = source.getLineAndCharacterOfPosition(first.getStart(source)).line + 1;
  const lines = source.text.split(/\r?\n/);
  // Keep context small and avoid exposing whole unrelated repository files.
  return {
    line,
    excerpt: lines.slice(Math.max(0, line - 2), Math.min(lines.length, line + 3))
      .join("\n").slice(0, 900)
  };
}

/** Bounded read-only reverse-import graph and evidence snippets for affected callers. */
export async function buildRepositoryImpactContext(input: {
  checkoutPath: string;
  fileChanges: ParsedFileChange[];
  maxFiles?: number;
  maxRelated?: number;
}): Promise<RepositoryImpactContext> {
  const root = path.resolve(input.checkoutPath);
  const realRoot = await realpath(root);
  const changedPaths = input.fileChanges
    .filter((file) => sourceExtension.test(file.path) && file.status !== "removed")
    .map((file) => normalize(file.path))
    .filter((file) => !file.startsWith("../") && !file.startsWith("/") && !file.includes("/../"))
    .slice(0, 60);
  const maxFiles = Math.min(Math.max(input.maxFiles ?? 700, 1), 1_500);
  const maxRelated = Math.min(Math.max(input.maxRelated ?? 18, 1), 40);
  const queue = [root];
  const relatedFiles: RelatedSourceContext[] = [];
  let scannedSourceFiles = 0;
  let scanLimitReached = false;
  let visitedEntries = 0;

  while (queue.length > 0) {
    if (scannedSourceFiles >= maxFiles || visitedEntries >= maxFiles * 10) {
      scanLimitReached = true;
      break;
    }
    const folder = queue.shift()!;
    let entries;
    try {
      if (!isInside(realRoot, await realpath(folder))) continue;
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visitedEntries += 1;
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(folder, entry.name);
      const relative = normalize(path.relative(root, absolute));
      if (!relative || relative.startsWith("../") || path.isAbsolute(relative)) continue;
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name) && relative.split("/").length <= 12) queue.push(absolute);
        continue;
      }
      if (!entry.isFile() || !sourceExtension.test(relative) ||
          changedPaths.includes(relative)) continue;
      if (scannedSourceFiles >= maxFiles) {
        scanLimitReached = true;
        break;
      }
      scannedSourceFiles += 1;
      try {
        const stat = await lstat(absolute);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxFileBytes) continue;
        if (!isInside(realRoot, await realpath(absolute))) continue;
        const text = await readFile(absolute, "utf8");
        const parsed = ts.createSourceFile(
          relative,
          text,
          ts.ScriptTarget.Latest,
          true,
          relative.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
        );
        for (const imported of classifyImport(relative, parsed, changedPaths)) {
          const evidence = callerEvidence(parsed, imported.symbols);
          relatedFiles.push({
            path: relative,
            changedPath: imported.changedPath,
            relationship: imported.relationship,
            symbols: imported.symbols,
            line: evidence.line,
            excerpt: evidence.excerpt
          });
        }
      } catch {
        // Individual inaccessible or invalid files never prevent all review.
      }
    }
  }
  relatedFiles.sort((a, b) =>
    Number(b.relationship === "test") - Number(a.relationship === "test") ||
    a.path.localeCompare(b.path)
  );
  return {
    scannedSourceFiles,
    scanLimitReached,
    relatedFiles: relatedFiles.slice(0, maxRelated)
  };
}
