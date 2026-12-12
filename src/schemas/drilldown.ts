import { z } from "zod";

/** One fetch the miner asks for during a drill-down round. */
export const DrillDownRequestSchema = z.object({
  filePath: z.string().min(1).max(1024),
  symbol: z.string().min(1).max(256).optional(),
});

/** Structured output of a drill-down fetch-request call. */
export const DrillDownFetchOutputSchema = z.object({
  requests: z.array(DrillDownRequestSchema).max(16),
});

export type DrillDownRequest = z.infer<typeof DrillDownRequestSchema>;
