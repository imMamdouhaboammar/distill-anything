import { z } from "zod";

/** One commit touching a cited file, with that file's diff stats. */
export const FileEvolutionCommitSchema = z.object({
  sha: z.string(),
  date: z.string(),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});

/** Bounded commit history for one cited file (newest first). */
export const FileEvolutionSchema = z.object({
  filePath: z.string(),
  commits: z.array(FileEvolutionCommitSchema).max(8),
  fixSubjectCount: z.number().int().nonnegative(),
  summary: z.string(),
});

/**
 * Git evolution evidence for one grounded pattern: how its cited files
 * changed over time. History context for the novelty judge and the report;
 * it never substitutes for mechanism evidence.
 */
export const PatternEvolutionSchema = z.object({
  files: z.array(FileEvolutionSchema),
  summary: z.string(),
  snapshot: z.string().optional(),
  scope: z.string().optional(),
});

/** Per-pattern evolution record as stored in distill-report.json. */
export const PatternEvolutionEntrySchema = PatternEvolutionSchema.extend({
  patternId: z.string(),
});

export type FileEvolutionCommit = z.infer<typeof FileEvolutionCommitSchema>;
export type FileEvolution = z.infer<typeof FileEvolutionSchema>;
export type PatternEvolution = z.infer<typeof PatternEvolutionSchema>;
export type PatternEvolutionEntry = z.infer<typeof PatternEvolutionEntrySchema>;
