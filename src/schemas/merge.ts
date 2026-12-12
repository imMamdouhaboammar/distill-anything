import { z } from "zod";
import { MaturityTagSchema, PatternCategorySchema } from "./pattern";
import { DistillReportSchema } from "./report";

export const LoadedCitationSchema = z.object({
  filePath: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  commitSha: z.string().min(1).optional(),
  verbatimSnippet: z.string().min(1),
  fenceLang: z.string().default("text"),
});

export const LoadedSkillPatternSchema = z.object({
  sourceSkillId: z.string().min(1),
  sourceRepoName: z.string().min(1),
  sourceUrl: z.string().min(1),
  sourceCommitSha: z.string().min(1),
  patternId: z.string().min(1),
  title: z.string().min(1),
  category: PatternCategorySchema,
  maturityTag: MaturityTagSchema,
  evidenceStatus: z.enum(["seen_explicit", "inferred_from_code"]),
  noveltyAuditStatus: z.enum(["evaluated", "skipped"]),
  noveltyScore: z.number().int().min(1).max(5).nullable(),
  transferabilityScore: z.number().int().min(1).max(5).nullable(),
  problemStatement: z.string().min(1),
  naiveApproach: z.string().min(1),
  repoApproach: z.string().min(1),
  transferableRule: z.string().min(1),
  tradeOffs: z.array(z.string()).min(1),
  whenToApply: z.array(z.string()).min(1),
  antiTriggers: z.array(z.string()).min(1),
  citations: z.array(LoadedCitationSchema).min(1),
});

export const LoadedSkillSchema = z.object({
  sourceSkillId: z.string().min(1),
  skillDir: z.string().min(1),
  report: DistillReportSchema,
  patterns: z.array(LoadedSkillPatternSchema).min(1),
});

export const SnippetRefSchema = z.object({
  sourceSkillId: z.string().min(1),
  patternId: z.string().min(1),
  citationIndex: z.number().int().nonnegative(),
});

export const ConflictBranchSchema = z.object({
  sourceRepo: z.string().min(1),
  whenThisWins: z.string().min(1),
  approach: z.string().min(1),
  snippetRef: SnippetRefSchema,
});

export const MergedPatternPlanSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Pattern ID must be kebab-case"),
  title: z.string().min(1),
  category: PatternCategorySchema,
  maturityTag: MaturityTagSchema,
  noveltyScore: z.number().int().min(1).max(5),
  transferabilityScore: z.number().int().min(1).max(5),
  consensusCount: z.number().int().min(1),
  problemStatement: z.string().min(1),
  naiveApproach: z.string().min(1),
  repoApproach: z.string().min(1),
  transferableRule: z.string().min(1),
  tradeOffs: z.array(z.string()).min(1),
  whenToApply: z.array(z.string()).min(1),
  antiTriggers: z.array(z.string()).min(1),
  snippetRefs: z.array(SnippetRefSchema).min(1),
  conflictBranches: z.array(ConflictBranchSchema).optional(),
});

export const MergeSynthesisOutputSchema = z.object({
  operatingConstraints: z.array(z.string()).min(1),
  mergedPatterns: z.array(MergedPatternPlanSchema).min(1),
  droppedPatterns: z
    .array(
      z.object({
        sourceSkillId: z.string(),
        patternId: z.string(),
        title: z.string(),
        reason: z.string(),
      }),
    )
    .optional(),
});

/** One architectural tension between two merged patterns, as detected by the merge_tensions stage. */
export const MergeTensionSchema = z.object({
  patternA: z.string().min(1),
  patternB: z.string().min(1),
  tension: z.string().min(1),
  /** The governing axis that decides between the two patterns, when one exists. */
  distinguishingConstraint: z.string().min(1).optional(),
  /** Which side wins under the distinguishing constraint, in one clause. */
  resolution: z.string().min(1).optional(),
});

export const MergeTensionsOutputSchema = z.object({
  tensions: z.array(MergeTensionSchema),
});

export type LoadedCitation = z.infer<typeof LoadedCitationSchema>;
export type LoadedSkillPattern = z.infer<typeof LoadedSkillPatternSchema>;
export type LoadedSkill = z.infer<typeof LoadedSkillSchema>;
export type SnippetRef = z.infer<typeof SnippetRefSchema>;
export type ConflictBranch = z.infer<typeof ConflictBranchSchema>;
export type MergedPatternPlan = z.infer<typeof MergedPatternPlanSchema>;
export type MergeSynthesisOutput = z.infer<typeof MergeSynthesisOutputSchema>;
export type MergeTension = z.infer<typeof MergeTensionSchema>;
export type MergeTensionsOutput = z.infer<typeof MergeTensionsOutputSchema>;
