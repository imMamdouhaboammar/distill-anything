import { z } from "zod";

/** Verdict of the semantic grounding check: does the cited code implement the claimed mechanism? */
export const SemanticGroundingVerdictSchema = z.enum(["implements", "partial", "does_not_implement"]);

export const SemanticGroundingOutputSchema = z.object({
  verdict: SemanticGroundingVerdictSchema.describe(
    "implements: the cited excerpts implement the claimed mechanism. partial: the excerpts implement part of it, or the claim overstates what the excerpts show. does_not_implement: the excerpts do something else and do not implement the claimed mechanism.",
  ),
  justification: z
    .string()
    .min(20)
    .max(1000)
    .describe("One or two sentences naming what the cited code actually does and how it compares to the claim."),
});

export type SemanticGroundingVerdict = z.infer<typeof SemanticGroundingVerdictSchema>;
export type SemanticGroundingOutput = z.infer<typeof SemanticGroundingOutputSchema>;
