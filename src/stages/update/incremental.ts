import { collectKeptNoveltyAudits, collectPatternEvolutionEntries } from "../../schemas/report";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { listWorktreeChanges, withoutGeneratedOutput } from "../../core/git-worktree";
import { callStructuredLlm } from "../../core/llm";
import { extractMarkdownSection } from "../../core/markdown";
import { repositoryScope, repositorySourceKey } from "../../core/repo-identity";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { countTokens, formatNumberedLines, truncateToTokens } from "../../core/tokens";
import { CandidatePatternSchema, EvidenceCitationSchema, type CandidatePattern } from "../../schemas/pattern";
import { hasLegacyNoveltySkipHeading, readNoveltyScores, removeUnreliableLegacyScores, skippedNoveltyAudit, type VerifiedPattern } from "../../schemas/novelty";
import type { RepoProfile } from "../../schemas/repo-profile";
import { DistillReportSchema, type DistillReport, type DroppedPatternLog, type UpdateHistoryEntry } from "../../schemas/report";
import { groundCandidatePatterns } from "../03-miner/grounder";
import { collectPatternEvolution } from "../02-signals/git-evolution";
import { runNoveltyGate } from "../04-novelty/judge";
import { renderPatternFile } from "../05-compiler/render-pattern";
import { generateGuards, guardInputFromPattern, languageForPath, toGuardsReport, writeGuards, type GuardSourceFile } from "../05-compiler/guards";
import { renderSkillIndex } from "../05-compiler/render-skill";

const DELTA_TOKEN_CAP = 30_000;

export const IncrementalPromotionSchema = z.object({
  patternId: z.string().min(1),
  reason: z.string().min(1),
  updatedCitation: z
    .object({
      filePath: z.string().min(1),
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive(),
      verbatimSnippet: z.string().min(20).max(2500),
    })
    .optional(),
});

export const IncrementalDeprecationSchema = z.object({
  patternId: z.string().min(1),
  reason: z.string().min(1),
  replacementPattern: CandidatePatternSchema.optional(),
});

export const IncrementalUpdateOutputSchema = z.object({
  promotions: z.array(IncrementalPromotionSchema).default([]),
  deprecations: z.array(IncrementalDeprecationSchema).default([]),
  additions: z.array(CandidatePatternSchema).default([]),
});

export type IncrementalUpdateOutput = z.infer<typeof IncrementalUpdateOutputSchema>;

const NON_SOURCE_EXTS = new Set([
  ".md",
  ".mdx",
  ".txt",
  ".rst",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".ico",
  ".lock",
  ".json",
  ".yaml",
  ".yml",
]);

const NON_SOURCE_FILES = new Set([
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "LICENSE",
  "CHANGELOG.md",
  ".gitignore",
  ".editorconfig",
]);

/** Manifests and compiler configs change runtime/build behavior, so they count as source despite their extension. */
function isSemanticConfigFile(base: string): boolean {
  return base === "package.json" || /^tsconfig(\..+)?\.json$/.test(base);
}

/** Returns true if a changed path is docs, CI, lockfile, or non-source asset. */
export function isNonSourceDeltaFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  const base = basename(norm);
  if (NON_SOURCE_FILES.has(base)) return true;
  if (isSemanticConfigFile(base)) return false;
  if (
    norm.startsWith(".github/") ||
    norm.startsWith("docs/") ||
    norm === ".gitlab-ci.yml" ||
    /^changelog/i.test(base) ||
    /^readme/i.test(base)
  ) {
    return true;
  }
  const ext = extname(base).toLowerCase();
  return NON_SOURCE_EXTS.has(ext);
}

