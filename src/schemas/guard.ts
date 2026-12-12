import { z } from "zod";

/**
 * Structured output of one guard-generation call. Plain optional fields (no
 * refinements): this schema is converted with zodToJsonSchema for Codex
 * structured output, and refinements silently empty the generated JSON
 * schema. Presence of query/violationMessage/syntheticViolation when
 * expressible is enforced in code.
 */
export const GuardGenOutputSchema = z.object({
  expressible: z
    .boolean()
    .describe("True only when the pattern's violation is a crisp syntactic construct a tree-sitter query can match."),
  query: z
    .string()
    .min(1)
    .optional()
    .describe("Tree-sitter S-expression query matching ONLY the violating construct, with a @violation capture."),
  violationMessage: z
    .string()
    .min(1)
    .optional()
    .describe("One-sentence message shown to an agent when the guard fires."),
  syntheticViolation: z
    .string()
    .min(1)
    .optional()
    .describe("Minimal self-contained code snippet in the target language that violates the pattern and must match the query."),
});

export const GuardManifestEntrySchema = z.object({
  patternId: z.string().min(1),
  queryFile: z.string().min(1),
  language: z.string().min(1),
  violationMessage: z.string().min(1),
});

/** Guard generation/verification outcome recorded in distill-report.json. */
export const GuardsReportSchema = z.object({
  generated: z.number().int().nonnegative(),
  shipped: z.number().int().nonnegative(),
  dropped: z.array(
    z.object({
      patternId: z.string(),
      reason: z.string(),
    }),
  ),
});

export type GuardGenOutput = z.infer<typeof GuardGenOutputSchema>;
export type GuardManifestEntry = z.infer<typeof GuardManifestEntrySchema>;
export type GuardsReport = z.infer<typeof GuardsReportSchema>;
