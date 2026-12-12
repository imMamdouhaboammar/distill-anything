import { hasLegacyNoveltySkipHeading, readNoveltyScores } from "../../schemas/novelty";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { collectOwnerMentions, extractGitHubRepo } from "../../core/attribution";
import { extractMarkdownSection } from "../../core/markdown";
import { fenceForSnippet } from "../../core/fences";
import { countTokens } from "../../core/tokens";
import {
  LoadedSkillPatternSchema,
  MergeSynthesisOutputSchema,
  type LoadedCitation,
  type LoadedSkill,
  type LoadedSkillPattern,
  type MergedPatternPlan,
  type MergeSynthesisOutput,
  type SnippetRef,
} from "../../schemas/merge";
import {
  DistillReportSchema,
  type DistillReport,
  type DroppedPatternLog,
  type GroundingMode,
  type MergeTensionReport,
} from "../../schemas/report";
import {
  detectMergeTensions,
  renderConstraintDecisionMatrix,
  toMergeTensionReport,
  type MatrixPatternView,
  type ValidatedMergeTension,
} from "./tensions";
import { PatternCategorySchema, MaturityTagSchema, findDuplicatePatternIds } from "../../schemas/pattern";
import type { RepoProfile } from "../../schemas/repo-profile";
import type { RoutingIndex } from "../../schemas/routing";
import {
  buildRoutingIndex,
  formatAntiTriggerSummary,
  selectAntiTriggerEntries,
  type RouteAwayPatternInput,
} from "../05-compiler/route-away";

const SKILL_INDEX_HARD_CAP = 1200;
const PATTERN_HARD_CAP = 900;

export class MergeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeInputError";
  }
}

/** Merged output is disk-verified only when every input is; one ungrounded input taints the merge. */
export function resolveMergedGroundingMode(loadedSkills: LoadedSkill[]): GroundingMode {
  return loadedSkills.some((s) => s.report.groundingMode === "ungrounded_notes")
    ? "ungrounded_notes"
    : "verified_disk";
}

export class MergeNoGroundedPatternsError extends Error {
  readonly droppedPatterns: DroppedPatternLog[];

  constructor(droppedPatterns: DroppedPatternLog[]) {
    const summary = droppedPatterns.map((d) => `${d.patternId} (${d.reason})`).join("; ");
    super(
      `Merge produced zero grounded patterns: every candidate plan was dropped. Dropped: ${summary || "none recorded"}.`,
    );
    this.name = "MergeNoGroundedPatternsError";
    this.droppedPatterns = droppedPatterns;
  }
}

function isSkillDir(dir: string): boolean {
  return (
    existsSync(join(dir, "distill-report.json")) &&
    existsSync(join(dir, "references", "patterns"))
  );
}

/**
 * Discovers >= 2 valid distilled skill directories from either explicit paths
 * or a single parent directory containing multiple distilled skill subdirectories.
 */
export function discoverSkillDirs(inputs: string[]): string[] {
  const discovered: string[] = [];
  const seen = new Set<string>();

  for (const raw of inputs) {
    const abs = resolve(raw);
    if (!existsSync(abs)) {
      throw new MergeInputError(`Skill directory does not exist: ${raw}`);
    }

    if (isSkillDir(abs)) {
      if (!seen.has(abs)) {
        seen.add(abs);
        discovered.push(abs);
      }
      continue;
    }

    // Check if it is a parent directory containing multiple distilled skills
    const entries = readdirSync(abs, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    let foundChild = false;
    for (const entry of entries) {
      const child = join(abs, entry.name);
      if (isSkillDir(child)) {
        foundChild = true;
        if (!seen.has(child)) {
          seen.add(child);
          discovered.push(child);
        }
      }
    }

    if (!foundChild) {
      throw new MergeInputError(
        `Directory "${raw}" is neither a distilled skill (missing distill-report.json + references/patterns/) nor a parent containing distilled skills.`,
      );
    }
  }

  if (discovered.length < 2) {
    throw new MergeInputError(
      `At least 2 valid distilled skill directories are required for merge (found ${discovered.length}).`,
    );
  }

  return discovered;
}

function extractSection(md: string, heading: string): string {
  return extractMarkdownSection(md, heading);
}

function extractBullets(sectionText: string): string[] {
  return sectionText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[*|-]\s+/.test(l))
    .map((l) => l.replace(/^[*|-]\s+/, "").trim())
    .filter(Boolean);
}

