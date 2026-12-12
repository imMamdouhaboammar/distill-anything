import { z } from "zod";
import { PatternWordingSchema } from "./eval-repair";
import { PatternEvolutionEntrySchema, PatternEvolutionSchema, type PatternEvolutionEntry } from "./git-evolution";
import { BreakageCaseSchema } from "./breakage-proof";
import { DocConflictFindingSchema } from "./doc-conflicts";
import { EscalationDetailSchema, NoveltyDetailSchema, NoveltyJudgeOutputSchema, StructuralPrefilterSchema, type VerifiedPattern } from "./novelty";
import { RepoProfileSchema } from "./repo-profile";
import { BattleScarSchema } from "./signal-bundle";
import { CorridorViaSchema } from "./signal-bundle";
import { RoutingIndexSchema } from "./routing";

export const StageCostSchema = z.object({
  stage: z.enum(["miner", "miner_drilldown", "semantic_grounder", "doc_claims", "doc_conflict", "novelty_baseline", "novelty_adversary", "novelty_judge", "novelty_hint", "breakage_prover", "injection_scan", "eval_repair", "merge_synthesizer", "merge_tensions", "incremental_updater"]),
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  estimated: z.boolean().optional(),
});

export const DroppedPatternLogSchema = z.object({
  patternId: z.string(),
  title: z.string(),
  stage: z.enum(["grounder", "semantic_grounding", "novelty_gate", "structural_equivalence", "breakage_proof", "merge_overflow", "eval_gate"]),
  reason: z.string(),
  noveltyScore: z.number().int().min(1).max(5).optional(),
  noveltyDetail: NoveltyDetailSchema.optional(),
  escalation: EscalationDetailSchema.optional(),
  /** Cited-file git evolution evidence, when history was available. */
  evolution: PatternEvolutionSchema.optional(),
  structuralPrefilter: StructuralPrefilterSchema.optional(),
});

export const EvalGateResultSchema = z.object({
  patternId: z.string(),
  treatmentScore: z.number().int().min(1).max(5),
  controlScore: z.number().int().min(1).max(5),
  verdict: z.enum(["win", "tie", "lose"]),
  negativePassed: z.boolean().optional(),
  negativeReason: z.string().optional(),
});

/** Per-pattern A/B eval evidence recorded when the eval gate ran (--eval-gate). */
export const EvalGateReportSchema = z.object({
  mode: z.enum(["report", "strict"]),
  results: z.array(EvalGateResultSchema),
  survivorRetest: z.array(EvalGateResultSchema).optional(),
});

/**
 * One eval-repair attempt record (--eval-repair): the bounded feedback loop
 * that rewrites a losing pattern's trigger/anti-trigger/rule wording and
 * re-evaluates. `before` is the wording at loop entry; `after` is the last
 * attempted rewrite (the shipped wording when outcome is "repaired").
 */
export const EvalRepairRecordSchema = z.object({
  patternId: z.string(),
  rounds: z.number().int().min(1).max(2),
  outcome: z.enum(["repaired", "unrepairable", "rejected_regression", "rejected_grounding", "rejected_token_cap"]),
  failingTasks: z.array(z.string()),
  reason: z.string().optional(),
  before: PatternWordingSchema.optional(),
  after: PatternWordingSchema.optional(),
});

export const PartialOverlapPatternLogSchema = z.object({
  patternId: z.string(),
  title: z.string(),
  noveltyScore: z.number().int().min(1).max(5),
  note: z.string(),
});

/** Caveat recorded when semantic grounding rejects a partially supported pattern. */
export const SemanticGroundingNoteSchema = z.object({
  patternId: z.string(),
  title: z.string(),
  justification: z.string(),
});

export const GroundingModeSchema = z.enum(["verified_disk", "ungrounded_notes"]);

/** Effective Stage 2 signal budgets for the run, recorded for comparability. */
export const SignalBudgetsReportSchema = z.object({
  total: z.number().int().positive(),
  commits: z.number().int().nonnegative(),
  tests: z.number().int().nonnegative(),
  docs: z.number().int().nonnegative(),
  maxFiles: z.number().int().positive(),
});

/** Outcome of the bounded second pass over a zero-yield cluster. */
export const ClusterGapPassSchema = z.object({
  attempted: z.boolean(),
  newCandidates: z.number().int().nonnegative(),
  newGrounded: z.number().int().nonnegative(),
  stillZero: z.boolean(),
  skippedReason: z.literal("budget").optional(),
});

