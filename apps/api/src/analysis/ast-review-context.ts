import { readFile } from "node:fs/promises";
import path from "node:path";

import Parser from "tree-sitter";
import TypeScript from "tree-sitter-typescript";

import type { ParsedFileChange, RiskTag } from "../diff/diff-parser.js";
import {
  buildRepositoryImpactContext,
  type RepositoryImpactContext
} from "./repository-impact-context.js";

export type AstSymbolKind =
  | "function"
  | "class"
  | "method"
  | "variable"
  | "api-endpoint";

export type AstSymbolContext = {
  name: string;
  kind: AstSymbolKind;
  startLine: number;
  endLine: number;
  changed: boolean;
};

export type AstApiEndpointContext = {
  method: string;
  route: string;
  handlerName?: string;
  startLine: number;
  changed: boolean;
};

export type AstFileContext = {
  path: string;
  language: "javascript" | "typescript" | "tsx";
  riskTags: RiskTag[];
  imports: string[];
  symbols: AstSymbolContext[];
  apiEndpoints: AstApiEndpointContext[];
  changedLineCount: number;
};

export type AstReviewContext = {
  parser: "tree-sitter";
  files: AstFileContext[];
  repositoryImpact?: RepositoryImpactContext;
  errorMessage?: string;
};

const sourceFilePattern = /\.[cm]?[jt]sx?$/i;
const maxFiles = 30;
const maxImportsPerFile = 30;
const maxSymbolsPerFile = 50;

const parserByLanguage = new Map<AstFileContext["language"], Parser>();

function getLanguageForPath(filePath: string): AstFileContext["language"] | undefined {
  const lowerPath = filePath.toLowerCase();

  if (lowerPath.endsWith(".tsx") || lowerPath.endsWith(".jsx")) {
    return "tsx";
  }

  if (lowerPath.endsWith(".ts") || lowerPath.endsWith(".mts") || lowerPath.endsWith(".cts")) {
    return "typescript";
  }

  if (lowerPath.endsWith(".js") || lowerPath.endsWith(".mjs") || lowerPath.endsWith(".cjs")) {
    return "javascript";
  }

  return undefined;
}

function getParser(language: AstFileContext["language"]) {
  const existingParser = parserByLanguage.get(language);

  if (existingParser) {
    return existingParser;
  }

  const parser = new Parser();
  parser.setLanguage(language === "tsx" ? TypeScript.tsx : TypeScript.typescript);
  parserByLanguage.set(language, parser);

  return parser;
}

function nodeText(source: string, node: Parser.SyntaxNode) {
  return source.slice(node.startIndex, node.endIndex);
}

function lineNumber(node: Parser.SyntaxNode) {
  return node.startPosition.row + 1;
}

function endLineNumber(node: Parser.SyntaxNode) {
  return node.endPosition.row + 1;
}

function walk(node: Parser.SyntaxNode, visit: (node: Parser.SyntaxNode) => void) {
  visit(node);

  for (let index = 0; index < node.namedChildCount; index += 1) {
    const child = node.namedChild(index);

    if (child) {
      walk(child, visit);
    }
  }
}

export function parseChangedNewLines(patch: string | undefined) {
  const changedLines = new Set<number>();

  if (!patch) {
    return changedLines;
  }

  let newLine = 0;

  for (const line of patch.split(/\r?\n/)) {
    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);

    if (hunkMatch?.[1]) {
      newLine = Number(hunkMatch[1]);
      continue;
    }

    if (line.startsWith("+++")) {
      continue;
    }

    if (line.startsWith("+")) {
      changedLines.add(newLine);
      newLine += 1;
      continue;
    }

    if (line.startsWith("-")) {
      continue;
    }

    if (newLine > 0) {
      newLine += 1;
    }
  }

  return changedLines;
}

function toSortedArray(changedLines: Set<number>) {
  return [...changedLines].sort((a, b) => a - b);
}

function rangeIntersectsSortedLines(
  startLine: number,
  endLine: number,
  sortedLines: number[]
) {
  if (sortedLines.length === 0) {
    return false;
  }

  let low = 0;
  let high = sortedLines.length - 1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const value = sortedLines[mid]!;

    if (value < startLine) {
      low = mid + 1;
    } else if (value > endLine) {
      high = mid - 1;
    } else {
      return true;
    }
  }

  return false;
}

function getNameFromNode(source: string, node: Parser.SyntaxNode) {
  const nameNode = node.childForFieldName("name");

  if (nameNode) {
    return nodeText(source, nameNode);
  }

  return undefined;
}