function extractTransferableRulesFromSkillMd(skillDir: string): Map<string, string> {
  const rules = new Map<string, string>();
  const skillMdPath = join(skillDir, "SKILL.md");
  if (!existsSync(skillMdPath)) return rules;
  const raw = readFileSync(skillMdPath, "utf8");
  const ruleRe = /^-\s+\*\*(.+?)\*\*:\s+(.+)$/gm;
  for (const m of raw.matchAll(ruleRe)) {
    if (m[1] && m[2]) {
      rules.set(m[1].trim(), m[2].trim());
    }
  }
  return rules;
}

/** Parses a references/patterns/*.md file and enforces required provenance fields. */
export function parsePatternMarkdown(
  md: string,
  report: DistillReport,
  filename: string,
  rulesByTitle?: Map<string, string>,
  legacySkipped = false,
): LoadedSkillPattern {
  if (md.split(/^## /m, 1)[0]?.includes("- **Evidence Class**: `test`")) {
    throw new MergeInputError("Merged playbooks do not yet preserve test-derived evidence. Distill the source with --no-test-mining before merging.");
  }
  const titleMatch = md.match(/^#\s+(.+)$/m);
  const title = titleMatch?.[1]?.trim();
  if (!title) {
    throw new MergeInputError(`Pattern file "${filename}" is missing a top-level # Title.`);
  }

  const categoryRaw = md.match(/^-\s+\*\*Category\*\*:\s+`([^`]+)`/m)?.[1];
  const maturityRaw = md.match(/^-\s+\*\*Maturity\*\*:\s+`([^`]+)`/m)?.[1];
  const evidenceRaw = md.match(/^-\s+\*\*Evidence\*\*:\s+`([^`]+)`/m)?.[1];

  const category = PatternCategorySchema.parse(categoryRaw ?? "architecture");
  const maturityTag = MaturityTagSchema.parse(maturityRaw ?? "production_proven");
  const evidenceStatus = evidenceRaw === "inferred_from_code" ? "inferred_from_code" : "seen_explicit";
  const scores = legacySkipped ? undefined : readNoveltyScores(md);

  const problemStatement = extractSection(md, "Problem");
  const naiveApproach = extractSection(md, "Default Approach (And Why It Breaks)");
  const repoApproach = extractSection(md, "Repository Pattern");
  const evidenceSection = report.groundingMode === "ungrounded_notes"
    ? extractSection(md, "Unverified Source Evidence") || extractSection(md, "Verified Source Evidence")
    : extractSection(md, "Verified Source Evidence");
  const tradeOffs = extractBullets(extractSection(md, "Trade-Offs"));
  const whenToApply = extractBullets(extractSection(md, "When to Apply"));
  const antiTriggers = extractBullets(extractSection(md, "Anti-Triggers (Do NOT Apply When)"));

  const citations: LoadedCitation[] = [];
  const citationRe =
    /\*\*`([^`]+)`\s+\(Lines\s+(\d+)[–-](\d+)\)\*\*(?:\s+·\s+Commit\s+`([^`]+)`)?[^\n]*\n(`{3,})([^\n]*)\n([\s\S]*?)\n\5[ \t]*(?=\n|$)/g;

  for (const m of evidenceSection.matchAll(citationRe)) {
    const filePath = m[1]?.trim() ?? "";
    const startLine = Number(m[2]);
    const endLine = Number(m[3]);
    const commitSha = m[4]?.trim() || report.profile.commitSha || undefined;
    const fenceLang = m[6]?.trim() || "text";
    const verbatimSnippet = m[7] ?? "";

    if (!filePath || !Number.isFinite(startLine) || !Number.isFinite(endLine) || !verbatimSnippet) {
      continue;
    }

    const citation: (typeof citations)[number] = {
      filePath,
      startLine,
      endLine,
      verbatimSnippet,
      fenceLang,
    };
    if (commitSha) citation.commitSha = commitSha;
    citations.push(citation);
  }

  const sourceCommitSha = report.profile.commitSha ?? citations[0]?.commitSha ?? "";
  if (!report.profile.source || !sourceCommitSha || citations.length === 0) {
    throw new MergeInputError(
      `Pattern "${filename}" in skill "${report.profile.skillSlug}" lacks required provenance (source, commitSha, filePath, startLine, endLine).`,
    );
  }

  const patternId = basename(filename, ".md").replace(/^\d+-/, "");
  const transferableRule =
    rulesByTitle?.get(title) ??
    (repoApproach.split(/(?<=[.!?])\s+/)[0] || title);

  return LoadedSkillPatternSchema.parse({
    sourceSkillId: report.profile.skillSlug,
    sourceRepoName: report.profile.repoName,
    sourceUrl: report.profile.source,
    sourceCommitSha,
    patternId,
    title,
    category,
    maturityTag,
    evidenceStatus,
    noveltyAuditStatus: scores ? "evaluated" : "skipped",
    noveltyScore: scores?.noveltyScore ?? null,
    transferabilityScore: scores?.transferabilityScore ?? null,
    problemStatement: problemStatement || title,
    naiveApproach: naiveApproach || "Standard ad-hoc implementation.",
    repoApproach: repoApproach || title,
    transferableRule,
    tradeOffs: tradeOffs.length > 0 ? tradeOffs : ["Requires careful adherence to invariants."],
    whenToApply: whenToApply.length > 0 ? whenToApply : ["When implementing similar subsystems."],
    antiTriggers: antiTriggers.length > 0 ? antiTriggers : ["Simple one-off scripts."],
    citations,
  });
}

/** Loads and validates >= 2 distilled skills from disk. */
export function loadDistilledSkills(inputs: string[]): LoadedSkill[] {
  const skillDirs = discoverSkillDirs(inputs);
  const loaded: LoadedSkill[] = [];
  const usedSourceIds = new Set<string>();

  for (const dir of skillDirs) {
    const reportRaw = readFileSync(join(dir, "distill-report.json"), "utf8");
    const reportParsed = DistillReportSchema.safeParse(JSON.parse(reportRaw));
    if (!reportParsed.success) {
      throw new MergeInputError(
        `Invalid distill-report.json in "${dir}": ${reportParsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }

    const report = reportParsed.data;
    if (!report.profile.source) {
      throw new MergeInputError(`Skill "${dir}" is missing profile.source in distill-report.json.`);
    }

    const rulesByTitle = extractTransferableRulesFromSkillMd(dir);
    const indexPath = join(dir, "SKILL.md");
    const legacySkipped = report.noveltyGateSkipped === undefined && existsSync(indexPath) &&
      hasLegacyNoveltySkipHeading(readFileSync(indexPath, "utf8"));
    const patternsDir = join(dir, "references", "patterns");
    const patternFiles = readdirSync(patternsDir)
      .filter((f) => f.endsWith(".md"))
      .sort();

    if (patternFiles.length === 0) {
      throw new MergeInputError(`Skill "${dir}" has no pattern files in references/patterns/.`);
    }

    const parsedPatterns = patternFiles.map((f) =>
      parsePatternMarkdown(readFileSync(join(patternsDir, f), "utf8"), report, f, rulesByTitle, legacySkipped),
    );

    const duplicateIds = findDuplicatePatternIds(parsedPatterns.map((p) => p.patternId));
    if (duplicateIds.length > 0) {
      const firstFileById = new Map<string, string>();
      const collisions: string[] = [];
      parsedPatterns.forEach((p, i) => {
        if (!duplicateIds.includes(p.patternId)) return;
        const first = firstFileById.get(p.patternId);
        if (first) {
          collisions.push(`"${p.patternId}" in files "${first}" and "${patternFiles[i]}"`);
        } else {
          firstFileById.set(p.patternId, patternFiles[i] ?? "");
        }
      });
      throw new MergeInputError(
        `Skill "${report.profile.skillSlug}" in "${dir}" contains duplicate pattern ID(s): ${collisions.join("; ")}. ` +
          "Pattern IDs must be unique within a skill.",
      );
    }

    // Distinct inputs can share a display slug; give each input a unique stable
    // source identity so slug+patternId index keys never collide across inputs.
    // The report's skillSlug stays untouched for display purposes.
    const baseSourceId = report.profile.skillSlug;
    let sourceSkillId = baseSourceId;
    for (let n = 2; usedSourceIds.has(sourceSkillId); n++) {
      sourceSkillId = `${baseSourceId}-${n}`;
    }
    usedSourceIds.add(sourceSkillId);
    const patterns =
      sourceSkillId === baseSourceId
        ? parsedPatterns
        : parsedPatterns.map((p) => ({ ...p, sourceSkillId }));

    loaded.push({ skillDir: dir, report, sourceSkillId, patterns });
  }

  return loaded;
}

export type SourceMaturity = RepoProfile["maturity"];

/**
 * Aggregates per-source maturity into the merged profile's maturity.
 * The classification is preserved when every source agrees and becomes
 * "hybrid" when sources disagree; a boolean claim survives only when every
 * source evidences it; ratios are the mean of the source values. With no
 * sources there is no evidence, so nothing is claimed.
 */
export function aggregateMergedMaturity(sources: SourceMaturity[]): SourceMaturity {
  const first = sources[0];
  if (!first) {
    return {
      classification: "research_prototype",
      hasCiWorkflows: false,
      hasBenchmarks: false,
      hasStrictTyping: false,
      testToSourceRatio: 0,
      experimentalMarkersPerKloc: 0,
    };
  }
  const mean = (pick: (s: SourceMaturity) => number): number =>
    Number((sources.reduce((sum, s) => sum + pick(s), 0) / sources.length).toFixed(2));
  return {
    classification: sources.every((s) => s.classification === first.classification)
      ? first.classification
      : "hybrid",
    hasCiWorkflows: sources.every((s) => s.hasCiWorkflows),
    hasBenchmarks: sources.every((s) => s.hasBenchmarks),
    hasStrictTyping: sources.every((s) => s.hasStrictTyping),
    testToSourceRatio: mean((s) => s.testToSourceRatio),
    experimentalMarkersPerKloc: mean((s) => s.experimentalMarkersPerKloc),
  };
}

export interface ResolvedMergedCitation {
  repoName: string;
  commitSha: string;
  filePath: string;
  startLine: number;
  endLine: number;
  fenceLang: string;
  verbatimSnippet: string;
}

export interface CompiledMergedPattern {
  filename: string;
  plan: MergedPatternPlan;
  citations: ResolvedMergedCitation[];
  conflictBranches: Array<{
    sourceRepo: string;
    whenThisWins: string;
    approach: string;
    citation: ResolvedMergedCitation;
  }>;
  markdown: string;
  tokenCount: number;
}

function resolveSnippetRef(
  ref: SnippetRef,
  patternIndex: Map<string, LoadedSkillPattern>,
): ResolvedMergedCitation | null {
  const srcPattern = patternIndex.get(`${ref.sourceSkillId}::${ref.patternId}`);
  if (!srcPattern) return null;
  // An out-of-range index is an invalid reference: reject it (null) instead of
  // silently substituting a different citation than the one synthesis selected.
  const cit = srcPattern.citations[ref.citationIndex];
  if (!cit) return null;
  return {
    repoName: srcPattern.sourceRepoName,
    commitSha: (cit.commitSha ?? srcPattern.sourceCommitSha).slice(0, 8),
    filePath: cit.filePath,
    startLine: cit.startLine,
    endLine: cit.endLine,
    fenceLang: cit.fenceLang,
    verbatimSnippet: cit.verbatimSnippet,
  };
}

function formatMergedPatternMarkdown(
  plan: MergedPatternPlan,
  citations: ResolvedMergedCitation[],
  conflictBranches: CompiledMergedPattern["conflictBranches"],
  snippetMaxLines?: number,
): string {
  const lines: string[] = [
    `# ${plan.title}`,
    "",
    `- **Category**: \`${plan.category}\``,
    `- **Maturity**: \`${plan.maturityTag}\``,
    `- **Consensus**: \`${plan.consensusCount} repo(s)\``,
    `- **Synthesis Scores**: \`${plan.noveltyScore}/5\` (Transferability: \`${plan.transferabilityScore}/5\`)`,
    "",
    "## Problem",
    plan.problemStatement,
    "",
    "## Default Approach (And Why It Breaks)",
    plan.naiveApproach,
    "",
    "## Canonical Pattern",
    plan.repoApproach,
    "",
  ];

  if (conflictBranches.length > 0) {
    lines.push("## Conflicting Approaches (Conditional Decision Branches)", "");
    for (const branch of conflictBranches) {
      lines.push(
        `### When \`${branch.sourceRepo}\` Wins: ${branch.whenThisWins}`,
        branch.approach,
        "",
      );
    }
  }

  lines.push("## Verified Multi-Repo Source Evidence");
  const allCitations = [
    ...citations,
    ...conflictBranches.map((b) => b.citation),
  ];
  const seenCit = new Set<string>();

  for (const c of allCitations) {
    const key = `${c.repoName}@${c.commitSha}:${c.filePath}:${c.startLine}-${c.endLine}`;
    if (seenCit.has(key)) continue;
    seenCit.add(key);

    let snippet = c.verbatimSnippet;
    let endLine = c.endLine;
    let condensedNote = "";

    if (snippetMaxLines !== undefined) {
      const sLines = snippet.split("\n");
      if (sLines.length > snippetMaxLines) {
        snippet = `${sLines.slice(0, snippetMaxLines).join("\n")}\n// ... [condensed for token budget]`;
        endLine = Math.min(c.endLine, c.startLine + snippetMaxLines - 1);
        condensedNote = " *(excerpt condensed)*";
      }
    }

    const fence = fenceForSnippet(snippet);
    lines.push(
      `**\`${c.repoName}@${c.commitSha}:${c.filePath}\` (Lines ${c.startLine}–${endLine})**${condensedNote}`,
      `${fence}${c.fenceLang}`,
      snippet,
      fence,
      "",
    );
  }

  lines.push("## Trade-Offs", "");
  for (const t of plan.tradeOffs) lines.push(`* ${t}`);

  lines.push("", "## When to Apply", "");
  for (const w of plan.whenToApply) lines.push(`* ${w}`);

  lines.push("", "## Anti-Triggers (Do NOT Apply When)", "");
  for (const a of plan.antiTriggers) lines.push(`* ${a}`);

  return `${lines.join("\n")}\n`;
}

function renderMergedPatternWithCap(
  plan: MergedPatternPlan,
  citations: ResolvedMergedCitation[],
  conflictBranches: CompiledMergedPattern["conflictBranches"],
): { markdown: string; tokenCount: number } {
  let markdown = formatMergedPatternMarkdown(plan, citations, conflictBranches);
  let tokens = countTokens(markdown);
  if (tokens <= PATTERN_HARD_CAP) {
    return { markdown, tokenCount: tokens };
  }

  for (const maxLines of [20, 12, 6, 3]) {
    markdown = formatMergedPatternMarkdown(plan, citations, conflictBranches, maxLines);
    tokens = countTokens(markdown);
    if (tokens <= PATTERN_HARD_CAP) {
      return { markdown, tokenCount: tokens };
    }
  }

  return { markdown, tokenCount: tokens };
}

function limitWords(text: string, maxWords: number): string {
  const words = text.replace(/\|/g, "/").replace(/\s+/g, " ").trim().split(" ");
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ")}…`;
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function buildMergedSkillMd(params: {
  outputSlug: string;
  loadedSkills: LoadedSkill[];
  operatingConstraints: string[];
  patterns: CompiledMergedPattern[];
  routingIndex: RoutingIndex;
  groundingMode: GroundingMode;
  tensions?: ValidatedMergeTension[];
  maxCellWords?: number;
  includeQuickRules: boolean;
  quickRulesLimit?: number;
  antiTriggerClauseLimit?: number;
  antiTriggerClauseWords?: number;
}): string {
  const { outputSlug, loadedSkills, operatingConstraints, patterns, routingIndex, groundingMode, tensions, maxCellWords, includeQuickRules, quickRulesLimit } =
    params;
  const routeByPatternId = new Map(routingIndex.patterns.map((pattern) => [pattern.patternId, pattern.routes[0]]));

  const sourceList = loadedSkills
    .map((s) => {
      const sha = (s.report.profile.commitSha ?? "unknown").slice(0, 8);
      const ref = extractGitHubRepo(s.report.profile.source);
      const note = s.report.profile.worktreeDirty ? " (uncommitted worktree changes)"
        : s.report.profile.worktreeStatus === "unknown" ? " (worktree state unavailable)" : "";
      const label = ref ? `[\`${ref.slug}\`](${ref.url})@\`${sha}\`` : `${s.report.profile.repoName}@${sha}`;
      return label + note;
    })
    .join(", ");
  const ownerMentions = collectOwnerMentions(loadedSkills.map((s) => s.report.profile.source));
  const topCategories = Array.from(new Set(patterns.map((p) => p.plan.category))).slice(0, 3).join(", ");

  const lines: string[] = [
    "---",
    `name: ${yamlScalar(outputSlug)}`,
    `description: ${yamlScalar(`Unified cross-repo engineering playbook synthesized from ${loadedSkills.length} repositories (${topCategories || "systems"}).`)}`,
    "---",
    "",
    `# ${outputSlug} — Cross-Repo Engineering Playbook`,
    "",
    `- **Synthesized From (${loadedSkills.length} repos)**: ${sourceList}`,
    ...(ownerMentions.length > 0 ? [`- **Source Credits**: ${ownerMentions.join(", ")}`] : []),
    ...(groundingMode === "ungrounded_notes"
      ? ["- **Evidence**: `ungrounded_notes` (snippets not verified against disk)"]
      : []),
    `- **Operating Context**: ${operatingConstraints.join("; ")}`,
    "- **Routing Index**: `distill-report.json#routingIndex`",
    "",
    "## Pattern Decision Table (Grouped by Category)",
    "Load a pattern only when its trigger matches and no anti-trigger applies. Instead Use lists candidates, not instructions. Check each candidate’s own trigger and exclusions before applying it.",
  ];

  // Group patterns by category cleanly
  const byCategory = new Map<string, CompiledMergedPattern[]>();
  for (const p of patterns) {
    const list = byCategory.get(p.plan.category) ?? [];
    list.push(p);
    byCategory.set(p.plan.category, list);
  }

  for (const [category, group] of byCategory.entries()) {
    lines.push("", `### \`${category}\``, "");
    lines.push("| Pattern | Load When (Trigger) | Skip When (Anti-Trigger) | Instead Use | Reference |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const p of group) {
      const trigger = maxCellWords
        ? limitWords(p.plan.whenToApply[0] ?? "", maxCellWords)
        : (p.plan.whenToApply[0] ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
      const anti = maxCellWords
        ? limitWords(p.plan.antiTriggers[0] ?? "", maxCellWords)
        : (p.plan.antiTriggers[0] ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
      const title = p.plan.title.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
      const route = routeByPatternId.get(p.plan.id);
      const insteadUse = route?.insteadUsePatternId && route.insteadUseReference
        ? `[${(route.insteadUseTitle ?? route.insteadUsePatternId).replace(/\|/g, "/").replace(/\s+/g, " ").trim()}](${route.insteadUseReference})`
        : "—";
      lines.push(
        `| ${title} | ${trigger} | ${anti} | ${insteadUse} | [\`${p.filename}\`](references/patterns/${p.filename}) |`,
      );
    }
  }

  if (tensions && tensions.length > 0) {
    const patternsById = new Map<string, MatrixPatternView>(
      patterns.map((p) => [
        p.plan.id,
        {
          id: p.plan.id,
          title: p.plan.title,
          sourceRepos: Array.from(new Set(p.citations.map((c) => c.repoName))),
        },
      ]),
    );
    lines.push(...renderConstraintDecisionMatrix(tensions, patternsById, maxCellWords));
  }

  if (includeQuickRules) {
    const ruleSlice = quickRulesLimit !== undefined ? patterns.slice(0, quickRulesLimit) : patterns;
    if (ruleSlice.length > 0) {
      lines.push("", "## Quick Transferable Rules");
      for (const p of ruleSlice) {
        lines.push(`- **${p.plan.title}**: ${p.plan.transferableRule}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Deterministically compiles the unified playbook from LLM synthesis output,
 * re-attaching verbatim disk-verified snippets, enforcing --max-patterns,
 * and enforcing SKILL.md <= 1,200 tokens and pattern files <= 900 tokens.
 */
export function compileMergedPlaybook(params: {
  loadedSkills: LoadedSkill[];
  synthesis: MergeSynthesisOutput;
  outputSlug: string;
  maxPatterns: number;
  tensions?: ValidatedMergeTension[];
}): {
  compiledPatterns: CompiledMergedPattern[];
  droppedPatterns: DroppedPatternLog[];
  mergeTensions: MergeTensionReport[];
  skillMd: string;
  skillIndexTokens: number;
  groundingMode: GroundingMode;
  routingIndex: RoutingIndex;
} {
  const groundingMode = resolveMergedGroundingMode(params.loadedSkills);
  const duplicatePlanIds = findDuplicatePatternIds(params.synthesis.mergedPatterns.map((p) => p.id));
  if (duplicatePlanIds.length > 0) {
    throw new MergeInputError(
      `Duplicate pattern ID(s) in merged synthesis output: ${duplicatePlanIds.map((d) => `"${d}"`).join(", ")}. ` +
        "Pattern IDs must be unique within a skill.",
    );
  }
  for (const skill of params.loadedSkills) {
    const duplicateLoadedIds = findDuplicatePatternIds(skill.patterns.map((p) => p.patternId));
    if (duplicateLoadedIds.length > 0) {
      throw new MergeInputError(
        `Duplicate pattern ID(s) in loaded skill "${skill.report.profile.skillSlug}": ${duplicateLoadedIds
          .map((d) => `"${d}"`)
          .join(", ")}. Pattern IDs must be unique within a skill.`,
      );
    }
  }

  const effectiveMax = Math.min(Math.max(1, params.maxPatterns), 15);
  const patternIndex = new Map<string, LoadedSkillPattern>();
  for (const skill of params.loadedSkills) {
    for (const p of skill.patterns) {
      patternIndex.set(`${p.sourceSkillId}::${p.patternId}`, p);
    }
  }

  const ranked = [...params.synthesis.mergedPatterns].sort(
    (a, b) =>
      b.noveltyScore - a.noveltyScore ||
      b.transferabilityScore - a.transferabilityScore ||
      b.consensusCount - a.consensusCount,
  );

  const keptPlans = ranked.slice(0, effectiveMax);
  const overflowPlans = ranked.slice(effectiveMax);

  const droppedPatterns: DroppedPatternLog[] = [
    ...(params.synthesis.droppedPatterns ?? []).map((d) => ({
      patternId: `${d.sourceSkillId}:${d.patternId}`,
      title: d.title,
      stage: "merge_overflow" as const,
      reason: d.reason,
    })),
    ...overflowPlans.map((p) => ({
      patternId: p.id,
      title: p.title,
      stage: "merge_overflow" as const,
      reason: `Exceeded --max-patterns (${effectiveMax}) cap.`,
      noveltyScore: p.noveltyScore,
    })),
  ];

  const compiledPatterns: CompiledMergedPattern[] = [];
  for (const plan of keptPlans) {
    const citations: ResolvedMergedCitation[] = [];
    for (const ref of plan.snippetRefs) {
      const resolved = resolveSnippetRef(ref, patternIndex);
      if (resolved) citations.push(resolved);
    }
    if (citations.length === 0) {
      droppedPatterns.push({
        patternId: plan.id,
        title: plan.title,
        stage: "merge_overflow",
        reason: "No valid disk-grounded snippetRefs resolved.",
        noveltyScore: plan.noveltyScore,
      });
      continue;
    }

    const conflictBranches: CompiledMergedPattern["conflictBranches"] = [];
    for (const b of plan.conflictBranches ?? []) {
      const resolved = resolveSnippetRef(b.snippetRef, patternIndex);
      if (resolved) {
        conflictBranches.push({
          sourceRepo: b.sourceRepo,
          whenThisWins: b.whenThisWins,
          approach: b.approach,
          citation: resolved,
        });
      }
    }

    const num = String(compiledPatterns.length + 1).padStart(2, "0");
    const filename = `${num}-${plan.id}.md`;
    const { markdown, tokenCount } = renderMergedPatternWithCap(plan, citations, conflictBranches);
    compiledPatterns.push({
      filename,
      plan,
      citations,
      conflictBranches,
      markdown,
      tokenCount,
    });
  }

  // A merge that grounds nothing is a failure, not an empty skill: mirror the
  // distill mode zero-pattern contract instead of returning an empty playbook.
  if (compiledPatterns.length === 0) {
    throw new MergeNoGroundedPatternsError(droppedPatterns);
  }

  // Tensions govern choice between shipped patterns only: a pair whose
  // pattern was dropped (overflow or ungrounded) leaves the matrix.
  const compiledIds = new Set(compiledPatterns.map((p) => p.plan.id));
  const keptTensions = (params.tensions ?? []).filter(
    (t) => compiledIds.has(t.patternA) && compiledIds.has(t.patternB),
  );
  const routeInputs: RouteAwayPatternInput[] = compiledPatterns.map((p) => ({
    id: p.plan.id,
    title: p.plan.title,
    category: p.plan.category,
    whenToApply: p.plan.whenToApply,
    antiTriggers: p.plan.antiTriggers,
    reference: `references/patterns/${p.filename}`,
  }));
  const routingIndex = buildRoutingIndex(routeInputs);

  let skillMd = buildMergedSkillMd({
    outputSlug: params.outputSlug,
    loadedSkills: params.loadedSkills,
    operatingConstraints: params.synthesis.operatingConstraints,
    patterns: compiledPatterns,
    routingIndex,
    groundingMode,
    tensions: keptTensions,
    includeQuickRules: true,
  });

  if (countTokens(skillMd) > SKILL_INDEX_HARD_CAP) {
    skillMd = buildMergedSkillMd({
      outputSlug: params.outputSlug,
      loadedSkills: params.loadedSkills,
      operatingConstraints: params.synthesis.operatingConstraints,
      patterns: compiledPatterns,
      routingIndex,
      groundingMode,
      tensions: keptTensions,
      maxCellWords: 16,
      includeQuickRules: true,
    });
  }

  if (countTokens(skillMd) > SKILL_INDEX_HARD_CAP) {
    for (let limit = compiledPatterns.length - 1; limit >= 0; limit--) {
      skillMd = buildMergedSkillMd({
        outputSlug: params.outputSlug,
        loadedSkills: params.loadedSkills,
        operatingConstraints: params.synthesis.operatingConstraints,
        patterns: compiledPatterns,
        routingIndex,
        groundingMode,
        tensions: keptTensions,
        maxCellWords: 14,
        includeQuickRules: limit > 0,
        quickRulesLimit: limit,
      });
      if (countTokens(skillMd) <= SKILL_INDEX_HARD_CAP) break;
    }
  }

  if (countTokens(skillMd) > SKILL_INDEX_HARD_CAP) {
    for (const words of [10, 6]) {
      skillMd = buildMergedSkillMd({
        outputSlug: params.outputSlug,
        loadedSkills: params.loadedSkills,
        operatingConstraints: params.synthesis.operatingConstraints,
        patterns: compiledPatterns,
        routingIndex,
        groundingMode,
        tensions: keptTensions,
        maxCellWords: words,
        includeQuickRules: false,
      });
      if (countTokens(skillMd) <= SKILL_INDEX_HARD_CAP) break;
    }
  }

  if (countTokens(skillMd) > SKILL_INDEX_HARD_CAP) {
    for (const antiWords of [12, 8]) {
      skillMd = buildMergedSkillMd({
        outputSlug: params.outputSlug,
        loadedSkills: params.loadedSkills,
        operatingConstraints: params.synthesis.operatingConstraints,
        patterns: compiledPatterns,
        routingIndex,
        groundingMode,
        maxCellWords: 6,
        includeQuickRules: false,
        antiTriggerClauseWords: antiWords,
      });
      if (countTokens(skillMd) <= SKILL_INDEX_HARD_CAP) break;
    }
  }

  if (countTokens(skillMd) > SKILL_INDEX_HARD_CAP) {
    for (const clauseLimit of [3, 1]) {
      skillMd = buildMergedSkillMd({
        outputSlug: params.outputSlug,
        loadedSkills: params.loadedSkills,
        operatingConstraints: params.synthesis.operatingConstraints,
        patterns: compiledPatterns,
        routingIndex,
        groundingMode,
        maxCellWords: 6,
        includeQuickRules: false,
        antiTriggerClauseWords: 8,
        antiTriggerClauseLimit: clauseLimit,
      });
      if (countTokens(skillMd) <= SKILL_INDEX_HARD_CAP) break;
    }
  }

  return {
    compiledPatterns,
    droppedPatterns,
    mergeTensions: keptTensions.map(toMergeTensionReport),
    skillMd,
    skillIndexTokens: countTokens(skillMd),
    groundingMode,
    routingIndex,
  };
}

export async function mergeSkills(params: {
  skillDirs: string[];
  outputSlug: string;
  maxPatterns: number;
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm;
}) {
  const loadedSkills = loadDistilledSkills(params.skillDirs);
  const compactSkills = loadedSkills.map((s) => ({
    skillId: s.sourceSkillId,
    repoName: s.report.profile.repoName,
    source: s.report.profile.source,
    commitSha: s.report.profile.commitSha,
    patterns: s.patterns.map((p) => ({
      patternId: p.patternId,
      title: p.title,
      category: p.category,
      maturityTag: p.maturityTag,
      noveltyAuditStatus: p.noveltyAuditStatus,
      noveltyScore: p.noveltyScore,
      transferabilityScore: p.transferabilityScore,
      problemStatement: p.problemStatement,
      naiveApproach: p.naiveApproach,
      repoApproach: p.repoApproach,
      transferableRule: p.transferableRule,
      tradeOffs: p.tradeOffs,
      whenToApply: p.whenToApply,
      antiTriggers: p.antiTriggers,
      citations: p.citations.map((c, idx) => ({
        citationIndex: idx,
        filePath: c.filePath,
        startLine: c.startLine,
        endLine: c.endLine,
      })),
    })),
  }));

  const template = loadPromptTemplate("merge-synthesizer.md");
  const prompt = renderTemplate(template, {
    outputSlug: params.outputSlug,
    maxPatterns: String(Math.min(params.maxPatterns, 15)),
    skillsJson: JSON.stringify(compactSkills, null, 2),
  });

  const invokeLlm = params.llmCall ?? callStructuredLlm;
  const { object: synthesis } = await invokeLlm({
    stage: "merge_synthesizer",
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    codexPath: params.codexPath,
    prompt,
    schema: MergeSynthesisOutputSchema,
    maxOutputTokens: 8192,
    budget: params.budget,
  });

  // Architectural tensions between the synthesized candidates: opposing
  // mechanisms from different repos must surface as a decision matrix,
  // not as contradictory flat rules.
  const sourceRepoByKey = new Map<string, string>();
  for (const skill of loadedSkills) {
    for (const p of skill.patterns) {
      sourceRepoByKey.set(`${p.sourceSkillId}::${p.patternId}`, p.sourceRepoName);
    }
  }
  const sourceReposByPlanId = new Map<string, string[]>(
    synthesis.mergedPatterns.map((plan) => [
      plan.id,
      Array.from(
        new Set(
          plan.snippetRefs
            .map((ref) => sourceRepoByKey.get(`${ref.sourceSkillId}::${ref.patternId}`))
            .filter((repo): repo is string => repo !== undefined),
        ),
      ),
    ]),
  );
  const tensions = await detectMergeTensions({
    plans: synthesis.mergedPatterns,
    sourceReposByPlanId,
    operatingConstraints: synthesis.operatingConstraints,
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    codexPath: params.codexPath,
    budget: params.budget,
    llmCall: params.llmCall,
  });

  const compiled = compileMergedPlaybook({
    loadedSkills,
    synthesis,
    outputSlug: params.outputSlug,
    maxPatterns: params.maxPatterns,
    tensions,
  });

  return { loadedSkills, ...compiled };
}
