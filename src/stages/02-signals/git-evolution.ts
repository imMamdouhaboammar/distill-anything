import { relative, sep } from "node:path";
import type { CandidatePattern } from "../../schemas/pattern";
import type { FileEvolution, FileEvolutionCommit, PatternEvolution } from "../../schemas/git-evolution";

/** Bounded history per cited file: enough to show replacement/fix patterns without flooding prompts. */
export const MAX_EVOLUTION_COMMITS = 8;

// Fix-subject stems: subjects signalling the file previously broke or needed
// hardening. Word boundaries keep unrelated substrings (e.g. "prefix") out.
const FIX_SUBJECT_REGEX =
  /\b(fix(?:es|ed|ing)?|hotfix|race|deadlock|leak(?:s|ed|ing)?|perf(?:ormance)?|invariant(?:s)?)\b/i;

const NUMSTAT_LINE_REGEX = /^(-|\d+)\t(-|\d+)\t/;
const CONTROL_CHARS_REGEX = /[\x00-\x1f\x7f]/;

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return "";
  return new TextDecoder().decode(proc.stdout);
}

function summarizeFile(filePath: string, commits: FileEvolutionCommit[], fixSubjectCount: number): string {
  if (commits.length === 0) return `${filePath}: no recorded touches`;
  const latest = commits[0]?.date;
  const fixWord = fixSubjectCount === 1 ? "commit" : "commits";
  return `${filePath}: ${commits.length} touches, ${fixSubjectCount} fix-subject ${fixWord} in last ${commits.length} touches${latest ? ` (latest ${latest})` : ""}`;
}

/**
 * Collects the bounded commit history of one repo-relative file: the last
 * MAX_EVOLUTION_COMMITS commits touching it (newest first, renames followed),
 * with that file's insertion/deletion counts per commit. Deterministic git
 * calls only; yields an empty history outside a git repo.
 */
export function collectFileEvolution(params: {
  repoRoot: string;
  /** Repository-relative path of the cited file. */
  filePath: string;
  maxCommits?: number;
}): FileEvolution {
  const maxCommits = Math.max(1, Math.min(params.maxCommits ?? MAX_EVOLUTION_COMMITS, MAX_EVOLUTION_COMMITS));
  const raw = runGit(
    [
      "log",
      "--follow",
      "--no-merges",
      "-n",
      String(maxCommits),
      "--format=COMMIT%x1f%h%x1f%ad%x1f%s",
      "--date=short",
      "--numstat",
      "--",
      `:(literal)${params.filePath}`,
    ],
    params.repoRoot,
  );

  const commits: FileEvolutionCommit[] = [];
  let current: FileEvolutionCommit | undefined;
  for (const line of raw.split("\n")) {
    if (line.startsWith("COMMIT\x1f")) {
      const [, sha = "", date = "", subject = ""] = line.split("\x1f");
      current = { sha, date, subject, insertions: 0, deletions: 0 };
      commits.push(current);
      continue;
    }
    if (!current) continue;
    const numstat = NUMSTAT_LINE_REGEX.exec(line);
    if (numstat) {
      // Binary files report "-" counts; they contribute no line stats.
      current.insertions += numstat[1] === "-" ? 0 : Number(numstat[1]);
      current.deletions += numstat[2] === "-" ? 0 : Number(numstat[2]);
    }
  }

  const bounded = commits.slice(0, maxCommits);
  const fixSubjectCount = bounded.filter((c) => FIX_SUBJECT_REGEX.test(c.subject)).length;
  return {
    filePath: params.filePath,
    commits: bounded,
    fixSubjectCount,
    summary: summarizeFile(params.filePath, bounded, fixSubjectCount),
  };
}

/**
 * Normalizes an analysis-relative citation path, or returns undefined when
 * the path is absolute, escapes the analysis root, or carries control
 * characters. Citations are grounder-verified before this runs; this is a
 * second, independent containment check before the path reaches git.
 */
function normalizeCitedPath(filePath: string): string | undefined {
  if (CONTROL_CHARS_REGEX.test(filePath)) return undefined;
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized)) return undefined;
  const segments = normalized.split("/");
  if (segments.some((s) => s === ".." || s === "")) return undefined;
  return normalized;
}

/**
 * Collects git evolution evidence for grounded patterns: per cited file, the
 * bounded commit history, scoped to the analysis subpath exactly like the
 * signal bundle's git mining. Patterns whose cited files have no recorded
 * history are absent from the returned map. No LLM calls.
 */
export function collectPatternEvolution(params: {
  patterns: CandidatePattern[];
  repoRoot: string;
  analysisRoot: string;
}): Map<string, PatternEvolution> {
  const byPatternId = new Map<string, PatternEvolution>();
  const subpath = relative(params.repoRoot, params.analysisRoot).split(sep).join("/");
  if (subpath === ".." || subpath.startsWith("../")) return byPatternId;
  const scope = subpath && subpath !== "." ? subpath : undefined;

  const fileCache = new Map<string, FileEvolution>();
  const evolutionFor = (repoRelativePath: string, citedPath: string): FileEvolution => {
    const cached = fileCache.get(repoRelativePath);
    if (cached) return { ...cached, filePath: citedPath, summary: summarizeFile(citedPath, cached.commits, cached.fixSubjectCount) };
    const collected = collectFileEvolution({ repoRoot: params.repoRoot, filePath: repoRelativePath });
    fileCache.set(repoRelativePath, collected);
    return { ...collected, filePath: citedPath, summary: summarizeFile(citedPath, collected.commits, collected.fixSubjectCount) };
  };

  for (const pattern of params.patterns) {
    const citedPaths: string[] = [];
    for (const citation of pattern.citations) {
      const normalized = normalizeCitedPath(citation.filePath);
      if (normalized && !citedPaths.includes(normalized)) citedPaths.push(normalized);
    }
    const files = citedPaths
      .map((citedPath) => evolutionFor(scope ? `${scope}/${citedPath}` : citedPath, citedPath))
      .filter((f) => f.commits.length > 0);
    if (files.length === 0) continue;
    byPatternId.set(pattern.id, {
      files,
      summary: files.map((f) => f.summary).join("; "),
    });
  }
  return byPatternId;
}

/** Renders evolution evidence as the compact block embedded in judge prompts. */
export function formatEvolutionForPrompt(evolution: PatternEvolution): string {
  const lines: string[] = [evolution.summary];
  for (const file of evolution.files) {
    lines.push(`- ${file.filePath}:`);
    for (const commit of file.commits) {
      const subject = commit.subject.length > 100 ? `${commit.subject.slice(0, 97)}...` : commit.subject;
      lines.push(`  - ${commit.sha} ${commit.date} ${subject} (+${commit.insertions}/-${commit.deletions})`);
    }
  }
  return lines.join("\n");
}
