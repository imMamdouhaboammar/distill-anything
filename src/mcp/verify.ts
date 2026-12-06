import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { countTokens } from "../core/tokens";
import { DistillReportSchema, type DistillReport } from "../schemas/report";

export const SKILL_INDEX_MAX_TOKENS = 1200;
export const PATTERN_FILE_MAX_TOKENS = 900;

export interface PatternVerifyResult {
  file: string;
  tokens: number;
  withinCap: boolean;
  missingCitedPaths: string[];
  traversalPaths: string[];
}

export interface SkillVerifyResult {
  ok: boolean;
  skillDir: string;
  skillIndexExists: boolean;
  skillIndexTokens: number;
  skillIndexWithinCap: boolean;
  reportValid: boolean;
  reportErrors: string[];
  reportSummary?: {
    skillSlug: string;
    groundingMode: string;
    patternsKept: number;
    patternsDropped: number;
    groundingFailures: number;
    totalCostUsd: number;
  };
  patterns: PatternVerifyResult[];
  errors: string[];
}

function extractCitedPaths(markdown: string): string[] {
  const paths = new Set<string>();
  const linkRegex = /`([^`]+?):(\d+)(?:-(\d+))?`/g;
  for (const match of markdown.matchAll(linkRegex)) {
    const filePath = match[1]?.trim();
    if (filePath) paths.add(filePath);
  }
  // Compiler format (render-pattern.ts): **`path` (Lines start–end)** — path in backticks, range as a separate annotation.
  const compilerRegex = /\*\*`([^`]+)`\s+\(Lines\s+\d+\s*[–-]\s*\d+\)\*\*/g;
  for (const match of markdown.matchAll(compilerRegex)) {
    const filePath = match[1]?.trim();
    if (filePath) paths.add(filePath);
  }
  return Array.from(paths);
}

interface ArtifactFile { relativePath: string; content: string }

function indexedPatternNames(index: string): Set<string> {
  const names = new Set<string>();
  let fence: string | undefined;
  for (const line of index.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1] && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2]?.trim()) {
        fence = undefined;
      }
      continue;
    }
    if (marker?.[1]) {
      fence = marker[1];
      continue;
    }
    if (!line.startsWith("|")) continue;
    const found = /\[[^\]\n]+\]\(references\/patterns\/([a-zA-Z0-9][a-zA-Z0-9._-]*\.md)\)[ \t]*\|[ \t]*$/.exec(line);
    if (found?.[1]) names.add(found[1]);
  }
  return names;
}