/** Deep-history hotspot summary recorded when git mining runs. */
export const GitHistoryReportSchema = z.object({
  depth: z.number().int().nonnegative(),
  hotspotFiles: z.array(
    z.object({
      path: z.string(),
      churn: z.number().int().nonnegative(),
      complexity: z.number().nonnegative(),
    }),
  ),
});

/** Per-cluster mining coverage recorded when clustered mining runs. */
export const ClusterCoverageSchema = z.object({
  name: z.string(),
  files: z.number().int().nonnegative(),
  candidates: z.number().int().nonnegative(),
  grounded: z.number().int().nonnegative(),
  dropped: z.number().int().nonnegative(),
  gapPass: ClusterGapPassSchema.optional(),
});

/** Grounded patterns kept per evidence class (additive; absent in older reports). */
export const EvidenceCountsSchema = z.object({
  source: z.number().int().nonnegative(),
  test: z.number().int().nonnegative(),
  corroborated: z.number().int().nonnegative(),
});

export const UpdateHistoryEntrySchema = z.object({
  fromSha: z.string(),
  toSha: z.string(),
  promoted: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  deprecated: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  updatedAt: z.string(),
});

export const MergedSourceInfoSchema = z.object({
  skillSlug: z.string(),
  repoName: z.string(),
  source: z.string(),
  commitSha: z.string().nullable(),
  // Per-source maturity as recorded in the source report, kept so mixed
  // source metadata remains inspectable next to the merged aggregate.
  maturity: RepoProfileSchema.shape.maturity.optional(),
  worktreeStatus: RepoProfileSchema.shape.worktreeStatus,
});

/** Cross-repo architectural tension recorded at merge time; resolved iff a distinguishing constraint governs the choice. */
export const MergeTensionReportSchema = z.object({
  patternA: z.string().min(1),
  patternB: z.string().min(1),
  tension: z.string().min(1),
  distinguishingConstraint: z.string().min(1).optional(),
  resolved: z.boolean(),
});

export const KeptNoveltyAuditSchema = z.object({
  patternId: z.string(),
  audit: NoveltyJudgeOutputSchema.extend({
    noveltyDetail: NoveltyDetailSchema.optional(),
    escalation: EscalationDetailSchema.optional(),
    breakageCase: BreakageCaseSchema.optional(),
    structuralPrefilter: StructuralPrefilterSchema.optional(),
  }),
});
export function collectKeptNoveltyAudits(patterns: VerifiedPattern[]): z.infer<typeof KeptNoveltyAuditSchema>[] {
  return patterns.flatMap(({ pattern, audit }) => audit.status !== "skipped" && (audit.noveltyDetail || audit.breakageCase || audit.structuralPrefilter || audit.escalation)
    ? [{
        patternId: pattern.id,
        audit: {
          ...audit,
          ...(audit.noveltyDetail ? { noveltyDetail: audit.noveltyDetail } : {}),
          ...(audit.breakageCase ? { breakageCase: audit.breakageCase } : {}),
          ...(audit.escalation ? { escalation: audit.escalation } : {}),
        },
      }]
    : []);
}

/** Per-pattern git evolution records for kept patterns that carry history evidence. */
export function collectPatternEvolutionEntries(patterns: VerifiedPattern[]): PatternEvolutionEntry[] {
  return patterns.flatMap(({ pattern, evolution }) => evolution
    ? [{ patternId: pattern.id, ...evolution }]
    : []);
}

/** Drill-down fetch accounting recorded when --drill-down runs. */
export const DrillDownReportSchema = z.object({
  rounds: z.number().int().nonnegative(),
  requests: z.array(
    z.object({
      filePath: z.string(),
      symbol: z.string().optional(),
      status: z.enum(["fetched", "rejected", "over_budget"]),
      tokens: z.number().int().nonnegative(),
    }),
  ),
});

/** Type/state invariants detected in Stage 2 and offered as mining evidence. */
export const InvariantsDetectedSchema = z.object({
  count: z.number().int().nonnegative(),
  kinds: z.array(z.string()),
});

/** Compact execution-corridor record: entrypoint, route, hop count, files. */
export const CorridorSummarySchema = z.object({
  entrypoint: z.string(),
  via: CorridorViaSchema,
  hops: z.number().int().positive(),
  filesTouched: z.array(z.string()),
});

