import type { BattleScar } from "../../schemas/signal-bundle";

// Explicit revert markers: git's default body line and subject shape.
const REVERT_BODY_REGEX = /This reverts commit ([0-9a-f]{7,40})/i;
const REVERT_SUBJECT_REGEX = /^Revert\s+"(.+)"\s*$/i;
const REVERT_STEM_REGEX = /^Revert\b/i;
const HOTFIX_REGEX = /\b(hotfix|emergency|rollback|roll-back)\b/i;
const NUMSTAT_LINE_REGEX = /^(-|\d+)\t(-|\d+)\t(.+)$/;

const MAX_SCARS_DEFAULT = 8;
const REPLACEMENT_WINDOW_DEFAULT = 50;
const REPLACEMENT_MIN_CORE_DELETIONS = 100;
const MAX_FILES_PER_SCAR = 5;
const FAILURE_CONTEXT_MAX_CHARS = 240;
const NO_REASON_RECORDED = "No failure reason recorded in the revert commit.";

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return "";
  return new TextDecoder().decode(proc.stdout);
}

interface ScannedCommit {
  sha: string;
  subject: string;
  body: string;
  /** Analysis-relative paths with per-file churn. */
  files: Array<{ path: string; ins: number; del: number }>;
  recencyIndex: number;
}

function parseNumstatLines(lines: string[]): Array<{ path: string; ins: number; del: number }> {
  const files: Array<{ path: string; ins: number; del: number }> = [];
  for (const line of lines) {
    const match = NUMSTAT_LINE_REGEX.exec(line);
    if (!match) continue;
    files.push({
      path: match[3] ?? "",
      ins: Number(match[1]) || 0,
      del: Number(match[2]) || 0,
    });
  }
  return files;
}

/** Body excerpt: first meaningful lines, excluding the revert marker line. */
function bodyExcerpt(body: string): string {
  const text = body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !REVERT_BODY_REGEX.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= FAILURE_CONTEXT_MAX_CHARS) return text;
  return `${text.slice(0, FAILURE_CONTEXT_MAX_CHARS).trimEnd()}…`;
}

function isRevertCommit(commit: ScannedCommit): boolean {
  return (
    REVERT_BODY_REGEX.test(commit.body) ||
    REVERT_SUBJECT_REGEX.test(commit.subject) ||
    REVERT_STEM_REGEX.test(commit.subject)
  );
}

/**
 * Mines proven anti-patterns ("battle scars") from git history: explicit
 * reverts linked into tried -> revert -> replacement triples, hotfix
 * subjects, and large mechanism deletions in core files. Deterministic;
 * every cited SHA resolves in the clone or the scar is skipped.
 */