/** Inspect regular, local artifact files once; the publisher receives exactly the checked text. */
export function inspectSkillDirectory(skillDir: string, repoPath?: string): {
  result: SkillVerifyResult;
  report: DistillReport | undefined;
  files: ArtifactFile[];
} {
  const absDir = resolve(skillDir);
  const errors: string[] = [];
  const reportErrors: string[] = [];
  const files: ArtifactFile[] = [];

  function readRegular(relativePath: string): string {
    const full = join(absDir, relativePath);
    const entry = lstatSync(full, { throwIfNoEntry: false });
    if (!entry) throw new Error(`Missing ${relativePath}`);
    if (!entry.isFile()) throw new Error(`${relativePath} must be a regular file`);
    const content = readFileSync(full, "utf8");
    files.push({ relativePath, content });
    return content;
  }

  let index: string | undefined;
  let skillIndexTokens = 0;
  let skillIndexWithinCap = false;
  try {
    index = readRegular("SKILL.md");
    skillIndexTokens = countTokens(index);
    skillIndexWithinCap = skillIndexTokens <= SKILL_INDEX_MAX_TOKENS;
    if (!skillIndexWithinCap) errors.push(`SKILL.md exceeds ${SKILL_INDEX_MAX_TOKENS} token cap (${skillIndexTokens} tokens)`);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  let report: DistillReport | undefined;
  try {
    const parsed = DistillReportSchema.safeParse(JSON.parse(readRegular("distill-report.json")));
    if (parsed.success) report = parsed.data;
    else reportErrors.push(...parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  } catch (error) {
    reportErrors.push(error instanceof Error ? error.message : String(error));
  }
  errors.push(...reportErrors.map((error) => `distill-report.json: ${error}`));

  const patterns: PatternVerifyResult[] = [];
  const referencesDir = join(absDir, "references");
  const patternsDir = join(referencesDir, "patterns");
  let hasPatternsDir = false;
  let names: string[] = [];
  try {
    const references = lstatSync(referencesDir, { throwIfNoEntry: false });
    if (references && !references.isDirectory()) throw new Error("references must be a directory");
    const directory = lstatSync(patternsDir, { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) throw new Error("references/patterns must be a directory");
    if (directory) {
      hasPatternsDir = true;
      names = readdirSync(patternsDir).filter((name) => name.endsWith(".md")).sort();
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  let resolvedRepo: string | undefined;
  if (repoPath) {
    try {
      resolvedRepo = realpathSync(repoPath);
      if (!statSync(resolvedRepo).isDirectory()) throw new Error("Expected a directory");
    } catch {
      resolvedRepo = undefined;
      errors.push("Citation repository is not an accessible directory");
    }
  }
  const normalizedRepo = resolvedRepo ? (resolvedRepo.endsWith(sep) ? resolvedRepo : `${resolvedRepo}${sep}`) : undefined;
  for (const entry of names) {
    let content: string;
    try {
      content = readRegular(`references/patterns/${entry}`);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    const tokens = countTokens(content);
    const withinCap = tokens <= PATTERN_FILE_MAX_TOKENS;
    if (!withinCap) errors.push(`references/patterns/${entry} exceeds ${PATTERN_FILE_MAX_TOKENS} token cap (${tokens} tokens)`);
    const traversalPaths: string[] = [];
    const missingCitedPaths: string[] = [];
    if (resolvedRepo && normalizedRepo) {
      for (const cited of extractCitedPaths(content)) {
        try {
          const target = resolve(resolvedRepo, cited);
          const physical: string | null = target.startsWith(normalizedRepo) ? realpathSync(target) : null;
          if (!physical?.startsWith(normalizedRepo)) {
            traversalPaths.push(cited);
            errors.push(`Path traversal in ${entry}: ${cited}`);
          } else if (!statSync(physical).isFile()) throw new Error("Expected a regular source file");
        } catch {
          missingCitedPaths.push(cited);
          errors.push(`Missing cited file in ${entry}: ${cited}`);
        }
      }
    }
    patterns.push({ file: entry, tokens, withinCap, missingCitedPaths, traversalPaths });
  }

  const indexed = indexedPatternNames(index ?? "");
  const onDisk = new Set(patterns.map((pattern) => pattern.file));
  if (!hasPatternsDir && ((report?.patternsKept ?? 0) > 0 || indexed.size > 0)) {
    errors.push("Missing references/patterns directory for a skill with kept patterns");
  }
  for (const name of indexed) {
    if (!onDisk.has(name)) errors.push(`SKILL.md references missing pattern file: references/patterns/${name}`);
  }
  for (const name of onDisk) {
    if (!indexed.has(name)) errors.push(`Unindexed pattern: references/patterns/${name}`);
  }
  if (report && (report.patternsKept !== onDisk.size || report.patternsKept !== indexed.size)) {
    errors.push(`patternsKept=${report.patternsKept}, but found ${onDisk.size} pattern files and ${indexed.size} index links`);
  }

  return {
    report,
    files,
    result: {
      ok: errors.length === 0,
      skillDir: absDir,
      skillIndexExists: index !== undefined,
      skillIndexTokens,
      skillIndexWithinCap,
      reportValid: report !== undefined,
      reportErrors,
      ...(report
        ? {
            reportSummary: {
              skillSlug: report.profile.skillSlug,
              groundingMode: report.groundingMode ?? "verified_disk",
              patternsKept: report.patternsKept,
              patternsDropped: report.patternsDropped.length,
              groundingFailures: report.groundingFailures,
              totalCostUsd: report.totalCostUsd,
            },
          }
        : {}),
      patterns,
      errors,
    },
  };
}

/** Deterministically verifies a compiled skill against its report, index, and optional source citations. */
export function verifySkillDirectory(skillDir: string, repoPath?: string): SkillVerifyResult {
  return inspectSkillDirectory(skillDir, repoPath).result;
}
