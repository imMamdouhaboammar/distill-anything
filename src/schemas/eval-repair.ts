import { z } from "zod";

/**
 * The wording fields an eval repair may rewrite. Citations, mechanism claims
 * (repoApproach), and every other pattern field are structurally absent from
 * the repair surface: a repair cannot alter grounded evidence, only sharpen
 * how the pattern's boundary is worded.
 */
export const PatternWordingSchema = z.object({
  transferableRule: z.string().min(30).max(300),
  whenToApply: z.array(z.string().min(15).max(280)).min(1).max(4),
  antiTriggers: z.array(z.string().min(15).max(280)).min(2).max(5),
});

/**
 * Output of one eval-repair call (issue #206). Wording fields are optional:
 * an absent field keeps the pattern's current text, so a repair may tighten
 * only the anti-triggers. "Wording present when repairable" is validated in
 * code, not by refinement — refinements silently empty the JSON schema
 * generated for structured output.
 */
export const EvalRepairOutputSchema = z.object({
  unrepairable: z
    .boolean()
    .describe(
      "true when the eval failure is not a wording problem — the mechanism itself does not transfer, or no boundary rewrite separates the failing case. A wording rewrite cannot fix a mechanism gap.",
    ),
  reason: z
    .string()
    .min(10)
    .max(600)
    .describe("Why the pattern is unrepairable, or what the rewrite changed and why it separates the failing case."),
  transferableRule: z
    .string()
    .min(30)
    .max(300)
    .optional()
    .describe("Rewritten decision rule. Omit to keep the current rule."),
  whenToApply: z
    .array(z.string().min(15).max(280))
    .min(1)
    .max(4)
    .optional()
    .describe("Rewritten trigger conditions. Omit to keep the current triggers."),
  antiTriggers: z
    .array(z.string().min(15).max(280))
    .min(2)
    .max(5)
    .optional()
    .describe("Rewritten anti-trigger conditions. Omit to keep the current anti-triggers."),
});

export type PatternWording = z.infer<typeof PatternWordingSchema>;
export type EvalRepairOutput = z.infer<typeof EvalRepairOutputSchema>;