function extractVariableSymbols(
  source: string,
  node: Parser.SyntaxNode,
  sortedChangedLines: number[]
) {
  const symbols: AstSymbolContext[] = [];

  walk(node, (child) => {
    if (child.type !== "variable_declarator") {
      return;
    }

    const nameNode = child.childForFieldName("name");
    const valueNode = child.childForFieldName("value");

    if (!nameNode || !valueNode) {
      return;
    }

    if (!["arrow_function", "function", "function_expression"].includes(valueNode.type)) {
      return;
    }

    symbols.push({
      name: nodeText(source, nameNode),
      kind: "variable",
      startLine: lineNumber(child),
      endLine: endLineNumber(child),
      changed: rangeIntersectsSortedLines(lineNumber(child), endLineNumber(child), sortedChangedLines)
    });
  });

  return symbols;
}

function extractImports(source: string, rootNode: Parser.SyntaxNode) {
  const imports = new Set<string>();

  walk(rootNode, (node) => {
    if (node.type !== "import_statement") {
      return;
    }

    const sourceNode = node.childForFieldName("source");

    if (sourceNode) {
      imports.add(nodeText(source, sourceNode).replace(/^['"]|['"]$/g, ""));
    }
  });

  return [...imports].sort().slice(0, maxImportsPerFile);
}

function extractSymbols(
  source: string,
  rootNode: Parser.SyntaxNode,
  sortedChangedLines: number[]
) {
  const symbols: AstSymbolContext[] = [];

  walk(rootNode, (node) => {
    const startLine = lineNumber(node);
    const endLine = endLineNumber(node);
    const changed = rangeIntersectsSortedLines(startLine, endLine, sortedChangedLines);

    if (node.type === "function_declaration") {
      const name = getNameFromNode(source, node);

      if (name) {
        symbols.push({ name, kind: "function", startLine, endLine, changed });
      }
    }

    if (node.type === "class_declaration") {
      const name = getNameFromNode(source, node);

      if (name) {
        symbols.push({ name, kind: "class", startLine, endLine, changed });
      }
    }

    if (node.type === "method_definition" || node.type === "method_signature") {
      const name = getNameFromNode(source, node);

      if (name) {
        symbols.push({ name, kind: "method", startLine, endLine, changed });
      }
    }
  });

  symbols.push(...extractVariableSymbols(source, rootNode, sortedChangedLines));

  return symbols
    .sort((left, right) => Number(right.changed) - Number(left.changed) || left.startLine - right.startLine)
    .slice(0, maxSymbolsPerFile);
}

function sortedLinesHas(sortedLines: number[], value: number) {
  let low = 0;
  let high = sortedLines.length - 1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const midValue = sortedLines[mid]!;

    if (midValue < value) {
      low = mid + 1;
    } else if (midValue > value) {
      high = mid - 1;
    } else {
      return true;
    }
  }

  return false;
}

function extractApiEndpoints(source: string, sortedChangedLines: number[]) {
  const endpoints: AstApiEndpointContext[] = [];
  const endpointPattern =
    /\b(?:app|router|server)\.(get|post|put|patch|delete|options|head)\s*\(\s*["'`]([^"'`]+)["'`]/g;

  for (const match of source.matchAll(endpointPattern)) {
    if (match.index === undefined || !match[1] || !match[2]) {
      continue;
    }

    const startLine = source.slice(0, match.index).split(/\r?\n/).length;

    endpoints.push({
      method: match[1].toUpperCase(),
      route: match[2],
      startLine,
      changed: sortedChangedLines.length === 0 ? false : sortedLinesHas(sortedChangedLines, startLine)
    });
  }

  return endpoints;
}

export async function buildAstReviewContext(input: {
  checkoutPath: string;
  fileChanges: ParsedFileChange[];
}): Promise<AstReviewContext> {
  const files: AstFileContext[] = [];

  for (const change of input.fileChanges.slice(0, maxFiles)) {
    if (
      change.status === "removed" ||
      change.isDependencyFile ||
      !sourceFilePattern.test(change.path)
    ) {
      continue;
    }

    const language = getLanguageForPath(change.path);

    if (!language) {
      continue;
    }

    const absolutePath = path.resolve(input.checkoutPath, change.path);
    const relativePath = path.relative(input.checkoutPath, absolutePath);

    if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
      continue;
    }

    try {
      const source = await readFile(absolutePath, "utf8");
      const changedLines = parseChangedNewLines(change.patch);
      const sortedChangedLines = toSortedArray(changedLines);
      const parser = getParser(language);
      const tree = parser.parse(source);
      const imports = extractImports(source, tree.rootNode);
      const symbols = extractSymbols(source, tree.rootNode, sortedChangedLines);
      const apiEndpoints = extractApiEndpoints(source, sortedChangedLines);

      files.push({
        path: change.path,
        language,
        riskTags: change.riskTags,
        imports,
        symbols,
        apiEndpoints,
        changedLineCount: changedLines.size
      });
    } catch {
      continue;
    }
  }

  return {
    parser: "tree-sitter",
    files,
    repositoryImpact: await buildRepositoryImpactContext({
      checkoutPath: input.checkoutPath,
      fileChanges: input.fileChanges
    }).catch(() => ({
      scannedSourceFiles: 0,
      scanLimitReached: true,
      relatedFiles: []
    }))
  };
}
