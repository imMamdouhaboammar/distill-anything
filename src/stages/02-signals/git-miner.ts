import { spawnSync } from "node:child_process";
import type { GitHistory, SignalCommit } from "../../schemas/signal-bundle";
import { countTokens, truncateToTokens } from "../../core/tokens";

// Keyword stems carry explicit inflection suffixes so full forms
// (optimize/optimization, concurrency, architecture, allocation,
// idempotency, performance) match while unrelated substrings do not.
const HIGH_SIGNAL_REGEX =
  /\b(perf(?:ormance)?|optimi[sz](?:e|es|ed|ing|ation|ations)?|race|deadlock|lock-?free|zero-?copy|memory|leak|cache|concurren(?:t|tly|cy)?|async|refactor|architect(?:s|ure|ural|urally)?|invariant|edge[- ]case|retry|backpressure|stream|pool|alloc(?:ation|ations|ated|ating|ator|ators)?|latency|throughput|batch|rbac|auth|tenant|namespace|routing|schema|migration|timeout|isolation|fallback|idempoten(?:t|tly|cy)?|circuit[- ]breaker|quota)\b/i;

const HIGH_WEIGHT_REGEX =
  /\b(perf(?:ormance)?|optimi[sz](?:e|es|ed|ing|ation|ations)?|race|deadlock|lock-?free|zero-?copy|memory|leak|concurren(?:t|tly|cy)?|invariant|backpressure|alloc(?:ation|ations|ated|ating|ator|ators)?|latency|throughput|rbac|isolation|idempoten(?:t|tly|cy)?|circuit[- ]breaker|timeout)\b/gi;

// Fix-subject stems for churn counting: a file repeatedly touched by these
// is a hotspot regardless of how old the fixes are.
const FIX_SUBJECT_REGEX =
  /\b(fix(?:e[sd])?|hotfix|bugfix|bug|race|deadlock|leak|perf(?:ormance)?|invariant|regression|crash|panic|overflow|corrupt\w*|hang|stall)\b/i;

/**
 * Hotspot scoring: a commit's hotspot term is
 * Σ over touched files of log(1 + churn) × (1 + min(complexity, 10) / 5),
 * where churn counts fix-subject commits touching the file across the
 * scanned (deepened) history and complexity is Stage 2 craft density.
 * The term is added to the keyword score at weight 1.0, and a hotspot
 * term >= 4.0 makes a commit a candidate even without a keyword match —
 * one fix on a churn-12, density-10 file scores log(13)×3 ≈ 7.7, while a
 * single fix on an unknown file scores log(2)×1 ≈ 0.7 and stays out.
 */
const HOTSPOT_WEIGHT = 1.0;
const HOTSPOT_ELIGIBILITY = 4.0;
const HOTSPOT_REPORT_LIMIT = 10;

const VERSION_BUMP_REGEX = /^(chore\(release\)|bump version|release v?\d)/i;

const FALLBACK_EXCLUDE_REGEX =
  /^(?:chore(?:\([^)]*\))?:\s*(?:release|bump|format|lint|merge)\b|chore\(release\)|(?:bump|merge|format|lint)\b)/i;

const EXCLUDED_DIFF_FILE_REGEX =
  /(?:package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|go\.sum|\.snap(?:\.|$)|\.generated\.|\.min\.(?:js|css)$|\.bundle\.js$|(?:^|\/)(?:dist|build|\.next)\/)/i;

/** Serializes a commit into the exact block the Stage 3 miner prompt embeds. */
export function formatCommitBlock(commit: {
  sha: string;
  date: string;
  subject: string;
  body: string;
  diff: string;
}): string {
  return `### Commit ${commit.sha.slice(0, 8)} (${commit.date}): ${commit.subject}\n${commit.body ? `${commit.body}\n` : ""}\`\`\`diff\n${commit.diff}\n\`\`\``;
}

function runGit(args: string[], cwd: string): string {
  const result = spawnSync("git", ["-c", "diff.renames=false", ...args], {
    cwd, encoding: "utf8", timeout: 1500, maxBuffer: 2_000_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
  });
  return result.status === 0 ? result.stdout : "";

}

