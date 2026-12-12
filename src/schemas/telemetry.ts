import { z } from "zod";

/**
 * Local-only pattern usage telemetry. Events carry ids, an optional context
 * hash, and timestamps — never code, prompts, or user content. Recording is
 * opt-in (MCP tools, or `--telemetry` on a distill run) and nothing leaves
 * the machine.
 */
export const TelemetryEventTypeSchema = z.enum([
  "pattern_surfaced",
  "pattern_applied",
  "pattern_ignored",
]);

export const TelemetryEventSchema = z.object({
  type: TelemetryEventTypeSchema,
  patternId: z.string().min(1),
  skill: z.string().min(1),
  ts: z.string().datetime(),
  /** Opaque hash of the surfacing context, when the recorder provides one. */
  contextHash: z.string().min(1).optional(),
});

export type TelemetryEventType = z.infer<typeof TelemetryEventTypeSchema>;
export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;
