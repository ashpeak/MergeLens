"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const workspace = path.resolve(__dirname, "../../..");
const apiRoot = path.resolve(__dirname, "..");
const scratchRoot = path.join(workspace, ".run-logs");
const stage = path.join(scratchRoot, "prisma-generated-" + randomUUID());
const stagingOutput = path.join(stage, "generated");
const stageScratch = path.join(stage, "tmp");
const schemaPath = path.join(apiRoot, "prisma", "schema.prisma");
const currentOutput = path.join(apiRoot, "src", "generated", "prisma");
const previousOutput = path.join(stage, "previous-generated-client");
const prismaCli = path.join(workspace, "node_modules", "prisma", "build", "index.js");
const guard = path.join(__dirname, "prisma-no-recursive-delete-guard.cjs");
const expectedGeneratorLine = 'output   = "../src/generated/prisma"';

function inside(parent, value) {
  const relative = path.relative(parent, value);
  return relative !== "" && relative !== ".." &&
    !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function assertSafePath(value) {
  if (!inside(workspace, value)) {
    throw new Error("Refusing file operation outside the MergeLens workspace");
  }
}

function assertNoReparsePath(value) {
  assertSafePath(value);
  let cursor = path.resolve(value);
  while (inside(workspace, cursor)) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) {
      throw new Error("Refusing symlink or junction in generator output path");
    }
    cursor = path.dirname(cursor);
  }
}

function listFiles(folder) {
  if (!fs.existsSync(folder)) return [];
  const result = [];
  const pending = [folder];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      assertNoReparsePath(full);
      if (entry.isSymbolicLink()) {
        throw new Error("Symlinks not allowed in generated client");
      }
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) result.push(full);
    }
  }
  return result;
}

function ensureDirectory(directory) {
  assertNoReparsePath(directory);
  fs.mkdirSync(directory, { recursive: true });
}

function copyKnownFile(source, destination) {
  assertNoReparsePath(source);
  assertNoReparsePath(destination);
  ensureDirectory(path.dirname(destination));
  fs.copyFileSync(source, destination);
  if (fs.readFileSync(source).compare(fs.readFileSync(destination)) !== 0) {
    throw new Error("Generated-client copy did not verify");
  }
}

function main() {
  for (const file of [schemaPath, prismaCli, guard]) {
    assertNoReparsePath(file);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new Error("Required Prisma generation input is unavailable");
    }
  }

  const schema = fs.readFileSync(schemaPath, "utf8");
  if (schema.split(expectedGeneratorLine).length !== 2) {
    throw new Error("Prisma client output path changed; review the generator script");
  }
  const schemaModels = [...schema.matchAll(/^model ([A-Za-z][A-Za-z0-9_]*) \{/gm)]
    .map((match) => match[1]);
  if (schemaModels.length < 1 || new Set(schemaModels).size !== schemaModels.length) {
    throw new Error("Unexpected Prisma model declarations");
  }

  ensureDirectory(stage);
  ensureDirectory(stageScratch);
  fs.writeFileSync(path.join(stage, "schema.prisma"),
    schema.replace(expectedGeneratorLine, 'output   = "./generated"'), "utf8");

  const childEnv = {
    ...process.env,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--require=" + guard]
      .filter(Boolean).join(" "),
    MERGELENS_GENERATOR_WORKSPACE: workspace,
    MERGELENS_GENERATOR_OUTPUT: stagingOutput,
    PRISMA_GENERATE_SKIP_AUTOINSTALL: "1",
    PRISMA_SKIP_POSTINSTALL_GENERATE: "1",
    CHECKPOINT_DISABLE: "1",
    TEMP: stageScratch,
    TMP: stageScratch,
    TMPDIR: stageScratch,
    HOME: stageScratch,
    USERPROFILE: stageScratch,
    APPDATA: stageScratch,
    LOCALAPPDATA: stageScratch,
    XDG_CACHE_HOME: stageScratch,
    npm_config_cache: stageScratch
  };

  const result = spawnSync(process.execPath,
    [prismaCli, "generate", "--schema", path.join(stage, "schema.prisma")],
    {
      cwd: workspace,
      env: childEnv,
      stdio: "inherit",
      windowsHide: true,
      timeout: 120_000
    });
  if (result.error || result.status !== 0) {
    throw new Error("Guarded Prisma client generation failed; existing client preserved");
  }

  const generatedFiles = listFiles(stagingOutput);
  const generatedModelFiles = generatedFiles
    .filter((file) => path.dirname(file) === path.join(stagingOutput, "models"))
    .map((file) => path.basename(file, ".ts"));
  if (generatedModelFiles.length !== schemaModels.length ||
      schemaModels.some((name) => !generatedModelFiles.includes(name)) ||
      generatedFiles.length < schemaModels.length + 5) {
    throw new Error("Staged Prisma model set differs from the schema");
  }
  const existingFiles = listFiles(currentOutput);
  const expectedFiles = new Set(generatedFiles.map((file) =>
    path.relative(stagingOutput, file)));
  if (existingFiles.some((file) =>
    !expectedFiles.has(path.relative(currentOutput, file)))) {
    throw new Error("Existing generated files need a separately reviewed, nonrecursive cleanup");
  }

  ensureDirectory(previousOutput);
  // Preserve every existing generated file before overwriting exact paths.
  for (const source of existingFiles) {
    copyKnownFile(source,
      path.join(previousOutput, path.relative(currentOutput, source)));
  }
  for (const source of generatedFiles) {
    copyKnownFile(source,
      path.join(currentOutput, path.relative(stagingOutput, source)));
  }

  console.info(
    "MergeLens guarded Prisma generation completed: " +
    schemaModels.length + " models, " + generatedFiles.length +
    " files; no recursive deletion performed. " +
    "Previous generated files saved inside ignored .run-logs staging."
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message :
    "Safe Prisma generation aborted");
  process.exitCode = 1;
}
