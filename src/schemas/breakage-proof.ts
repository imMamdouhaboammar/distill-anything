import { z } from "zod";

/**
 * Counterfactual breakage proof (issue #188): after a pattern passes the
 * novelty threshold, a prover must name a concrete scenario where the
 * baseline approach violates a correctness invariant or an operating-
 * constraint budget and the repo mechanism does not.
 */
export const BreakageProverOutputSchema = z
  .object({
    hasBreakageCase: z
      .boolean()
      .describe(
        "true only when a concrete scenario separates the baseline from the repo mechanism: a specific input state, interleaving, or resource-budget violation.",
      ),
    kind: z.enum(["correctness", "resource_budget"]),
    scenario: z
      .string()
      .max(2000)
      .describe(
        "The concrete counterfactual: input state, interleaving, or load under which the baseline breaks. Empty when hasBreakageCase is false.",
      ),
    violatedInvariant: z
      .string()
      .max(500)
      .describe(
        "The correctness invariant or operating-constraint budget the baseline violates in the scenario. A budget must quote one of the stated operating constraints, never an invented one. Empty when hasBreakageCase is false.",
      ),
    corroboratingTest: z
      .string()
      .min(1)
      .max(300)
      .optional()
      .describe(
        "Name or path of an edge-case test from the supplied test evidence that encodes the same failure, when one exists. Omit when none does.",
      ),
    reasoning: z
      .string()
      .min(20)
      .max(1000)
      .describe("One or two sentences: why the scenario separates the approaches, or why none could be stated."),
  });

/** Breakage case recorded on a kept pattern's audit. */
export const BreakageCaseSchema = z.object({
  kind: z.enum(["correctness", "resource_budget"]).optional(),
  scenario: z.string().min(20).max(2000),
  violatedInvariant: z.string().min(1).max(500),
  corroboratingTest: z.string().min(1).max(300).optional(),
  corroboration: z
    .enum(["reference_found", "unverified", "none"])
    .describe(
      "reference_found: a matching test reference is present; no execution or semantic validation is implied. unverified: a test was named but not found. none: no test named.",
    ),
});

export type BreakageProverOutput = z.infer<typeof BreakageProverOutputSchema>;
export type BreakageCase = z.infer<typeof BreakageCaseSchema>;
