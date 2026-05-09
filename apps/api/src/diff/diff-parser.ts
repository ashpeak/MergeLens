export const riskTags = [
  "auth",
  "payment",
  "api-route",
  "database",
  "migration",
  "config",
  "dependency",
  "security",
  "core-service",
  "large-change"
] as const;

export type RiskTag = (typeof riskTags)[number];

export type ParsedFileChangeStatus =
  | "added"
  | "modified"
  | "removed"
  | "renamed";

export type GitHubChangedFile = {
  filename: string;
  previous_filename?: string | null;
  status: string;
  additions: number;
  deletions: number;
  changes?: number;
  patch?: string;
};

export type ParsedFileChange = {
  path: string;
  previousPath?: string;
  status: ParsedFileChangeStatus;
  additions: number;
  deletions: number;
  totalChanges: number;
  patch?: string;
  isTestFile: boolean;
  isConfigFile: boolean;
  isMigrationFile: boolean;
  isDependencyFile: boolean;
  riskTags: RiskTag[];
  changedFunctions?: string[];
};

const largeFileChangeThreshold = 200;

const dependencyFileNames = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "requirements.txt",
  "pyproject.toml",
  "poetry.lock",
  "pipfile",
  "pipfile.lock",
  "gemfile",
  "gemfile.lock",
  "go.mod",
  "go.sum",
  "cargo.toml",
  "cargo.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "composer.lock"
]);

const configFilePatterns = [
  /(^|\/)\.github\/workflows\//,
  /(^|\/)\.env(\.|$)/,
  /(^|\/)dockerfile$/,
  /(^|\/)docker-compose\.(ya?ml|json)$/,
  /(^|\/)compose\.(ya?ml|json)$/,
  /(^|\/)tsconfig(?:\.[^/]+)?\.json$/,
  /(^|\/)(eslint|prettier|babel|vite|vitest|jest|next|webpack|rollup|tailwind|postcss)\.config\.[cm]?[jt]s$/,
  /(^|\/)(config|configs)\//,
  /(^|\/)[^/]+\.config\.[cm]?[jt]s$/
];

const testFilePatterns = [
  /(^|\/)(__tests__|tests?|spec|e2e)\//,
  /\.(test|spec|e2e|integration)\.[cm]?[jt]sx?$/,
  /\.(test|spec|e2e|integration)\.(py|rb|go|rs|java|cs)$/
];

const migrationFilePatterns = [
  /(^|\/)migrations?\//,
  /(^|\/)prisma\/migrations\//,
  /(^|\/)db\/migrate\//,
  /(^|\/)schema\.prisma$/,
  /migration/i
];

const tagPatterns: Array<{
  tag: RiskTag;
  pathPatterns: RegExp[];
  patchPattern?: RegExp;
}> = [
  {
    tag: "auth",
    pathPatterns: [
      /(^|\/)(auth|oauth|login|session|sessions|jwt|permission|permissions|policy|policies)(\/|\.|-|_)/,
      /(^|\/)(middleware|guards?)\//
    ],
    patchPattern:
      /\b(auth|authorization|oauth|session|jwt|bearer|permission|password)\b/i
  },
  {
    tag: "payment",
    pathPatterns: [
      /(^|\/)(payment|payments|billing|checkout|invoice|invoices|subscription|subscriptions|stripe|paypal)(\/|\.|-|_)/
    ],
    patchPattern: /\b(payment|billing|checkout|invoice|stripe|paypal|refund|charge)\b/i
  },
  {
    tag: "api-route",
    pathPatterns: [
      /(^|\/)(api|routes?|controllers?)\//,
      /(^|\/)(routes?|router|controller)\.[cm]?[jt]sx?$/,
      /(^|\/)server\/routes?\.[cm]?[jt]sx?$/,
      /(^|\/)pages\/api\//,
      /(^|\/)app\/api\//
    ]
  },
  {
    tag: "database",
    pathPatterns: [
      /(^|\/)(db|database|sql|prisma)\//,
      /(^|\/)schema\.prisma$/,
      /\.(sql|prisma)$/
    ],
    patchPattern: /\b(select|insert|update|delete|alter table|create table|drop table)\b/i
  },
  {
    tag: "security",
    pathPatterns: [
      /(^|\/)(security|crypto|csrf|cors|secrets?|tokens?)(\/|\.|-|_)/
    ],
    patchPattern:
      /\b(secret|authorization|token|password|encrypt|decrypt|csrf|cors|xss|sql injection|private key)\b/i
  },
  {
    tag: "core-service",
    pathPatterns: [
      /(^|\/)(services?|domain|core|workers?|queues?)\//,
      /(^|\/)(service|worker|queue)\.[cm]?[jt]s$/
    ]
  }
];

function normalizePath(path: string) {
  return path.trim().replaceAll("\\", "/");
}