export function mineBattleScars(params: {
  repoRoot: string;
  gitDepth: number;
  coreFilePaths: Set<string>;
  /** Repository-relative analysis subpath; scopes all git calls to it. */
  subpath?: string | undefined;
  maxScars?: number;
  /** Path-touching commits examined after a revert when seeking its replacement. */
  replacementWindow?: number;
}): { scars: BattleScar[]; scannedDepth: number } {
  const maxScars = params.maxScars ?? MAX_SCARS_DEFAULT;
  const replacementWindow = params.replacementWindow ?? REPLACEMENT_WINDOW_DEFAULT;
  const normalizedSubpath = params.subpath?.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const scope = normalizedSubpath && normalizedSubpath !== "." ? normalizedSubpath : undefined;
  const pathspecArgs = scope ? ["--", scope] : [];
  const toAnalysisPath = (filePath: string): string =>
    scope && filePath.startsWith(`${scope}/`) ? filePath.slice(scope.length + 1) : filePath;

  const logRaw = runGit(
    ["log", "-n", String(params.gitDepth), "--no-merges", "--format=%x1e%H%x1f%s%x1f%b", "--numstat", ...pathspecArgs],
    params.repoRoot,
  );
  if (!logRaw.trim()) return { scars: [], scannedDepth: 0 };

  const commits: ScannedCommit[] = [];
  for (const record of logRaw.split("\x1e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const [sha = "", subject = "", rest = ""] = trimmed.split("\x1f");
    if (!sha) continue;
    // Numstat lines trail the formatted body; peel them off the end.
    const lines = rest.split("\n");
    let numstatStart = lines.length;
    while (numstatStart > 0) {
      const line = lines[numstatStart - 1] ?? "";
      if (line.trim() === "" || NUMSTAT_LINE_REGEX.test(line)) {
        numstatStart -= 1;
      } else {
        break;
      }
    }
    const body = lines.slice(0, numstatStart).join("\n").trim();
    const files = parseNumstatLines(lines.slice(numstatStart)).map((f) => ({
      ...f,
      path: toAnalysisPath(f.path),
    }));
    commits.push({ sha, subject, body, files, recencyIndex: commits.length });
  }

  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const resolveCommit = (shaLike: string): ScannedCommit | null => {
    const exact = bySha.get(shaLike);
    if (exact) return exact;
    const prefixed = commits.find((c) => c.sha.startsWith(shaLike));
    if (prefixed) return prefixed;
    // Outside the scanned window: resolve directly, but only cite SHAs the
    // clone can actually verify.
    const subject = runGit(["show", "-s", "--format=%s", shaLike], params.repoRoot).trim();
    if (!subject) return null;
    const fullSha = runGit(["rev-parse", shaLike], params.repoRoot).trim();
    if (!fullSha) return null;
    const numstat = runGit(["show", "--numstat", "--format=", shaLike, ...pathspecArgs], params.repoRoot);
    return {
      sha: fullSha,
      subject,
      body: "",
      files: parseNumstatLines(numstat.split("\n")).map((f) => ({ ...f, path: toAnalysisPath(f.path) })),
      recencyIndex: Number.MAX_SAFE_INTEGER,
    };
  };

  interface RankedScar {
    scar: BattleScar;
    rank: number;
    recencyIndex: number;
  }
  const ranked: RankedScar[] = [];
  const seenTriedShas = new Set<string>();
  const scarAnchorShas = new Set<string>();

  // Explicit reverts -> triples.
  for (const revert of commits) {
    if (!isRevertCommit(revert)) continue;
    const bodySha = REVERT_BODY_REGEX.exec(revert.body)?.[1];
    let tried: ScannedCommit | null = null;
    if (bodySha) {
      tried = resolveCommit(bodySha);
    } else {
      const subjectMatch = REVERT_SUBJECT_REGEX.exec(revert.subject)?.[1];
      if (subjectMatch) {
        tried = commits.find((c) => c.subject === subjectMatch && c.recencyIndex > revert.recencyIndex) ?? null;
      }
    }
    if (!tried || seenTriedShas.has(tried.sha)) continue;
    seenTriedShas.add(tried.sha);
    scarAnchorShas.add(revert.sha);

    const files = (tried.files.length > 0 ? tried.files : revert.files)
      .map((f) => f.path)
      .slice(0, MAX_FILES_PER_SCAR);
    const fileSet = new Set(files);

    // Replacement: chronologically first non-revert commit after the revert
    // touching the scar's files, examining at most replacementWindow
    // path-touching commits (reverts count as examined).
    let replacement: ScannedCommit | undefined;
    let examined = 0;
    for (let i = revert.recencyIndex - 1; i >= 0; i--) {
      const candidate = commits[i];
      if (!candidate || !candidate.files.some((f) => fileSet.has(f.path))) continue;
      examined += 1;
      if (examined > replacementWindow) break;
      if (isRevertCommit(candidate)) continue;
      replacement = candidate;
      break;
    }

    const reason = bodyExcerpt(revert.body);
    ranked.push({
      rank: reason ? 0 : 1,
      recencyIndex: revert.recencyIndex,
      scar: {
        kind: "revert",
        triedSubject: tried.subject,
        triedSha: tried.sha,
        failureContext: reason || NO_REASON_RECORDED,
        revertSha: revert.sha,
        ...(replacement
          ? { replacementSha: replacement.sha, replacementSubject: replacement.subject }
          : {}),
        files,
      },
    });
  }

  // Hotfix / emergency subjects.
  for (const commit of commits) {
    if (scarAnchorShas.has(commit.sha) || isRevertCommit(commit)) continue;
    if (!HOTFIX_REGEX.test(commit.subject)) continue;
    scarAnchorShas.add(commit.sha);
    ranked.push({
      rank: 2,
      recencyIndex: commit.recencyIndex,
      scar: {
        kind: "hotfix",
        triedSubject: commit.subject,
        triedSha: commit.sha,
        failureContext: bodyExcerpt(commit.body) || commit.subject,
        files: commit.files.map((f) => f.path).slice(0, MAX_FILES_PER_SCAR),
      },
    });
  }

  // Mechanism replacements: large net deletions in core files.
  for (const commit of commits) {
    if (scarAnchorShas.has(commit.sha) || isRevertCommit(commit)) continue;
    const coreFiles = commit.files.filter((f) => params.coreFilePaths.has(f.path));
    if (coreFiles.length === 0) continue;
    const coreDel = coreFiles.reduce((sum, f) => sum + f.del, 0);
    const totalIns = commit.files.reduce((sum, f) => sum + f.ins, 0);
    const totalDel = commit.files.reduce((sum, f) => sum + f.del, 0);
    if (coreDel < REPLACEMENT_MIN_CORE_DELETIONS || totalDel <= totalIns * 2) continue;
    scarAnchorShas.add(commit.sha);
    ranked.push({
      rank: 3,
      recencyIndex: commit.recencyIndex,
      scar: {
        kind: "replacement",
        triedSubject: commit.subject,
        triedSha: commit.sha,
        failureContext: `removed ${coreDel} lines from ${coreFiles.length} core file(s)`,
        replacementSha: commit.sha,
        replacementSubject: commit.subject,
        files: coreFiles.map((f) => f.path).slice(0, MAX_FILES_PER_SCAR),
      },
    });
  }

  ranked.sort((a, b) => a.rank - b.rank || a.recencyIndex - b.recencyIndex);
  return {
    scars: ranked.slice(0, maxScars).map((r) => r.scar),
    scannedDepth: commits.length,
  };
}
