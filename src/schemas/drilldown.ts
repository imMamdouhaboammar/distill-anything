import { z } from "zod";

/** One fetch the miner asks for during a drill-down round. */
export const DrillDownRequestSchema = z.object({
  filePath: z.string().min(1),
  symbol: z.string().min(1).optional(),
});

/** Structured output of a drill-down fetch-request call. */
export const DrillDownFetchOutputSchema = z.object({
  requests: z.array(DrillDownRequestSchema),
});

export type DrillDownRequest = z.infer<typeof DrillDownRequestSchema>;