function getLowerPath(path: string) {
  return normalizePath(path).toLowerCase();
}

function getFileName(path: string) {
  const normalizedPath = getLowerPath(path);
  const parts = normalizedPath.split("/");
  return parts[parts.length - 1] ?? normalizedPath;
}

function toNonNegativeInteger(value: number | undefined) {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.trunc(value ?? 0));
}

export function normalizeGitHubFileStatus(
  status: string
): ParsedFileChangeStatus {
  switch (status.toLowerCase()) {
    case "added":
      return "added";
    case "removed":
      return "removed";
    case "renamed":
      return "renamed";
    case "modified":
    case "changed":
    case "copied":
    case "unchanged":
      return "modified";
    default:
      return "modified";
  }
}

export function isTestFile(path: string) {
  const lowerPath = getLowerPath(path);
  return testFilePatterns.some((pattern) => pattern.test(lowerPath));
}

export function isConfigFile(path: string) {
  const lowerPath = getLowerPath(path);
  return configFilePatterns.some((pattern) => pattern.test(lowerPath));
}

export function isMigrationFile(path: string) {
  const lowerPath = getLowerPath(path);
  return migrationFilePatterns.some((pattern) => pattern.test(lowerPath));
}

export function isDependencyFile(path: string) {
  return dependencyFileNames.has(getFileName(path));
}

export function extractChangedFunctionNames(patch: string | undefined) {
  if (!patch) {
    return undefined;
  }

  const changedFunctions = new Set<string>();
  const hunkHeaderPattern = /^@@[^@]*@@\s*(.+)$/;
  const declarationPattern =
    /^[+-]\s*(?:export\s+)?(?:async\s+)?(?:function|class|def)\s+([A-Za-z_$][\w$]*)|^[+-]\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/;

  for (const line of patch.split(/\r?\n/)) {
    const hunkHeaderMatch = hunkHeaderPattern.exec(line);
    if (hunkHeaderMatch?.[1]) {
      const symbolName = hunkHeaderMatch[1].match(
        /([A-Za-z_$][\w$]*)\s*(?:\(|\{|$)/
      )?.[1];
      if (symbolName) {
        changedFunctions.add(symbolName);
      }
    }

    const declarationMatch = declarationPattern.exec(line);
    const declaredName = declarationMatch?.[1] ?? declarationMatch?.[2];
    if (declaredName) {
      changedFunctions.add(declaredName);
    }
  }

  return changedFunctions.size > 0 ? [...changedFunctions].sort() : undefined;
}

export function detectRiskTags(input: {
  path: string;
  patch?: string;
  totalChanges: number;
  isConfigFile: boolean;
  isMigrationFile: boolean;
  isDependencyFile: boolean;
}) {
  const lowerPath = getLowerPath(input.path);
  const tags = new Set<RiskTag>();

  if (input.isConfigFile) {
    tags.add("config");
  }

  if (input.isMigrationFile) {
    tags.add("migration");
    tags.add("database");
  }

  if (input.isDependencyFile) {
    tags.add("dependency");
  }

  if (input.totalChanges >= largeFileChangeThreshold) {
    tags.add("large-change");
  }

  for (const tagPattern of tagPatterns) {
    if (
      tagPattern.pathPatterns.some((pattern) => pattern.test(lowerPath)) ||
      (input.patch ? tagPattern.patchPattern?.test(input.patch) : false)
    ) {
      tags.add(tagPattern.tag);
    }
  }

  return [...tags].sort();
}

export function parseGitHubChangedFile(
  file: GitHubChangedFile
): ParsedFileChange {
  const path = normalizePath(file.filename);
  const previousPath = file.previous_filename
    ? normalizePath(file.previous_filename)
    : undefined;
  const additions = toNonNegativeInteger(file.additions);
  const deletions = toNonNegativeInteger(file.deletions);
  const totalChanges =
    file.changes === undefined
      ? additions + deletions
      : toNonNegativeInteger(file.changes);
  const testFile = isTestFile(path);
  const configFile = isConfigFile(path);
  const migrationFile = isMigrationFile(path);
  const dependencyFile = isDependencyFile(path);

  return {
    path,
    previousPath,
    status: normalizeGitHubFileStatus(file.status),
    additions,
    deletions,
    totalChanges,
    patch: file.patch,
    isTestFile: testFile,
    isConfigFile: configFile,
    isMigrationFile: migrationFile,
    isDependencyFile: dependencyFile,
    riskTags: detectRiskTags({
      path,
      patch: file.patch,
      totalChanges,
      isConfigFile: configFile,
      isMigrationFile: migrationFile,
      isDependencyFile: dependencyFile
    }),
    changedFunctions: extractChangedFunctionNames(file.patch)
  };
}

export function parseGitHubChangedFiles(files: GitHubChangedFile[]) {
  return files.map(parseGitHubChangedFile);
}