function stripLockfileHunks(diff: string): string {
  const sections = diff.split(/(?=^diff --git )/m);
  return sections
    .filter((sec) => !EXCLUDED_DIFF_FILE_REGEX.test(sec.split("\n", 1)[0] ?? ""))
    .join("");
}

function parseNumstatLine(line: string): { ins: number; del: number; filePath: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const tabParts = trimmed.split("\t");
  const parts = tabParts.length >= 3 ? tabParts : trimmed.split(/\s+/);
  if (parts.length < 3) return null;
  const ins = Number(parts[0]) || 0;
  const del = Number(parts[1]) || 0;
  const filePath = parts.slice(2).join("\t");
  return { ins, del, filePath };
}

/** Mines high-signal architectural and performance commits from git history. */
export function mineHighSignalCommits(params: {
  repoRoot: string;
  gitDepth: number;
  maxCommits: number;
  tokenBudget: number;
  coreFilePaths: Set<string>;
  /** Repository-relative analysis subpath (e.g. "packages/core"); scopes all git calls to it. */
  subpath?: string | undefined;
  /** Craft density per analysis-relative path (Stage 2 complexity proxy). */
  fileComplexity?: Map<string, number> | undefined;
}): SignalCommit[] {
  return mineGitHistory(params).commits;
}

/**
 * Mines high-signal commits plus a deep-history hotspot summary. Commit
 * scoring keeps the keyword/body/core terms and adds a churn×complexity
 * hotspot term (see HOTSPOT_WEIGHT), so old fix-heavy commits on complex
 * files outrank recent trivial ones.
 */