function runGitSync(
  args: string[],
  cwd: string,
  opts?: { trim?: boolean },
): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" },
  });
  const stdout = new TextDecoder().decode(proc.stdout);
  return {
    ok: proc.exitCode === 0,
    // trim:false preserves NUL-delimited records and literal leading/trailing whitespace in paths.
    stdout: opts?.trim === false ? stdout : stdout.trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

export interface GitDeltaSummary {
  /** False when the git range commands failed (e.g. baseline commit pruned in a shallow clone); changedFiles is then meaningless. */
  deltaOk: boolean;
  gitLog: string;
  diffStat: string;
  changedFiles: string[];
  changedSourceFiles: string[];
  worktreeDirtyFiles: string[];
  boundedDelta: string;
  deltaTokens: number;
}

/** Computes git log, changed source files, and a <=30k-token bounded delta since fromSha. */
export function computeGitDelta(repoRoot: string, fromSha: string, toSha = "HEAD", analysisRoot = repoRoot): GitDeltaSummary {
  const scope = repositoryScope(relative(repoRoot, analysisRoot));
  if (scope === undefined) throw new Error("Analysis scope is outside the repository.");
  const scopeArgs = scope === "." ? [] : ["--", scope];
  const gitRange = `${fromSha}..${toSha}`;
  const logRes = runGitSync(["--literal-pathspecs", "log", "--oneline", gitRange, ...scopeArgs], repoRoot);
  const statRes = runGitSync(["--literal-pathspecs", "diff", "--no-ext-diff", "--stat", gitRange, ...scopeArgs], repoRoot);
  const namesRes = runGitSync(["--literal-pathspecs", "diff", "--no-ext-diff", "--name-only", "-z", gitRange, ...scopeArgs], repoRoot, { trim: false });

  const files = namesRes.ok && namesRes.stdout
    ? namesRes.stdout.split("\0").filter(Boolean).map((repoPath) => ({ repoPath, analysisPath: relative(analysisRoot, resolve(repoRoot, repoPath)) }))
      .filter(({ analysisPath }) => repositoryScope(analysisPath) !== undefined)
    : [];
  const changedFiles = files.map(({ analysisPath }) => analysisPath);
  const sourceFiles = files.filter(({ analysisPath }) => !isNonSourceDeltaFile(analysisPath));
  const changedSourceFiles = sourceFiles.map(({ analysisPath }) => analysisPath);

  const chunks: string[] = [];
  if (statRes.ok && statRes.stdout) chunks.push("## Diff Stat\n" + statRes.stdout);
  const worktreeDirtyFiles: string[] = [];
  const physicalRepo = realpathSync(repoRoot);
  const physicalRoot = realpathSync(analysisRoot);
  const repoPrefix = physicalRepo.endsWith(sep) ? physicalRepo : physicalRepo + sep;
  if (physicalRoot !== physicalRepo && !physicalRoot.startsWith(repoPrefix)) {
    throw new Error("The analysis subpath resolves outside the repository.");
  }
  const rootPrefix = physicalRoot.endsWith(sep) ? physicalRoot : physicalRoot + sep;
  const worktreeChanges = listWorktreeChanges(repoRoot, analysisRoot);
  const dirty = new Set(worktreeChanges ?? []);

  for (const { repoPath, analysisPath } of sourceFiles) {
    const diffRes = runGitSync(["--literal-pathspecs", "diff", "--no-ext-diff", gitRange, "--", repoPath], repoRoot);
    if (diffRes.ok && diffRes.stdout) {
      chunks.push(`\n### Diff: ${analysisPath}\n\`\`\`diff\n${diffRes.stdout}\n\`\`\``);
    }
    try {
      const physicalFile = realpathSync(join(analysisRoot, analysisPath));
      if (!physicalFile.startsWith(rootPrefix) || !statSync(physicalFile).isFile()) continue;
      const content = readFileSync(physicalFile, "utf8");
      if (dirty.has(analysisPath)) worktreeDirtyFiles.push(analysisPath);
      const note = worktreeChanges === undefined ? " (live worktree state unavailable)" :
        dirty.has(analysisPath) ? " (includes uncommitted changes)" : " (live worktree)";
      chunks.push(`\n### Current Source (${analysisPath})${note}\n${formatNumberedLines(content)}`);
    } catch {
      // Deleted, unreadable, or non-regular files do not contribute live excerpts.
    }
  }

  const { text: boundedDelta } = truncateToTokens(chunks.join("\n"), DELTA_TOKEN_CAP);
  return {
    deltaOk: logRes.ok && statRes.ok && namesRes.ok,
    gitLog: logRes.ok ? logRes.stdout : "",
    diffStat: statRes.ok ? statRes.stdout : "",
    changedFiles,
    changedSourceFiles,
    worktreeDirtyFiles,
    boundedDelta,
    deltaTokens: countTokens(boundedDelta),
  };
}

export interface ExistingPatternRecord {
  filename: string;
  patternId: string;
  title: string;
  maturityTag: "production_proven" | "experimental_technique";
  citedFiles: string[];
  rawMarkdown: string;
  verifiedPattern: VerifiedPattern;
}

function loadPriorSkillMetadata(skillDir: string, report: DistillReport): {
  operatingConstraints: string[];
  rulesById: Map<string, string>;
  legacyRulesByTitle: Map<string, string>;
  legacyNoveltySkipped: boolean;
} {
  const indexPath = join(skillDir, "SKILL.md");
  const index = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "";
  const context = /^- \*\*Operating Context\*\*:[ \t]*(.+)$/m.exec(index)?.[1]?.trim();
  const legacyRulesByTitle = new Map<string, string>();
  const repeatedTitles = new Set<string>();
  const quickRules = extractMarkdownSection(index, "Quick Transferable Rules");
  for (const [, title, rule] of quickRules.matchAll(/^- \*\*(.+?)\*\*:[ \t]*(.+)$/gm)) {
    if (!title || !rule) continue;
    if (legacyRulesByTitle.has(title)) repeatedTitles.add(title);
    legacyRulesByTitle.set(title, rule);
  }
  for (const title of repeatedTitles) legacyRulesByTitle.delete(title);
  return {
    operatingConstraints: report.operatingConstraints ?? (context ? [context] : []),
    rulesById: new Map(report.transferableRules?.map(({ patternId, rule }) => [patternId, rule])),
    legacyRulesByTitle,
    legacyNoveltySkipped: report.noveltyGateSkipped === undefined && hasLegacyNoveltySkipHeading(index),
  };
}

function loadExistingPatterns(
  patternsDir: string,
  groundingMode: DistillReport["groundingMode"],
  prior?: ReturnType<typeof loadPriorSkillMetadata>,
): ExistingPatternRecord[] {
  if (!existsSync(patternsDir)) return [];
  const files = readdirSync(patternsDir).filter((f) => f.endsWith(".md")).sort();
  const records: ExistingPatternRecord[] = [];

  for (const filename of files) {
    const rawMarkdown = readFileSync(join(patternsDir, filename), "utf8");
    if (rawMarkdown.split(/^## /m, 1)[0]?.includes("- **Evidence Class**: `test`")) {
      throw new Error("Incremental update does not yet preserve test-derived evidence. Run a full distillation instead.");
    }
    const patternId = basename(filename, ".md").replace(/^\d+-/, "");
    const title = rawMarkdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? patternId;
    const categoryRaw = rawMarkdown.match(/^-\s+\*\*Category\*\*:\s+`([^`]+)`/m)?.[1] ?? "architecture";
    const maturityRaw = rawMarkdown.match(/^-\s+\*\*Maturity\*\*:\s+`([^`]+)`/m)?.[1];
    const maturityTag = maturityRaw === "experimental_technique" ? "experimental_technique" : "production_proven";
    const evidenceRaw = rawMarkdown.match(/^-\s+\*\*Evidence\*\*:\s+`([^`]+)`/m)?.[1];
    const evidenceStatus = evidenceRaw === "inferred_from_code" ? "inferred_from_code" : "seen_explicit";
    const scores = prior?.legacyNoveltySkipped ? undefined : readNoveltyScores(rawMarkdown);

    const section = (h: string) => extractMarkdownSection(rawMarkdown, h);
    const unverifiedEvidence = section("Unverified Source Evidence");
    const evidence = unverifiedEvidence || section("Verified Source Evidence");
    const citedFiles: string[] = [];
    const citations: CandidatePattern["citations"] = [];
    const citRe = /\*\*`([^`]+)`\s+\(Lines\s+(\d+)[–-](\d+)\)\*\*(?:\s+·\s+Commit\s+`([^`]+)`)?[^\n]*\n(`{3,})([^\n]*)\n([\s\S]*?)\n\5[ \t]*(?=\n|$)/g;
    for (const m of evidence.matchAll(citRe)) {
      const fp = m[1]?.trim();
      if (!fp) continue;
      citedFiles.push(fp);
      const cit: CandidatePattern["citations"][number] = {
        filePath: fp,
        startLine: Number(m[2]),
        endLine: Number(m[3]),
        verbatimSnippet: m[7] ?? "",
      };
      const sha = m[4]?.trim();
      if (sha) cit.commitSha = sha;
      const parsed = EvidenceCitationSchema.safeParse(cit);
      if (!parsed.success || cit.endLine < cit.startLine) {
        throw new Error(`Existing pattern "${filename}" has malformed source evidence; repair it before updating.`);
      }
      citations.push(parsed.data);
    }

    if (citations.length === 0) {
      throw new Error(`Existing pattern "${filename}" has no parseable source evidence; repair it before updating.`);
    }
    const bullets = (s: string) =>
      s.split("\n").map((l) => l.trim()).filter((l) => /^[*|-]\s+/.test(l)).map((l) => l.replace(/^[*|-]\s+/, "").trim());

    const repoApproach = section("Repository Pattern") || title;
    const vp: VerifiedPattern = {
      pattern: {
        id: patternId,
        title,
        // SAFETY: categoryRaw is parsed from the compiled pattern markdown Category field.
        category: categoryRaw as CandidatePattern["category"],
        maturityTag,
        evidenceStatus,
        problemStatement: section("Problem") || title,
        naiveApproach: section("Default Approach (And Why It Breaks)") || "Standard approach.",
        repoApproach,
        transferableRule: prior?.rulesById.get(patternId) ?? (repoApproach.split(/(?<=[.!?])\s+/)[0] || title),
        tradeOffs: bullets(section("Trade-Offs")).length > 0 ? bullets(section("Trade-Offs")) : ["Trade-off noted."],
        whenToApply: bullets(section("When to Apply")).length > 0 ? bullets(section("When to Apply")) : ["When applicable."],
        antiTriggers: bullets(section("Anti-Triggers (Do NOT Apply When)")).length > 0 ? bullets(section("Anti-Triggers (Do NOT Apply When)")) : ["Trivial scripts."],
        citations,
      },
      groundingVerified: groundingMode !== "ungrounded_notes" && !unverifiedEvidence,
      blindBaselineSummary: "Preserved from prior distillation.",
      audit: scores ? {
        status: "evaluated",
        ...scores,
        antiTriggerQuality: "adequate",
        verdict: "keep",
        reasoning: "Scores preserved from the existing audit.",
      } : skippedNoveltyAudit("No reliable previous novelty score is available."),
    };

    records.push({
      filename,
      patternId,
      title,
      maturityTag,
      citedFiles,
      rawMarkdown: prior?.legacyNoveltySkipped ? removeUnreliableLegacyScores(rawMarkdown) : rawMarkdown,
      verifiedPattern: vp,
    });
  }

  if (prior) {
    const titleCounts = new Map<string, number>();
    for (const { title } of records) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    for (const record of records) {
      if (prior.rulesById.has(record.patternId) || titleCounts.get(record.title) !== 1) continue;
      const legacyRule = prior.legacyRulesByTitle.get(record.title);
      if (legacyRule) record.verifiedPattern.pattern.transferableRule = legacyRule;
    }
  }
  return records;
}

/**
 * Rejects model decisions that target unknown patterns, repeat a target, or
 * both promote and deprecate the same pattern. Runs before any file mutation
 * so an invalid decision set leaves files and the stored baseline untouched.
 */
function validateIncrementalDecisions(
  decisions: IncrementalUpdateOutput,
  existing: ExistingPatternRecord[],
): void {
  const existingIds = new Set(existing.map((rec) => rec.patternId));
  const problems: string[] = [];

  const checkTargets = (kind: "promotion" | "deprecation", targets: Array<{ patternId: string }>): void => {
    const seen = new Set<string>();
    for (const { patternId } of targets) {
      if (seen.has(patternId)) {
        problems.push(`duplicate ${kind} decision for pattern "${patternId}"`);
      }
      seen.add(patternId);
      if (!existingIds.has(patternId)) {
        problems.push(`${kind} targets unknown pattern "${patternId}"`);
      }
    }
  };
  checkTargets("promotion", decisions.promotions);
  checkTargets("deprecation", decisions.deprecations);

  const promotionIds = new Set(decisions.promotions.map((p) => p.patternId));
  for (const { patternId } of decisions.deprecations) {
    if (promotionIds.has(patternId)) {
      problems.push(`pattern "${patternId}" is both promoted and deprecated`);
    }
  }

  const firstFileById = new Map<string, string>();
  for (const { patternId, filename } of existing) {
    const first = firstFileById.get(patternId);
    if (first) problems.push(`Duplicate pattern ID "${patternId}" in files "${first}" and "${filename}"`);
    firstFileById.set(patternId, filename);
  }
  const deprecatedIds = new Set(decisions.deprecations.map((d) => d.patternId));
  const occupiedIds = new Set([...existingIds].filter((id) => !deprecatedIds.has(id)));
  for (const candidate of [
    ...decisions.additions,
    ...decisions.deprecations.flatMap((d) => d.replacementPattern ? [d.replacementPattern] : []),
  ]) {
    if (occupiedIds.has(candidate.id)) {
      problems.push(`Duplicate pattern ID "${candidate.id}" in new or surviving patterns`);
    }
    occupiedIds.add(candidate.id);
  }

  if (problems.length > 0) {
    throw new Error(`Invalid incremental update decisions; no changes were applied: ${problems.join("; ")}`);
  }
}

/**
 * Guard verification corpus for incremental updates: every cited file plus
 * its same-directory siblings on current disk (bounded, containment-checked).
 * The full-distill path scans the whole ingest file list instead.
 */
function collectGuardSourceFiles(analysisRoot: string, patterns: CandidatePattern[]): GuardSourceFile[] {
  const root = resolve(analysisRoot);
  const dirs = new Set<string>();
  for (const pattern of patterns) {
    for (const citation of pattern.citations) dirs.add(dirname(citation.filePath));
  }
  const files: GuardSourceFile[] = [];
  for (const dir of dirs) {
    const absDir = resolve(root, dir);
    if (absDir !== root && !absDir.startsWith(root + sep)) continue;
    let entries: string[];
    try {
      entries = readdirSync(absDir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (files.length >= 300) return files;
      const language = languageForPath(entry);
      if (!language) continue;
      const absPath = join(absDir, entry);
      const stat = statSync(absPath, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 512 * 1024) continue;
      files.push({
        relPath: relative(root, absPath).split(sep).join("/"),
        language,
        content: readFileSync(absPath, "utf8"),
      });
    }
  }
  return files;
}

/**
 * Applies incremental update decisions (promote, deprecate, add, unchanged) to
 * an existing skill directory, enforcing grounding and Novelty Gate on new additions.
 */
export async function applyIncrementalDecisions(params: {
  outSkillDir: string;
  report: DistillReport;
  fromSha: string;
  toSha: string;
  analysisRoot: string;
  /** Repository root for git evolution evidence; omitted when history is unavailable. */
  repoRoot?: string | undefined;
  decisions: IncrementalUpdateOutput;
  modelId?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  judgeModelId: string;
  judgeReasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  minNovelty: number;
  skipNovelty: boolean;
  thoroughNovelty?: boolean | undefined;
  skipBreakageProof?: boolean | undefined;
  noGuards?: boolean | undefined;
  llmCall?: typeof callStructuredLlm | undefined;
}): Promise<{
  promoted: number;
  added: number;
  deprecated: number;
  report: DistillReport;
}> {
  const patternsDir = join(params.outSkillDir, "references", "patterns");

  const prior = loadPriorSkillMetadata(params.outSkillDir, params.report);
  const existing = loadExistingPatterns(patternsDir, params.report.groundingMode, prior);
  validateIncrementalDecisions(params.decisions, existing);
  mkdirSync(patternsDir, { recursive: true });

  const promoMap = new Map(params.decisions.promotions.map((p) => [p.patternId, p]));
  const depMap = new Map(params.decisions.deprecations.map((d) => [d.patternId, d]));

  let promoted = 0;
  let deprecated = 0;
  let added = 0;

  const finalPatterns: Array<{ vp: VerifiedPattern; preservedMarkdown?: string }> = [];
  const replacementCandidates: CandidatePattern[] = [];
  const updateDropped: DroppedPatternLog[] = [];
  let failedCandidates = 0;

  for (const rec of existing) {
    const dep = depMap.get(rec.patternId);
    if (dep) {
      deprecated += 1;
      if (dep.replacementPattern) {
        replacementCandidates.push(dep.replacementPattern);
      }
      continue;
    }

    const promo = promoMap.get(rec.patternId);
    if (promo) {
      let updatedCitation: CandidatePattern["citations"][number] | undefined;
      if (promo.updatedCitation) {
        const { filePath, startLine, endLine, verbatimSnippet } = promo.updatedCitation;
        const probe = { ...rec.verifiedPattern.pattern, citations: [{ filePath, startLine, endLine, verbatimSnippet }] };
        const grounded = groundCandidatePatterns([probe], params.analysisRoot);
        updatedCitation = grounded.groundedPatterns[0]?.citations[0];
        if (!updatedCitation) {
          updateDropped.push({
            patternId: rec.patternId,
            title: rec.title,
            stage: "grounder",
            reason: `Promotion rejected: updated citation failed grounding (${grounded.dropped[0]?.reason ?? "no valid citations"})`,
          });
          finalPatterns.push({ vp: rec.verifiedPattern, preservedMarkdown: rec.rawMarkdown });
          continue;
        }
      }
      const updatedVp: VerifiedPattern = {
        ...rec.verifiedPattern,
        pattern: {
          ...rec.verifiedPattern.pattern,
          maturityTag: "production_proven",
          citations: updatedCitation
            ? [updatedCitation, ...rec.verifiedPattern.pattern.citations.slice(1)]
            : rec.verifiedPattern.pattern.citations,
        },
      };
      promoted += 1;
      finalPatterns.push({ vp: updatedVp });
      continue;
    }

    // Unchanged: preserve verbatim markdown without rewriting
    finalPatterns.push({ vp: rec.verifiedPattern, preservedMarkdown: rec.rawMarkdown });
  }

  let breakageProofSkipped = true;
  const allNewCandidates = [...params.decisions.additions, ...replacementCandidates];
  if (allNewCandidates.length > 0) {
    const grounded = groundCandidatePatterns(allNewCandidates.map((pattern) => ({ ...pattern, evidenceClass: "source" as const })), params.analysisRoot);
    failedCandidates = grounded.groundingFailures;
    updateDropped.push(...grounded.dropped);
    let verifiedAdditions: VerifiedPattern[] = [];

    const evolutionByPatternId = params.repoRoot
      ? collectPatternEvolution({
          patterns: grounded.groundedPatterns,
          repoRoot: params.repoRoot,
          analysisRoot: params.analysisRoot,
          revision: params.toSha,
        })
      : undefined;

    if (params.skipNovelty) {
      verifiedAdditions = grounded.groundedPatterns.map((p) => {
        const evolution = evolutionByPatternId?.get(p.id);
        return {
          pattern: p,
          groundingVerified: true,
          blindBaselineSummary: "Skipped via --skip-novelty",
          audit: skippedNoveltyAudit(),
          ...(evolution ? { evolution } : {}),
        };
      });
    } else if (grounded.groundedPatterns.length > 0) {
      const novelty = await runNoveltyGate({
        patterns: grounded.groundedPatterns,
        primaryLanguage: params.report.profile.primaryLanguage,
        judgeModelId: params.judgeModelId,
        judgeReasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        budget: params.budget,
        minNovelty: params.minNovelty,
        groundingVerified: true,
        thorough: params.thoroughNovelty,
        evolutionByPatternId,
        operatingConstraints: prior.operatingConstraints,
        // Update runs have no signal bundle; corroboration stays unverified/none.
        edgeCaseTests: [],
        skipBreakageProof: params.skipBreakageProof,
      });
      breakageProofSkipped = novelty.breakageProofSkipped;
      verifiedAdditions = novelty.kept;
      updateDropped.push(...novelty.dropped);
    }

    for (const vp of verifiedAdditions) {
      added += 1;
      finalPatterns.push({ vp });
    }
  }

  // Finish novelty, grounding, and rendering before changing any existing pattern.
  const stagedPatterns = finalPatterns.map((item, idx) => ({
    filename: `${String(idx + 1).padStart(2, "0")}-${item.vp.pattern.id}.md`,
    markdown: item.preservedMarkdown ?? renderPatternFile(item.vp, params.report.profile.primaryLanguage).markdown,
  }));
  const writtenFilenames = new Set(stagedPatterns.map((item) => item.filename));

  // Guards verify against the cited files and their same-directory siblings
  // on current disk; generation is LLM work, so it also finishes before writes.
  const guards = params.noGuards
    ? undefined
    : await generateGuards({
        patterns: finalPatterns.map(({ vp }) => guardInputFromPattern(vp.pattern, params.report.profile.primaryLanguage)),
        sourceFiles: collectGuardSourceFiles(params.analysisRoot, finalPatterns.map(({ vp }) => vp.pattern)),
        modelId: params.modelId ?? params.judgeModelId,
        reasoningEffort: params.reasoningEffort,
        codexPath: params.codexPath,
        budget: params.budget,
        llmCall: params.llmCall,
      });

  const updatedProfile: RepoProfile = {
    ...params.report.profile,
    commitSha: params.toSha,
    analyzedAt: new Date().toISOString(),
  };

  const noveltyGateSkipped = finalPatterns.some(({ vp }) => vp.audit.status === "skipped");
  const { markdown: skillMd, tokenCount: skillIndexTokens } = renderSkillIndex({
    profile: updatedProfile,
    operatingConstraints: prior.operatingConstraints,
    patterns: finalPatterns.map((f) => f.vp),
    unverified: noveltyGateSkipped,
    groundingMode: params.report.groundingMode ?? "verified_disk",
    semanticGroundingSkipped: true,
  });


  const historyEntry: UpdateHistoryEntry = {
    fromSha: params.fromSha,
    toSha: params.toSha,
    promoted,
    added,
    deprecated,
    costUsd: Number(params.budget.getTotalCostUsd().toFixed(6)),
    updatedAt: new Date().toISOString(),
  };

  const { keptNoveltyAudits: _previousReceipts, patternEvolution: _previousEvolution, guards: _previousGuards, ...baseReport } = params.report;
  const priorReceiptById = new Map((_previousReceipts ?? []).map((entry) => [entry.patternId, entry]));
  const currentReceipts = finalPatterns.flatMap(({ vp, preservedMarkdown }) => {
    const fresh = collectKeptNoveltyAudits([vp]);
    if (fresh.length > 0 || !preservedMarkdown || vp.audit.status === "skipped") return fresh;
    const priorReceipt = priorReceiptById.get(vp.pattern.id);
    return priorReceipt && priorReceipt.audit.noveltyScore === vp.audit.noveltyScore &&
      priorReceipt.audit.transferabilityScore === vp.audit.transferabilityScore ? [priorReceipt] : [];
  });
  const priorEvolutionById = new Map((_previousEvolution ?? []).map((entry) => [entry.patternId, entry]));
  const currentEvolution = finalPatterns.flatMap(({ vp, preservedMarkdown }) => {
    const fresh = collectPatternEvolutionEntries([vp]);
    if (fresh.length > 0 || !preservedMarkdown) return fresh;
    const priorEntry = priorEvolutionById.get(vp.pattern.id);
    return priorEntry ? [priorEntry] : [];
  });
  const updatedReport: DistillReport = {
    ...baseReport,
    ...(currentReceipts.length ? { keptNoveltyAudits: currentReceipts } : {}),
    ...(currentEvolution.length ? { patternEvolution: currentEvolution } : {}),
    profile: updatedProfile,
    totalCandidatesExtracted: params.report.totalCandidatesExtracted + allNewCandidates.length,
    groundingFailures: params.report.groundingFailures + failedCandidates,
    patternsDropped: [...params.report.patternsDropped, ...updateDropped],
    operatingConstraints: prior.operatingConstraints,
    transferableRules: finalPatterns.map(({ vp }) => ({ patternId: vp.pattern.id, rule: vp.pattern.transferableRule })),
    patternsKept: finalPatterns.length,
    ...(guards ? { guards: toGuardsReport(guards) } : {}),
    noveltyGateSkipped,
    semanticGroundingSkipped: true,
    breakageProofSkipped,
    costs: [...params.report.costs, ...params.budget.getEntries()],
    totalCostUsd: Number((params.report.totalCostUsd + params.budget.getTotalCostUsd()).toFixed(6)),
    skillIndexTokens,
    updateHistory: [...(params.report.updateHistory ?? []), historyEntry],
  };

  for (const { filename, markdown } of stagedPatterns) {
    writeFileSync(join(patternsDir, filename), markdown);
  }
  writeGuards(params.outSkillDir, guards?.shipped ?? []);
  writeFileSync(join(params.outSkillDir, "SKILL.md"), skillMd);
  writeFileSync(join(params.outSkillDir, "distill-report.json"), JSON.stringify(updatedReport, null, 2));
  // Remove obsolete names only after the replacement patterns and metadata exist.
  for (const { filename } of existing) {
    if (!writtenFilenames.has(filename)) rmSync(join(patternsDir, filename), { force: true });
  }
  return { promoted, added, deprecated, report: updatedReport };
}

export type IncrementalRunOutcome =
  | { status: "fallback_to_full" | "baseline_mismatch" | "unsafe_worktree"; reason: string }
  | { status: "up_to_date"; headSha: string }
  | { status: "docs_only"; fromSha: string; toSha: string; report: DistillReport }
  | { status: "updated"; fromSha: string; toSha: string; promoted: number; added: number; deprecated: number; report: DistillReport };

export async function runIncrementalUpdate(params: {
  repoRoot: string;
  analysisRoot: string;
  outDir: string;
  skillSlug: string;
  headSha: string | null;
  source: string;
  modelId: string;
  judgeModelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  judgeReasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  minNovelty: number;
  skipNovelty: boolean;
  thoroughNovelty?: boolean | undefined;
  skipBreakageProof?: boolean | undefined;
  noGuards?: boolean | undefined;
}): Promise<IncrementalRunOutcome> {
  const outSkillDir = resolve(params.outDir, params.skillSlug);
  const reportPath = join(outSkillDir, "distill-report.json");

  if (!existsSync(reportPath)) {
    return { status: "fallback_to_full", reason: `No existing report at ${reportPath}` };
  }

  const reportText = readFileSync(reportPath, "utf8");
  let decoded: unknown;
  try {
    decoded = JSON.parse(reportText);
  } catch {
    return {
      status: "fallback_to_full",
      reason: `Existing report at ${reportPath} is not valid JSON (malformed or truncated)`,
    };
  }

  const parsed = DistillReportSchema.safeParse(decoded);
  if (!parsed.success || !parsed.data.profile.commitSha) {
    return { status: "fallback_to_full", reason: "Existing report missing valid lastCommitSha" };
  }

  const priorReport = parsed.data;
  const currentKey = repositorySourceKey(params.source, params.repoRoot);
  const priorKey = priorReport.profile.sourceKey ?? repositorySourceKey(priorReport.profile.source);
  const currentScope = repositoryScope(relative(params.repoRoot, params.analysisRoot));
  const priorScope = repositoryScope(priorReport.profile.subpath);
  if (!priorKey || !currentKey || priorKey !== currentKey || !currentScope || priorScope !== currentScope) {
    return {
      status: "baseline_mismatch",
      reason: "The existing skill belongs to a different or unconfirmed source or subpath. No files changed. Use a different --name or output directory for a full run.",
    };
  }
  const scopedChanges = withoutGeneratedOutput(
    listWorktreeChanges(params.repoRoot, params.analysisRoot), params.analysisRoot, outSkillDir,
  );
  if (scopedChanges === undefined || scopedChanges.length > 0 || priorReport.profile.worktreeDirty || priorReport.profile.worktreeStatus === "unknown") {
    return {
      status: "unsafe_worktree",
      reason: "Incremental update needs a clean, verifiable worktree and baseline. No files changed. Commit local changes or use a separate full-distillation output.",
    };
  }
  const fromSha = priorReport.profile.commitSha!;
  const toSha = params.headSha;
  if (!toSha) {
    return { status: "fallback_to_full", reason: "Target repository has no git HEAD commit SHA" };
  }

  if (toSha === fromSha) {
    return { status: "up_to_date", headSha: toSha };
  }

  const delta = computeGitDelta(params.repoRoot, fromSha, toSha, params.analysisRoot);
  if (!delta.deltaOk) {
    return {
      status: "fallback_to_full",
      reason: `Git delta ${fromSha.slice(0, 8)}..${toSha.slice(0, 8)} could not be computed (baseline commit unavailable, e.g. shallow clone); stored baseline left unchanged`,
    };
  }
  if (delta.changedSourceFiles.length === 0) {
    const historyEntry: UpdateHistoryEntry = {
      fromSha,
      toSha,
      promoted: 0,
      added: 0,
      deprecated: 0,
      costUsd: 0,
      updatedAt: new Date().toISOString(),
    };
    const updatedReport: DistillReport = {
      ...priorReport,
      profile: {
        ...priorReport.profile,
        commitSha: toSha,
        sourceKey: currentKey,
        worktreeStatus: "clean",
        worktreeDirty: false,
        dirtyFiles: [],
        analyzedAt: new Date().toISOString(),
      },
      updateHistory: [...(priorReport.updateHistory ?? []), historyEntry],
    };
    writeFileSync(reportPath, JSON.stringify(updatedReport, null, 2));
    return { status: "docs_only", fromSha, toSha, report: updatedReport };
  }

  const existingPatterns = loadExistingPatterns(join(outSkillDir, "references", "patterns"), priorReport.groundingMode);
  const compactExisting = existingPatterns.map((p) => ({
    patternId: p.patternId,
    title: p.title,
    maturityTag: p.maturityTag,
    citedFiles: p.citedFiles,
  }));

  const template = loadPromptTemplate("incremental-updater.md");
  const prompt = renderTemplate(template, {
    skillSlug: params.skillSlug,
    repoName: priorReport.profile.repoName,
    fromSha: fromSha.slice(0, 8),
    toSha: toSha.slice(0, 8),
    existingPatternsJson: JSON.stringify(compactExisting, null, 2),
    gitLog: delta.gitLog || "(no commit log)",
    boundedDelta: delta.boundedDelta || "(empty diff)",
  });

  const { object: decisions } = await callStructuredLlm({
    stage: "incremental_updater",
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    codexPath: params.codexPath,
    prompt,
    schema: IncrementalUpdateOutputSchema,
    maxOutputTokens: 6144,
    budget: params.budget,
  });

  const applied = await applyIncrementalDecisions({
    outSkillDir,
    report: { ...priorReport, profile: { ...priorReport.profile, sourceKey: currentKey, worktreeStatus: "clean", worktreeDirty: false, dirtyFiles: [] } },
    fromSha,
    toSha,
    analysisRoot: params.analysisRoot,
    repoRoot: params.repoRoot,
    decisions,
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    judgeModelId: params.judgeModelId,
    judgeReasoningEffort: params.judgeReasoningEffort,
    codexPath: params.codexPath,
    budget: params.budget,
    minNovelty: params.minNovelty,
    skipNovelty: params.skipNovelty,
    thoroughNovelty: params.thoroughNovelty,
    skipBreakageProof: params.skipBreakageProof,
    noGuards: params.noGuards,
  });

  return {
    status: "updated",
    fromSha,
    toSha,
    ...applied,
  };
}
