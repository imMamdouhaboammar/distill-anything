import { relative, sep } from "node:path";
import type { IngestResult, DiscoveredFile } from "../01-ingest";
import type { SignalBundle, SignalFile } from "../../schemas/signal-bundle";
import { countTokens, formatNumberedLines, truncateToTokens } from "../../core/tokens";
import { extractCoreArchitectureFiles } from "./ast-graph";
import { mineHighSignalCommits } from "./git-miner";
import { detectTypeInvariants } from "./invariants";
import { buildRepoSkeleton } from "./skeleton";
import { mineGitHistory } from "./git-miner";
import { mineBattleScars } from "./graveyard";
import { huntEdgeCaseTests } from "./test-hunter";

/** Token budgets for the four signal buckets (A core is total minus B/C/D). */
export interface SignalBudgets {
  total: number;
  commits: number;
  tests: number;
  docs: number;
}

export const DEFAULT_SIGNAL_BUDGETS: SignalBudgets = {
  total: 60_000,
  commits: 15_000,
  tests: 10_000,
  docs: 5_000,
};

/** Accuracy-first budgets for `--deep`: every bucket scaled 4x. */
export const DEEP_SIGNAL_BUDGETS: SignalBudgets = {
  total: 240_000,
  commits: 60_000,
  tests: 40_000,
  docs: 20_000,
};

export function resolveSignalBudgets(deep: boolean): SignalBudgets {
  return deep ? DEEP_SIGNAL_BUDGETS : DEFAULT_SIGNAL_BUDGETS;
}

function extractArchitectureDocs(
  files: DiscoveredFile[],
  tokenBudget: number,
  maxFiles: number,
): SignalFile[] {
  const docFiles = files.filter((f) => f.language === "markdown");
  if (docFiles.length === 0 || tokenBudget <= 0 || maxFiles <= 0) return [];

  const prioritized = docFiles
    .map((f) => {
      const lower = f.relPath.toLowerCase();
      let priority = 0;
      if (lower.includes("docs/adr/") || lower.includes("architecture") || lower === "design.md") {
        priority = 10;
      } else if (lower === "readme.md") {
        priority = 5;
      }
      return { file: f, priority };
    })
    .filter((x) => x.priority > 0)
    .sort((a, b) => b.priority - a.priority);

  const selected: SignalFile[] = [];
  let usedTokens = 0;

  for (const { file, priority } of prioritized) {
    if (selected.length >= maxFiles) break;
    const remaining = tokenBudget - usedTokens;
    if (remaining < 200) break;
    const numbered = formatNumberedLines(file.content);
    const { text, truncated } = truncateToTokens(numbered, Math.min(remaining, 2500));
    const tokenCount = countTokens(text);
    if (tokenCount <= 0) continue;

    selected.push({
      path: file.relPath,
      bucket: "architecture_doc",
      language: "markdown",
      score: priority,
      fanIn: 0,
      tokenCount,
      truncated,
      numberedContent: text,
    });
    usedTokens += tokenCount;
  }

  return selected;
}

