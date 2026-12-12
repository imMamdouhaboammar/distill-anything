import { z } from "zod";

export const RoutingRouteSchema = z.object({
  antiTrigger: z.string(),
  clause: z.string(),
  insteadUsePatternId: z.string().nullable(),
  insteadUseTitle: z.string().nullable(),
  insteadUseReference: z.string().nullable(),
  score: z.number().nullable(),
  reason: z.enum(["trigger-overlap", "unlinked"]),
});

export const RoutingIndexPatternSchema = z.object({
  patternId: z.string(),
  title: z.string(),
  reference: z.string(),
  routes: z.array(RoutingRouteSchema),
});

/** Compiler-side route-away metadata: skill-level anti-triggers plus per-pattern instead-use targets. */
export const RoutingIndexSchema = z.object({
  version: z.literal(1),
  antiTriggers: z.array(z.string()),
  antiTriggerSummary: z.string(),
  patterns: z.array(RoutingIndexPatternSchema),
});

export type RoutingRoute = z.infer<typeof RoutingRouteSchema>;
export type RoutingIndexPattern = z.infer<typeof RoutingIndexPatternSchema>;
export type RoutingIndex = z.infer<typeof RoutingIndexSchema>;
