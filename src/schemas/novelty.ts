import { z } from "zod";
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

export const EvaluatedNoveltyAuditSchema = NoveltyJudgeOutputSchema.extend({
  status: z.literal("evaluated"),
});

export const SkippedNoveltyAuditSchema = z.object({
  status: z.literal("skipped"),
  reasoning: z.string().min(1),
});

/**
 * A pattern's novelty audit is either a real judge evaluation with numeric
 * scores, or an explicit skipped state that carries no invented scores.
 */
export const PatternAuditSchema = z.discriminatedUnion("status", [
  EvaluatedNoveltyAuditSchema,
  SkippedNoveltyAuditSchema,
]);

/** Builds the explicit audit record for patterns kept while the Novelty Gate is bypassed. */
export function skippedNoveltyAudit(): SkippedNoveltyAudit {
  return { status: "skipped", reasoning: "Novelty gate bypassed via --skip-novelty." };
}

export const VerifiedPatternSchema = z.object({
  pattern: CandidatePatternSchema,
  groundingVerified: z.boolean(),
  blindBaselineSummary: z.string(),
  audit: PatternAuditSchema,
});

export type NoveltyJudgeOutput = z.infer<typeof NoveltyJudgeOutputSchema>;
export type EvaluatedNoveltyAudit = z.infer<typeof EvaluatedNoveltyAuditSchema>;
export type SkippedNoveltyAudit = z.infer<typeof SkippedNoveltyAuditSchema>;
export type PatternAudit = z.infer<typeof PatternAuditSchema>;
export type VerifiedPattern = z.infer<typeof VerifiedPatternSchema>;
