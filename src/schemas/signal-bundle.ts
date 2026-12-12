import { z } from "zod";
import { RepoProfileSchema } from "./repo-profile";

export const ScoreBreakdownSchema = z.object({
  fanIn: z.number().int().nonnegative(),
  craftDensity: z.number().nonnegative(),
  callDepth: z.number().int().nonnegative(),
  exportedTypes: z.number().int().nonnegative(),
  typePenalty: z.number().nonnegative(),
  boilerplatePenalty: z.number().nonnegative(),
});

export const SignalFileSchema = z.object({
  path: z.string(),
  bucket: z.enum(["core_architecture", "edge_case_test", "architecture_doc"]),
  language: z.string(),
  score: z.number(),
  fanIn: z.number().int().nonnegative(),
  // Core-architecture files record how their score was composed so
  // selection decisions stay auditable; other buckets omit it.
  scoreBreakdown: ScoreBreakdownSchema.optional(),
  tokenCount: z.number().int().positive(),
  truncated: z.boolean(),
  numberedContent: z.string(),
  /** How the file entered the bundle: whole, chunked to functions, or signature-truncated. */
  inclusion: z.enum(["whole", "chunked", "signature_truncated"]).optional(),
  /** Number of function bodies kept when inclusion is "chunked". */
  functionsKept: z.number().int().nonnegative().optional(),
});

export const SignalCommitSchema = z.object({
  sha: z.string(),
  date: z.string(),
  subject: z.string(),
  body: z.string(),
  score: z.number(),
  tokenCount: z.number().int().positive(),
  diff: z.string(),
});

export const TypeInvariantKindSchema = z.enum([
  "state_machine",
  "phantom_type",
  "sealed_hierarchy",
  "validated_newtype",
]);

export const TypeInvariantSchema = z.object({
  kind: TypeInvariantKindSchema,
  name: z.string(),
  file: z.string(),
  language: z.string(),
  line: z.number().int().positive(),
  /** Verbatim declaration lines starting at `line`, citable like source files. */
  evidence: z.array(z.string()).min(1),
  /** Related transition/validation/usage sites with verbatim line text. */
  sites: z.array(
    z.object({
      file: z.string(),
      line: z.number().int().positive(),
      text: z.string(),
    }),
  ),
  /** Word-boundary references to the type name across source files. */
  usageCount: z.number().int().nonnegative(),
});

export const TypeInvariantsSectionSchema = z.object({
  items: z.array(TypeInvariantSchema),
  totalTokens: z.number().int().nonnegative(),
  truncated: z.number().int().nonnegative(),
});

/** Deep-history hotspot summary recorded when git mining runs. */
export const GitHistorySchema = z.object({
  /** Commits scanned from (possibly deepened) metadata history. */
  depth: z.number().int().nonnegative(),
  hotspotFiles: z.array(
    z.object({
      path: z.string(),
      /** Fix-subject commits touching the file across the scanned history. */
      churn: z.number().int().nonnegative(),
      /** Stage 2 craft density for the file (complexity proxy). */
      complexity: z.number().nonnegative(),
    }),
  ),
});

/** A proven anti-pattern mined from reverts, hotfixes, or mechanism removals. */
export const BattleScarSchema = z.object({
  kind: z.enum(["revert", "hotfix", "replacement"]),
  triedSubject: z.string(),
  triedSha: z.string(),
  failureContext: z.string(),
  revertSha: z.string().optional(),
  replacementSha: z.string().optional(),
  replacementSubject: z.string().optional(),
  files: z.array(z.string()),
});

export const CorridorViaSchema = z.enum([
  "package_export",
  "cli",
  "entry_file",
  "http_route",
  "integration_test",
]);

export const CorridorHopSchema = z.object({
  file: z.string(),
  line: z.number().int().positive(),
  symbol: z.string(),
  kind: z.enum(["fn", "method"]),
  signature: z.string(),
});

export const CorridorEntrypointSchema = CorridorHopSchema.extend({
  via: CorridorViaSchema,
});

/** Ordered entrypoint -> leaf call trace through the symbol call graph. */
export const ExecutionCorridorSchema = z.object({
  entrypoint: CorridorEntrypointSchema,
  hops: z.array(CorridorHopSchema).min(2),
  filesTouched: z.array(z.string()),
  /** Summed control-flow + craft nodes across hops; drives ranking. */
  complexity: z.number().int().nonnegative(),
  tokenCount: z.number().int().nonnegative(),
});

export const SignalBundleSchema = z.object({
  profile: RepoProfileSchema,
  totalTokens: z.number().int().nonnegative(),
  files: z.array(SignalFileSchema),
  commits: z.array(SignalCommitSchema),
  /** Execution corridors traced from entrypoints; omitted when none qualify. */
  corridors: z.array(ExecutionCorridorSchema).optional(),
  /** Compact repo map for drill-down fetch requests; present only with --drill-down. */
  skeleton: z
    .object({
      files: z.array(
        z.object({
          path: z.string(),
          language: z.string(),
          symbols: z.array(
            z.object({
              name: z.string(),
              signature: z.string(),
              startLine: z.number().int().positive(),
            }),
          ),
          docLines: z.array(z.string()),
        }),
      ),
      totalTokens: z.number().int().nonnegative(),
      truncatedFiles: z.number().int().nonnegative(),
    })
    .optional(),
  /** Type-level design invariants (state machines, phantom types, sealed
   * hierarchies, validated newtypes) extracted as mining evidence. */
  invariants: TypeInvariantsSectionSchema.optional(),
  gitHistory: GitHistorySchema.optional(),
  battleScars: z.array(BattleScarSchema).optional(),
  graveyardScannedDepth: z.number().int().nonnegative().optional(),
});

export type SignalFile = z.infer<typeof SignalFileSchema>;
export type ScoreBreakdown = z.infer<typeof ScoreBreakdownSchema>;
export type SignalCommit = z.infer<typeof SignalCommitSchema>;
export type TypeInvariantKind = z.infer<typeof TypeInvariantKindSchema>;
export type TypeInvariant = z.infer<typeof TypeInvariantSchema>;
export type TypeInvariantsSection = z.infer<typeof TypeInvariantsSectionSchema>;
export type GitHistory = z.infer<typeof GitHistorySchema>;
export type BattleScar = z.infer<typeof BattleScarSchema>;
export type CorridorVia = z.infer<typeof CorridorViaSchema>;
export type CorridorHop = z.infer<typeof CorridorHopSchema>;
export type CorridorEntrypoint = z.infer<typeof CorridorEntrypointSchema>;
export type ExecutionCorridor = z.infer<typeof ExecutionCorridorSchema>;
export type SignalBundle = z.infer<typeof SignalBundleSchema>;
export type RepoSkeleton = NonNullable<SignalBundle["skeleton"]>;
export type SkeletonFile = RepoSkeleton["files"][number];