export function mineGitHistory(params: {
  repoRoot: string;
  gitDepth: number;
  maxCommits: number;
  tokenBudget: number;
  coreFilePaths: Set<string>;
  subpath?: string | undefined;
  fileComplexity?: Map<string, number> | undefined;
}): { commits: SignalCommit[]; history: GitHistory } {
  const emptyHistory: GitHistory = { depth: 0, hotspotFiles: [] };
  if (params.maxCommits <= 0 || params.tokenBudget <= 0) {
    return { commits: [], history: emptyHistory };
  }

  const normalizedSubpath = params.subpath
    ?.replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  const scope =
    normalizedSubpath && normalizedSubpath !== "." ? normalizedSubpath : undefined;
  const pathspecArgs = scope ? ["--", `:(literal)${scope}`] : [];
  // Git reports paths repo-relative; coreFilePaths are analysis-relative.
  const toAnalysisPath = (filePath: string): string =>
    scope && filePath.startsWith(`${scope}/`)
      ? filePath.slice(scope.length + 1)
      : filePath;

  const logRaw = runGit(
    ["log", `-n`, String(params.gitDepth), "--no-merges", "--format=%H%x1f%s%x1f%ad%x1f%b%x1e", "--date=short", ...pathspecArgs],
    params.repoRoot,
  );
  if (!logRaw.trim()) return { commits: [], history: emptyHistory };

  interface ScannedCommit {
    sha: string;
    subject: string;
    date: string;
    body: string;
    recencyIndex: number;
  }

  interface ScoredCommit {
    sha: string;
    subject: string;
    date: string;
    body: string;
    score: number;
    recencyIndex: number;
  }

  const scannedCommits: ScannedCommit[] = [];
  const candidates: ScoredCommit[] = [];
  let totalScanned = 0;
  let keywordMatches = 0;
  let skippedNoKeyword = 0;
  let skippedSizeOrSync = 0;

  for (const record of logRaw.split("\x1e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const [sha = "", subject = "", date = "", body = ""] = trimmed.split("\x1f");
    if (!/^[0-9a-f]{40}$/.test(sha) || VERSION_BUMP_REGEX.test(subject)) continue;

    const recencyIndex = totalScanned;
    totalScanned += 1;
    scannedCommits.push({ sha, subject, date, body, recencyIndex });
  }

  // Second metadata pass: touched files per commit (tree diff only, no
  // blob fetches under --filter=blob:none), feeding fix-churn counts.
  const touchedBySha = new Map<string, string[]>();
  const namesRaw = runGit(
    ["log", "-n", String(params.gitDepth), "--no-merges", "--format=%H", "--name-only", ...pathspecArgs],
    params.repoRoot,
  );
  let currentSha: string | null = null;
  for (const line of namesRaw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^[0-9a-f]{40}$/.test(trimmed)) {
      currentSha = trimmed;
      if (!touchedBySha.has(currentSha)) touchedBySha.set(currentSha, []);
      continue;
    }
    if (currentSha) {
      const path = toAnalysisPath(trimmed);
      if (params.coreFilePaths.has(path)) touchedBySha.get(currentSha)?.push(path);
    }
  }

  const churnByFile = new Map<string, number>();
  for (const c of scannedCommits) {
    if (!FIX_SUBJECT_REGEX.test(c.subject)) continue;
    for (const filePath of touchedBySha.get(c.sha) ?? []) {
      churnByFile.set(filePath, (churnByFile.get(filePath) ?? 0) + 1);
    }
  }

  const complexityOf = (filePath: string): number => params.fileComplexity?.get(filePath) ?? 0;
  const hotspotScoreOf = (sha: string): number => {
    let sum = 0;
    for (const filePath of touchedBySha.get(sha) ?? []) {
      const churn = churnByFile.get(filePath) ?? 0;
      if (churn === 0) continue;
      sum += Math.log(1 + churn) * (1 + Math.min(complexityOf(filePath), 10) / 5);
    }
    return sum;
  };

  // Rank metadata first; never attempt a blob-dependent stat for every history entry.
  const rankedMetadata = [...scannedCommits].sort((a, b) =>
    Number(HIGH_SIGNAL_REGEX.test(`${b.subject}\n${b.body}`)) - Number(HIGH_SIGNAL_REGEX.test(`${a.subject}\n${a.body}`))
    || hotspotScoreOf(b.sha) - hotspotScoreOf(a.sha) || a.recencyIndex - b.recencyIndex);
  const maxInspect = Math.min(32, Math.max(params.maxCommits * 2, 8));
  for (const c of rankedMetadata.slice(0, maxInspect)) {
    const { sha, subject, date, body, recencyIndex } = c;
    const combined = `${subject}\n${body}`;
    const keywordMatch = HIGH_SIGNAL_REGEX.test(combined);
    const hotspotScore = hotspotScoreOf(sha);
    if (!keywordMatch && hotspotScore < HOTSPOT_ELIGIBILITY) {
      skippedNoKeyword += 1;
      continue;
    }
    if (keywordMatch) keywordMatches += 1;

    const numstat = runGit(["show", "--no-ext-diff", "--no-textconv", "--numstat", "--format=", sha, ...pathspecArgs], params.repoRoot);
    let filesChanged = 0;
    let totalLinesChanged = 0;
    let touchesCore = false;

    for (const line of numstat.split("\n")) {
      const parsed = parseNumstatLine(line);
      if (!parsed) continue;
      filesChanged += 1;
      totalLinesChanged += parsed.ins + parsed.del;
      if (params.coreFilePaths.has(toAnalysisPath(parsed.filePath))) {
        touchesCore = true;
      }
    }

    if (filesChanged > 15 || totalLinesChanged > 1200) {
      skippedSizeOrSync += 1;
      continue;
    }

    const highMatches = combined.match(HIGH_WEIGHT_REGEX)?.length ?? 0;
    let score = 1.0 + highMatches * 1.5 + HOTSPOT_WEIGHT * hotspotScore;
    if (body.trim().length > 80) score += 3.0;
    if (touchesCore) score += 2.0;

    candidates.push({ sha, subject, date, body: body.trim(), score, recencyIndex });
  }

  let fallbackActive = false;
  let fallbackPoolCount = 0;
  let commitLimit = params.maxCommits;

  if (totalScanned > 0 && candidates.length === 0) {
    fallbackActive = true;
    commitLimit = Math.min(5, params.maxCommits);

    for (const c of scannedCommits.slice(0, maxInspect)) {
      if (FALLBACK_EXCLUDE_REGEX.test(c.subject)) continue;

      const numstat = runGit(["show", "--no-ext-diff", "--no-textconv", "--numstat", "--format=", c.sha, ...pathspecArgs], params.repoRoot);
      let filesChanged = 0;
      let totalLinesChanged = 0;
      const coreFilesTouched = new Set<string>();

      for (const line of numstat.split("\n")) {
        const parsed = parseNumstatLine(line);
        if (!parsed) continue;
        if (EXCLUDED_DIFF_FILE_REGEX.test(parsed.filePath)) continue;
        filesChanged += 1;
        totalLinesChanged += parsed.ins + parsed.del;
        const analysisPath = toAnalysisPath(parsed.filePath);
        if (params.coreFilePaths.has(analysisPath)) {
          coreFilesTouched.add(analysisPath);
        }
      }

      if (coreFilesTouched.size === 0) continue;
      if (filesChanged > 10 || totalLinesChanged < 15 || totalLinesChanged > 350) continue;

      let score = coreFilesTouched.size * 2.0;
      if (c.body.trim().length > 40) score += 2.0;

      candidates.push({
        sha: c.sha,
        subject: c.subject,
        date: c.date,
        body: c.body.trim(),
        score,
        recencyIndex: c.recencyIndex,
      });
    }
    fallbackPoolCount = candidates.length;
  }

  candidates.sort((a, b) => b.score - a.score || a.recencyIndex - b.recencyIndex);

  const selected: SignalCommit[] = [];
  let usedTokens = 0;

  for (const c of candidates) {
    if (selected.length >= commitLimit) break;
    const rawDiff = runGit(["show", "--no-ext-diff", "--no-textconv", "--stat", "-U5", "--format=", c.sha, ...pathspecArgs], params.repoRoot);
    const cleanedDiff = stripLockfileHunks(rawDiff).trim();
    if (!cleanedDiff) continue;

    const remaining = params.tokenBudget - usedTokens;
    if (remaining < 200) break;

    // Budget the full serialized commit block: the miner prompt also embeds
    // the header, subject, and body, so they count against the cap too.
    // Shrink the diff first, then the body, until the whole block fits.
    const cap = Math.min(remaining, 2500);
    let body = c.body;
    let diff = truncateToTokens(cleanedDiff, cap).text;
    let tokenCount = countTokens(formatCommitBlock({ ...c, body, diff }));
    while (tokenCount > cap && diff.length > 0) {
      diff = truncateToTokens(diff, Math.max(0, countTokens(diff) - (tokenCount - cap))).text;
      tokenCount = countTokens(formatCommitBlock({ ...c, body, diff }));
    }
    while (tokenCount > cap && body.length > 0) {
      body = truncateToTokens(body, Math.max(0, countTokens(body) - (tokenCount - cap))).text;
      tokenCount = countTokens(formatCommitBlock({ ...c, body, diff }));
    }
    if (tokenCount <= 0 || tokenCount > cap) continue;

    selected.push({
      sha: c.sha,
      date: c.date,
      subject: c.subject,
      body,
      score: c.score,
      tokenCount,
      diff,
    });
    usedTokens += tokenCount;
  }

  if (fallbackActive) {
    const fallbackReason =
      keywordMatches === 0 ? "0 keyword matches" : "0 eligible keyword candidates";
    console.warn(
      `[git-miner] ${fallbackReason}; fallback selected ${selected.length}/${fallbackPoolCount} commits touching Bucket A files`,
    );
  } else if (selected.length === 0 && totalScanned > 0) {
    console.warn(
      `[git-miner] 0 commits selected (${totalScanned} scanned: ${skippedSizeOrSync} skipped due to >15 files / >1200 lines or mirror-sync, ${skippedNoKeyword} lacked signal keywords).`,
    );
  }

  const history: GitHistory = {
    depth: totalScanned,
    hotspotFiles: [...churnByFile.entries()]
      .map(([path, churn]) => ({ path, churn, complexity: complexityOf(path) }))
      .sort((a, b) => b.churn - a.churn || b.complexity - a.complexity || a.path.localeCompare(b.path))
      .slice(0, HOTSPOT_REPORT_LIMIT),
  };

  return { commits: selected, history };
}
