import { z } from "zod";
import { PatternEvolutionSchema } from "./git-evolution";
import { BreakageCaseSchema } from "./breakage-proof";
import { CandidatePatternSchema } from "./pattern";

export const NoveltyJudgeOutputSchema = z.object({
  noveltyScore: z
    .number()
    .int()
    .min(1)
    .max(5)
    .describe("1=Baseline already solved identically; 3=Minor improvement; 4=Meaningful architectural delta; 5=Non-obvious technique baseline missed completely."),
  transferabilityScore: z
    .number()
    .int()
    .min(1)
    .max(5)
    .describe("1=Coupled tightly to repo internals; 5=Cleanly transferable to other projects with clear anti-triggers."),
  antiTriggerQuality: z.enum(["weak", "adequate", "strict"]),
  verdict: z.enum(["keep", "drop"]),
  reasoning: z.string().min(30).max(2000).describe("Concise 1-2 sentence justification under 500 characters."),
});

export const NoveltyAdversaryOutputSchema = z.object({
  standardPracticeCase: z
    .string()
    .min(30)
    .max(1500)
    .describe("The strongest case that the candidate pattern is standard practice already covered by the blind baselines."),
  strength: z
    .number()
    .int()
    .min(1)
    .max(5)
    .describe("1=Case is weak, the mechanism is genuinely absent from the baselines; 5=Textbook practice the baselines fully cover."),
});

export const NoveltyDetailSchema = z.object({
  baselineCount: z.number().int().min(1),
  adversaryStrength: z.number().int().min(1).max(5),
  judgeScores: z.array(z.number().int().min(1).max(5)).min(1),
  aggregation: z.enum(["median", "min_disagreement"]),
});

/**
 * Deterministic AST-skeleton pre-filter outcome (issue #189): structural
 * similarity between the closest baseline sketch and the cited code.
 * `rejected` patterns never reach the judge; `pass` records the evidence
 * the judge was shown. Absent when no reliable measurement existed.
 */
export const StructuralPrefilterSchema = z.object({
  similarity: z.number().min(0).max(1),
  verdict: z.enum(["pass", "rejected"]),
});

const EvaluatedAuditSchema = NoveltyJudgeOutputSchema.extend({
  status: z.literal("evaluated").optional(),
  noveltyDetail: NoveltyDetailSchema.optional(),
  breakageCase: BreakageCaseSchema.optional(),
  structuralPrefilter: StructuralPrefilterSchema.optional(),
});
const UnevaluatedAuditSchema = z.object({
  status: z.literal("skipped"),
  reasoning: z.string().min(1),
  noveltyScore: z.never().optional(),
  transferabilityScore: z.never().optional(),
  verdict: z.never().optional(),
  antiTriggerQuality: z.never().optional(),
});
const PatternAuditSchema = z.union([UnevaluatedAuditSchema, EvaluatedAuditSchema]);

export function skippedNoveltyAudit(reasoning = "The Novelty Gate was not run."): z.infer<typeof UnevaluatedAuditSchema> {
  return { status: "skipped", reasoning };
}

export const UNEVALUATED_AUDIT_LINE = "- **Novelty Audit**: `not evaluated`";
const AUDITED_SCORES = /^- +\*\*Novelty Audit\*\*:[ \t]+`([1-5])\/5`[ \t]+\(Transferability:[ \t]+`([1-5])\/5`\)[ \t]*$/m;

export function hasLegacyNoveltySkipHeading(index: string): boolean {
  const header = index.split(/^## /m, 1)[0] ?? "";
  return /^# [^\n]* \(Unverified — Novelty Gate Skipped\)[ \t]*$/m.test(header);
}

export function readNoveltyScores(markdown: string): { noveltyScore: number; transferabilityScore: number } | undefined {
  const header = markdown.split(/^## /m, 1)[0];
  const scores = header?.match(AUDITED_SCORES);
  return scores?.[1] && scores[2] ? { noveltyScore: Number(scores[1]), transferabilityScore: Number(scores[2]) } : undefined;
}

export function removeUnreliableLegacyScores(markdown: string): string {
  const header = markdown.split(/^## /m, 1)[0] ?? "";
  return header.replace(AUDITED_SCORES, UNEVALUATED_AUDIT_LINE) + markdown.slice(header.length);
}

export const VerifiedPatternSchema = z.object({
  pattern: CandidatePatternSchema,
  groundingVerified: z.boolean(),
  blindBaselineSummary: z.string(),
  audit: PatternAuditSchema,
  /** Cited-file git evolution evidence, when history was available. */
  evolution: PatternEvolutionSchema.optional(),
});

export type NoveltyJudgeOutput = z.infer<typeof NoveltyJudgeOutputSchema>;
export type NoveltyAdversaryOutput = z.infer<typeof NoveltyAdversaryOutputSchema>;
export type NoveltyDetail = z.infer<typeof NoveltyDetailSchema>;
export type StructuralPrefilter = z.infer<typeof StructuralPrefilterSchema>;
export type VerifiedPattern = z.infer<typeof VerifiedPatternSchema>;
