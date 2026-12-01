import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { EvidenceFinding } from "./evidence-finding-engine.js";
import type { ParsedFileChange } from "../diff/diff-parser.js";

export type ReviewPathInstruction = {
  path: string;
  instructions: string;
};

export type MergeLensReviewConfig = {
  pathFilters: string[];
  pathInstructions: ReviewPathInstruction[];
};

const reviewConfigSchema = z.object({
  reviews: z
    .object({
      pathFilters: z.array(z.string().min(1)).optional(),
      pathInstructions: z
        .array(
          z.object({
            path: z.string().min(1),
            instructions: z.string().min(1)
          })
        )
        .optional()
    })
    .optional()
});

const configFileNames = [".mergelens.json", ".mergelens/review.json"];

export const defaultMergeLensReviewConfig: MergeLensReviewConfig = {
  pathFilters: [],
  pathInstructions: []
};

function normalizePathForMatch(value: string) {
  return value.replaceAll("\\", "/").replace(/^\/+/, "");
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(glob: string) {
  const normalizedGlob = normalizePathForMatch(glob);
  let pattern = "";

  for (let index = 0; index < normalizedGlob.length; index += 1) {
    const char = normalizedGlob[index];
    const nextChar = normalizedGlob[index + 1];

    if (char === "*" && nextChar === "*") {
      // A double-star followed by a separator matches zero or more
      // directory levels, including files directly inside "src/".
      if (normalizedGlob[index + 2] === "/") {
        pattern += "(?:.*/)?";
        index += 2;
        continue;
      }

      pattern += ".*";
      index += 1;
      continue;
    }

    if (char === "*") {
      pattern += "[^/]*";
      continue;
    }

    pattern += escapeRegex(char ?? "");
  }

  return new RegExp(`^${pattern}$`);
}

export function matchesReviewPathPattern(filePath: string, pattern: string) {
  return globToRegex(pattern).test(normalizePathForMatch(filePath));
}

export function applyReviewPathFilters(
  fileChanges: ParsedFileChange[],
  config: MergeLensReviewConfig
) {
  const includePatterns = config.pathFilters.filter(
    (filter) => !filter.startsWith("!")
  );
  const excludePatterns = config.pathFilters
    .filter((filter) => filter.startsWith("!"))
    .map((filter) => filter.slice(1));

  return fileChanges.filter((change) => {
    const included =
      includePatterns.length === 0 ||
      includePatterns.some((pattern) =>
        matchesReviewPathPattern(change.path, pattern)
      );
    const excluded = excludePatterns.some((pattern) =>
      matchesReviewPathPattern(change.path, pattern)
    );

    return included && !excluded;
  });
}

export function instructionsForPath(
  filePath: string,
  config: MergeLensReviewConfig
) {
  return config.pathInstructions
    .filter((instruction) =>
      matchesReviewPathPattern(filePath, instruction.path)
    )
    .map((instruction) => instruction.instructions);
}

export function applyReviewInstructionsToFindings(
  findings: EvidenceFinding[],
  config: MergeLensReviewConfig
) {
  return findings.map((finding) => {
    const reviewInstructions = instructionsForPath(finding.path, config);

    if (reviewInstructions.length === 0) {
      return finding;
    }
    // Deterministic findings may already have received these same
    // instructions before the specialist model ran. Avoid duplicating them
    // when AI candidates are combined with static findings after validation.
    if (JSON.stringify(finding.reviewInstructions ?? []) ===
        JSON.stringify(reviewInstructions)) {
      return finding;
    }

    return {
      ...finding,
      reviewInstructions,
      agentPrompt: [
        finding.agentPrompt,
        "",
        "Repository review instructions for this path:",
        ...reviewInstructions.map((instruction) => `- ${instruction}`)
      ].join("\n")
    };
  });
}

export async function loadMergeLensReviewConfig(input: {
  checkoutPath: string;
}): Promise<MergeLensReviewConfig> {
  for (const configFileName of configFileNames) {
    const configPath = path.resolve(input.checkoutPath, configFileName);
    const relativePath = path.relative(input.checkoutPath, configPath);

    if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
      continue;
    }

    try {
      const configText = await readFile(configPath, "utf8");
      const parsedConfig = reviewConfigSchema.parse(JSON.parse(configText));

      return {
        pathFilters: parsedConfig.reviews?.pathFilters ?? [],
        pathInstructions: parsedConfig.reviews?.pathInstructions ?? []
      };
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        continue;
      }

      throw error;
    }
  }

  return defaultMergeLensReviewConfig;
}