export const DistillReportSchema = z.object({
  version: z.literal("1.0"),
  tool: z.string().optional(),
  provider: z.string().optional(),
  profile: RepoProfileSchema,
  outputPath: z.string(),
  groundingMode: GroundingModeSchema.optional(),
  signalBudgets: SignalBudgetsReportSchema.optional(),
  gitHistory: GitHistoryReportSchema.optional(),
  minNovelty: z.number().int().min(1).max(5).optional(),
  noveltyGateSkipped: z.boolean().optional(),
  semanticGroundingSkipped: z.boolean().optional(),
  breakageProofSkipped: z.boolean().optional(),
  semanticGroundingNotes: z.array(SemanticGroundingNoteSchema).optional(),
  totalCandidatesExtracted: z.number().int().nonnegative(),
  groundingFailures: z.number().int().nonnegative(),
  keptNoveltyAudits: z.array(KeptNoveltyAuditSchema).optional(),
  patternsKept: z.number().int().nonnegative(),
  patternsDropped: z.array(DroppedPatternLogSchema),
  /** Cited-file git evolution evidence per kept pattern, when history was available. */
  patternEvolution: z.array(PatternEvolutionEntrySchema).optional(),
  /** Verified doc-vs-code contradictions (issue #207); code wins, docs flagged stale. */
  docConflicts: z.array(DocConflictFindingSchema).optional(),
  /** Doc claims whose quotes verified on disk and were checked against code. */
  docClaimsChecked: z.number().int().nonnegative().optional(),
  /** Checked doc claims the code evidence could not settle. */
  docClaimsUnverifiable: z.number().int().nonnegative().optional(),
  docConflictsSkippedForBudget: z.literal(true).optional(),
  routingIndex: RoutingIndexSchema.optional(),
  evalGate: EvalGateReportSchema.optional(),
  evalRepairs: z.array(EvalRepairRecordSchema).optional(),
  clusters: z.array(ClusterCoverageSchema).optional(),
  evidenceCounts: EvidenceCountsSchema.optional(),
  testMiningSkippedForBudget: z.literal(true).optional(),
  drillDown: DrillDownReportSchema.optional(),
  invariantsDetected: InvariantsDetectedSchema.optional(),
  battleScars: z.array(BattleScarSchema).optional(),
  graveyardScannedDepth: z.number().int().nonnegative().optional(),
  /** Execution corridors presented to the miner, when any were traced. */
  corridors: z.array(CorridorSummarySchema).optional(),
  partialOverlapPatterns: z.array(PartialOverlapPatternLogSchema).optional(),
  mergedFrom: z.array(MergedSourceInfoSchema).optional(),
  /** Cross-repo architectural tensions detected at merge time (additive; absent when none). */
  mergeTensions: z.array(MergeTensionReportSchema).optional(),
  updateHistory: z.array(UpdateHistoryEntrySchema).optional(),
  operatingConstraints: z.array(z.string()).optional(),
  transferableRules: z.array(z.object({ patternId: z.string(), rule: z.string() })).optional(),
  costs: z.array(StageCostSchema),
  totalCostUsd: z.number().nonnegative(),
  skillIndexTokens: z.number().int().nonnegative(),
});

export type GroundingMode = z.infer<typeof GroundingModeSchema>;
export type EvalGateResult = z.infer<typeof EvalGateResultSchema>;
export type EvalGateReport = z.infer<typeof EvalGateReportSchema>;
export type EvalRepairRecord = z.infer<typeof EvalRepairRecordSchema>;
export type SignalBudgetsReport = z.infer<typeof SignalBudgetsReportSchema>;
export type ClusterGapPass = z.infer<typeof ClusterGapPassSchema>;
export type GitHistoryReport = z.infer<typeof GitHistoryReportSchema>;
export type ClusterCoverage = z.infer<typeof ClusterCoverageSchema>;
export type EvidenceCounts = z.infer<typeof EvidenceCountsSchema>;
export type DrillDownReport = z.infer<typeof DrillDownReportSchema>;
export type InvariantsDetected = z.infer<typeof InvariantsDetectedSchema>;
export type CorridorSummary = z.infer<typeof CorridorSummarySchema>;
export type StageCost = z.infer<typeof StageCostSchema>;
export type DroppedPatternLog = z.infer<typeof DroppedPatternLogSchema>;
export type SemanticGroundingNote = z.infer<typeof SemanticGroundingNoteSchema>;
export type UpdateHistoryEntry = z.infer<typeof UpdateHistoryEntrySchema>;
export type MergedSourceInfo = z.infer<typeof MergedSourceInfoSchema>;
export type MergeTensionReport = z.infer<typeof MergeTensionReportSchema>;
export type DistillReport = z.infer<typeof DistillReportSchema>;
