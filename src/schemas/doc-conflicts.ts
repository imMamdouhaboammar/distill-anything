import { z } from "zod";

/**
 * Doc-vs-code conflict mining (issue #207): checkable claims extracted from
 * the architecture-doc bucket are confronted with code evidence. A
 * contradiction becomes a verified finding — code wins, the doc statement
 * is flagged stale. Both citations must verify verbatim on disk; anything
 * unverifiable degrades to `unverifiable` and produces no finding.
 */
export const DocClaimSchema = z.object({
  claim: z
    .string()
    .min(10)
    .max(500)
    .describe("One sentence stating the checkable behavior, default, limit, or guarantee the docs assert."),
  quote: z
    .string()
    .min(10)
    .max(500)
    .describe("The doc text VERBATIM — exact words copied from one doc line, never paraphrased."),
  docFile: z.string().min(1).max(500).describe("Doc file path exactly as headed in the supplied sections."),
  docLine: z.number().int().positive().describe("Line number where the quote appears in the doc file."),
});

export const DocClaimsOutputSchema = z.object({
  claims: z.array(DocClaimSchema),
});

export const DocCodeEvidenceSchema = z.object({
  file: z.string().min(1).max(500),
  line: z.number().int().positive(),
  excerpt: z
    .string()
    .min(5)
    .max(1000)
    .describe("Code text copied VERBATIM from the supplied excerpts, without the line-number prefix."),
});

export const DocConflictVerdictSchema = z.object({
  verdict: z
    .enum(["supported", "contradicted", "unverifiable"])
    .describe(
      "supported: the code implements the claim. contradicted: the code implements something materially different. unverifiable: the supplied evidence does not settle the claim.",
    ),
  codeEvidence: DocCodeEvidenceSchema.optional().describe(
    "Required for supported and contradicted verdicts; omit for unverifiable.",
  ),
  reasoning: z.string().min(10).max(1000).describe("One or two sentences grounding the verdict in the cited code."),
});

export const DocCitationSchema = z.object({
  file: z.string().min(1).max(500),
  line: z.number().int().positive(),
  quote: z.string().min(1).max(500),
});

/** A verified doc-vs-code contradiction recorded in the report and SKILL.md. */
export const DocConflictFindingSchema = z.object({
  claim: z.string().min(1).max(500),
  docCitation: DocCitationSchema,
  codeCitation: DocCodeEvidenceSchema,
  reasoning: z.string().min(1).max(1000),
});

export type DocClaim = z.infer<typeof DocClaimSchema>;
export type DocClaimsOutput = z.infer<typeof DocClaimsOutputSchema>;
export type DocCodeEvidence = z.infer<typeof DocCodeEvidenceSchema>;
export type DocConflictVerdict = z.infer<typeof DocConflictVerdictSchema>;
export type DocCitation = z.infer<typeof DocCitationSchema>;
export type DocConflictFinding = z.infer<typeof DocConflictFindingSchema>;