/** Assembles the deterministic SignalBundle across Buckets A-D within budgets. */
export async function buildSignalBundle(params: {
  ingest: IngestResult;
  maxFiles: number;
  maxCommits: number;
  gitDepth: number;
  budgets?: SignalBudgets;
  /** Attach the repo skeleton used by drill-down fetch requests. */
  includeSkeleton?: boolean;
  includeInvariants?: boolean;
  includeCorridors?: boolean;
}): Promise<SignalBundle> {
  const { ingest, maxFiles, maxCommits, gitDepth } = params;
  const budgets = params.budgets ?? DEFAULT_SIGNAL_BUDGETS;

  // All bucket quotas derive from the single --max-files budget so their sum
  // never exceeds it: core keeps its majority share, tests their quarter,
  // and docs take the remainder instead of an unbounded count.
  const maxCoreFiles = Math.max(1, Math.ceil(maxFiles * 0.65));
  const maxTestFiles = Math.floor(maxFiles * 0.25);
  const maxDocFiles = Math.max(0, maxFiles - maxCoreFiles - maxTestFiles);

  const docs = extractArchitectureDocs(ingest.files, budgets.docs, maxDocFiles);
  const docsTokens = docs.reduce((sum, d) => sum + d.tokenCount, 0);

  // Type/state invariants are extracted from every source file (including
  // type-only files core selection penalizes) and charged against the total
  // budget like any other bucket, so the bundle stays within its cap.
  const availableForInvariants = Math.max(0, budgets.total - budgets.commits - budgets.tests - docsTokens);
  const invariants = params.includeInvariants
    ? await detectTypeInvariants(ingest.files, availableForInvariants)
    : undefined;
  const invariantsTokens = invariants?.totalTokens ?? 0;

  // Preliminary core selection to inform test-hunter and git-miner
  const prelimCoreBudget = budgets.total - budgets.commits - budgets.tests - docsTokens - invariantsTokens;
  const prelimCore = await extractCoreArchitectureFiles({
    files: ingest.files,
    maxFiles: maxCoreFiles,
    tokenBudget: prelimCoreBudget,
    analysisRoot: ingest.analysisRoot,
    includeCorridors: false,
  });

  // Repository-relative analysis subpath ("" when analyzing the repo root)
  const analysisSubpath = relative(ingest.repoRoot, ingest.analysisRoot)
    .split(sep)
    .join("/");

  const mined = ingest.isGitRepo
    ? mineGitHistory({
        repoRoot: ingest.repoRoot,
        // Scan the deepened metadata history when ingest provided it.
        gitDepth,
        maxCommits,
        tokenBudget: budgets.commits,
        coreFilePaths: prelimCore.coreFilePaths,
        fileComplexity: prelimCore.fileComplexity,
        subpath: analysisSubpath || undefined,
      })
    : null;
  const commits = mined?.commits ?? [];
  const commitsTokens = commits.reduce((sum, c) => sum + c.tokenCount, 0);

  const tests = huntEdgeCaseTests({
    files: ingest.files,
    coreFilePaths: prelimCore.coreFilePaths,
    maxFiles: maxTestFiles,
    tokenBudget: budgets.tests,
  });
  const testsTokens = tests.reduce((sum, t) => sum + t.tokenCount, 0);

  // Unused tokens from Buckets B/C/D roll over into Bucket A
  const finalCoreBudget = budgets.total - commitsTokens - testsTokens - docsTokens - invariantsTokens;
  const core =
    finalCoreBudget > prelimCoreBudget || params.includeCorridors
      ? await extractCoreArchitectureFiles({
          files: ingest.files,
          maxFiles: maxCoreFiles,
          tokenBudget: finalCoreBudget,
          analysisRoot: ingest.analysisRoot,
          includeCorridors: params.includeCorridors ?? false,
        })
      : prelimCore;

  const allFiles = [...core.selected, ...tests, ...docs];
  // Corridor tokens already came out of the core selection budget; they
  // are counted here so the bundle total stays honest against the cap.
  const totalTokens =
    allFiles.reduce((sum, f) => sum + f.tokenCount, 0) + commitsTokens + invariantsTokens + core.corridorTokens;

  // The skeleton is prompt-side navigation for drill-down fetches; its tokens
  // are accounted on the drill-down calls, not against the signal budgets.
  const skeleton = params.includeSkeleton
    ? buildRepoSkeleton(ingest.files, {
        priorityScores: new Map(core.selected.map((f) => [f.path, f.score])),
      })
    : undefined;

  // Battle scars ride the bundle as compiler evidence; they are not miner
  // input, so they do not consume signal token budgets.
  const graveyard = params.includeInvariants && ingest.isGitRepo
    ? mineBattleScars({
        repoRoot: ingest.repoRoot,
        gitDepth,
        coreFilePaths: prelimCore.coreFilePaths,
        subpath: analysisSubpath || undefined,
      })
    : null;

  return {
    profile: ingest.profile,
    totalTokens,
    files: allFiles,
    commits,
    ...(invariants ? { invariants } : {}),
    ...(core.corridors.length > 0 ? { corridors: core.corridors } : {}),
    ...(skeleton ? { skeleton } : {}),
    ...(mined ? { gitHistory: mined.history } : {}),
    ...(graveyard && graveyard.scars.length > 0 ? { battleScars: graveyard.scars } : {}),
    ...(graveyard ? { graveyardScannedDepth: graveyard.scannedDepth } : {}),
  };
}
