import { z } from "zod";
import type { SignalBundle } from "../../schemas/signal-bundle";
import { CandidatePatternSchema, PatternMiningOutputSchema, type CandidatePattern } from "../../schemas/pattern";
import type { ClusterCoverage, ClusterGapPass, DroppedPatternLog, SemanticGroundingNote } from "../../schemas/report";
import { BudgetExceededError, type BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { formatCommitBlock } from "../02-signals/git-miner";
import { dedupePatterns, normalizedTitleKey, partitionCoreFiles, type FileCluster } from "./cluster";
import { groundCandidatePatterns } from "./grounder";
import { edgeCaseTestEvidence, type EdgeCaseTestEvidence } from "../04-novelty/breakage-prover";
import { verifyPatternsSemantically } from "./semantic-grounder";

export class GroundingFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GroundingFailureError";
  }
}

export interface MiningResult {
  repoDomainSummary: string;
  operatingConstraints: string[];
  groundedPatterns: CandidatePattern[];
  totalCandidatesExtracted: number;
  groundingFailures: number;
  droppedByGrounder: DroppedPatternLog[];
  droppedBySemanticGrounder: DroppedPatternLog[];
  semanticGroundingNotes: SemanticGroundingNote[];
  semanticGroundingSkipped: boolean;
  /** Edge-case test evidence from the bundle, for breakage-proof corroboration. */
  edgeCaseTests: EdgeCaseTestEvidence[];
  /** Per-cluster coverage; present only when clustered mining ran. */
  clusters?: ClusterCoverage[];
}

interface MineParams {
  bundle: SignalBundle;
  analysisRoot: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm;
  /** Mine one call per subsystem cluster instead of one bundle-wide call. */
  clustered?: boolean;
  skipSemanticGrounding?: boolean;
}

interface BundleMiningOutcome {
  succeeded: boolean;
  repoDomainSummary: string;
  operatingConstraints: string[];
  groundedPatterns: CandidatePattern[];
  totalExtracted: number;
  groundingFailures: number;
  dropped: DroppedPatternLog[];
  lastDroppedCount: number;
  semanticDropped: DroppedPatternLog[];
  semanticNotes: SemanticGroundingNote[];
}

interface BundleViewOptions {
  gapContext?: string;
  maxAttempts?: number;
  requiredEvidencePaths?: ReadonlySet<string>;
}

const GapMiningOutputSchema = PatternMiningOutputSchema.extend({
  patterns: z.array(CandidatePatternSchema).max(12),
});

function buildMinerUserPrompt(
  bundle: SignalBundle,
  groundingFeedback?: string,
  gapContext?: string,
): string {
  const userTemplate = loadPromptTemplate("miner-user.md");

  const filesSection = bundle.files
    .map(
      (f) =>
        `### File: ${f.path} (${f.language}, bucket=${f.bucket}, fanIn=${f.fanIn})\n\`\`\`${f.language}\n${f.numberedContent}\n\`\`\``,
    )
    .join("\n\n");

  const commitsSection =
    bundle.commits.length > 0
      ? bundle.commits.map((c) => formatCommitBlock(c)).join("\n\n")
      : "_No high-signal git commits available._";

  return renderTemplate(userTemplate, {
    repoName: bundle.profile.repoName,
    primaryLanguage: bundle.profile.primaryLanguage,
    maturityClassification: bundle.profile.maturity.classification,
    subpath: bundle.profile.subpath,
    groundingFeedback,
    gapContext,
    filesSection,
    commitsSection,
  });
}

/**
 * Mines one bundle view with one automatic grounding-repair retry if >50%
 * fail. Never throws on grounding failure; the caller decides whether a
 * failed outcome is fatal (single-bundle mode) or just recorded (clustered).
 */
async function mineBundleView(
  params: MineParams,
  bundle: SignalBundle,
  systemPrompt: string,
  options: BundleViewOptions = {},
): Promise<BundleMiningOutcome> {
  const invokeLlm = params.llmCall ?? callStructuredLlm;
  const maxAttempts = options.maxAttempts ?? 2;
  let feedback: string | undefined;
  let lastDropped: DroppedPatternLog[] = [];
  let totalExtracted = 0;
  let totalGroundingFailures = 0;
  const allDropped: DroppedPatternLog[] = [];
  let lastSummary = "";
  let lastConstraints: string[] = [];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const userPrompt = buildMinerUserPrompt(bundle, feedback, options.gapContext);
    const { object } = await invokeLlm({
      stage: "miner",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      system: systemPrompt,
      prompt: userPrompt,
      schema: options.requiredEvidencePaths ? GapMiningOutputSchema : PatternMiningOutputSchema,
      maxOutputTokens: 4096,
      budget: params.budget,
    });

    totalExtracted += object.patterns.length;
    lastSummary = object.repoDomainSummary;
    lastConstraints = object.operatingConstraints;
    const hasSourceFiles = bundle.files.some((f) => f.bucket === "core_architecture");
    const grounded = groundCandidatePatterns(object.patterns, params.analysisRoot, {
      requireSourceCitation: hasSourceFiles,
    });
    const scopedDrops: DroppedPatternLog[] = [];
    const scoped = grounded.groundedPatterns.filter((pattern) => {
      const required = options.requiredEvidencePaths;
      if (!required || pattern.citations.some((citation) => required.has(citation.filePath))) return true;
      scopedDrops.push({
        stage: "grounder",
        patternId: pattern.id,
        title: pattern.title,
        reason: "No verified implementation citation in the re-mined cluster.",
      });
      return false;
    });
    lastDropped = [...grounded.dropped, ...scopedDrops];
    totalGroundingFailures += grounded.groundingFailures + scopedDrops.length;
    allDropped.push(...lastDropped);

    if (scoped.length > 0 && lastDropped.length / object.patterns.length <= 0.5) {
      const semanticSkipped = params.skipSemanticGrounding ?? false;
      const semantic = semanticSkipped
        ? { kept: scoped, dropped: [], notes: [] }
        : await verifyPatternsSemantically({
            patterns: scoped,
            modelId: params.modelId,
            reasoningEffort: params.reasoningEffort,
            codexPath: params.codexPath,
            budget: params.budget,
            llmCall: params.llmCall,
          });
      return {
        succeeded: true,
        repoDomainSummary: object.repoDomainSummary,
        operatingConstraints: object.operatingConstraints,
        groundedPatterns: semantic.kept,
        totalExtracted,
        groundingFailures: totalGroundingFailures,
        dropped: allDropped,
        lastDroppedCount: lastDropped.length,
        semanticDropped: semantic.dropped,
        semanticNotes: semantic.notes,
      };
    }

    if (attempt === 0) {
      feedback = grounded.errorSummary || "All citations failed verification against disk files.";
    }
  }

  return {
    succeeded: false,
    repoDomainSummary: lastSummary,
    operatingConstraints: lastConstraints,
    groundedPatterns: [],
    totalExtracted,
    groundingFailures: totalGroundingFailures,
    dropped: allDropped,
    lastDroppedCount: lastDropped.length,
    semanticDropped: [],
    semanticNotes: [],
  };
}

/** Bundle view for one cluster: its core files plus the shared context. */
function clusterBundleView(bundle: SignalBundle, cluster: FileCluster): SignalBundle {
  const shared = bundle.files.filter((f) => f.bucket !== "core_architecture");
  const files = [...cluster.files, ...shared];
  const totalTokens =
    files.reduce((sum, f) => sum + f.tokenCount, 0) +
    bundle.commits.reduce((sum, c) => sum + c.tokenCount, 0);
  return { ...bundle, files, totalTokens };
}

function collectGroundedPatterns(
  outcomes: ReadonlyArray<BundleMiningOutcome | undefined>,
): { patterns: CandidatePattern[]; clusterOf: Map<CandidatePattern, number> } {
  const patterns: CandidatePattern[] = [];
  const clusterOf = new Map<CandidatePattern, number>();
  outcomes.forEach((outcome, i) => {
    if (!outcome?.succeeded) return;
    for (const pattern of outcome.groundedPatterns) {
      patterns.push(pattern);
      clusterOf.set(pattern, i);
    }
  });
  return { patterns, clusterOf };
}

function countGroundedByCluster(
  patterns: CandidatePattern[],
  clusterOf: Map<CandidatePattern, number>,
  clusterCount: number,
): number[] {
  const counts = Array.from({ length: clusterCount }, () => 0);
  for (const pattern of patterns) {
    const index = clusterOf.get(pattern);
    if (index !== undefined) counts[index] = (counts[index] ?? 0) + 1;
  }
  return counts;
}

function buildGapContext(cluster: FileCluster, otherTitles: string[]): string {
  return [
    `Cluster: ${cluster.name}`,
    "",
    "Cluster files:",
    ...cluster.files.map((file) => `- ${file.path}`),
    "",
    "Patterns already found in other clusters:",
    ...(otherTitles.length > 0 ? otherTitles.map((title) => `- ${title}`) : ["- None"]),
  ].join("\n");
}

async function mineClustered(
  params: MineParams,
  clusters: FileCluster[],
  systemPrompt: string,
): Promise<MiningResult> {
  const firstOutcomes: BundleMiningOutcome[] = [];
  for (const cluster of clusters) {
    firstOutcomes.push(
      await mineBundleView(params, clusterBundleView(params.bundle, cluster), systemPrompt),
    );
  }

  const first = collectGroundedPatterns(firstOutcomes);
  const firstGrounded = dedupePatterns(first.patterns);
  const firstCounts = countGroundedByCluster(firstGrounded, first.clusterOf, clusters.length);
  const zeroYieldIndexes = clusters
    .map((_, i) => ((firstCounts[i] ?? 0) === 0 ? i : -1))
    .filter((i) => i >= 0);

  // One bounded gap attempt per zero-yield cluster. The prompt snapshot is
  // first-pass findings only, so later gap prompts do not drift as gap
  // results arrive. maxAttempts=1 keeps the gap pass to a single miner call;
  // disk and semantic grounding still run inside mineBundleView.
  const gapOutcomes: Array<BundleMiningOutcome | undefined> = clusters.map(() => undefined);
  let gapBudgetExhausted = false;
  for (const i of zeroYieldIndexes) {
    const cluster = clusters[i];
    if (!cluster) continue;
    const otherTitles = firstGrounded
      .filter((pattern) => first.clusterOf.get(pattern) !== i)
      .map((pattern) => pattern.title);
    try {
      gapOutcomes[i] = await mineBundleView(
        params,
        clusterBundleView(params.bundle, cluster),
        systemPrompt,
        {
          gapContext: buildGapContext(cluster, otherTitles),
          maxAttempts: 1,
          requiredEvidencePaths: new Set(cluster.files.map((file) => file.path)),
        },
      );
    } catch (error) {
      if (!(error instanceof BudgetExceededError) || firstGrounded.length === 0) throw error;
      gapBudgetExhausted = true;
      break;
    }
  }

  const gap = collectGroundedPatterns(gapOutcomes);
  const clusterOf = new Map([...first.clusterOf.entries(), ...gap.clusterOf.entries()]);
  const firstIds = new Set(firstGrounded.map((pattern) => pattern.id));
  const firstTitles = new Set(firstGrounded.map(normalizedTitleKey));
  const groundedPatterns = [...firstGrounded, ...dedupePatterns(gap.patterns.filter(
    (pattern) => !firstIds.has(pattern.id) && !firstTitles.has(normalizedTitleKey(pattern)),
  ))];
  const finalCounts = countGroundedByCluster(groundedPatterns, clusterOf, clusters.length);

  const allOutcomes = [
    ...firstOutcomes,
    ...gapOutcomes.filter((outcome): outcome is BundleMiningOutcome => outcome !== undefined),
  ];
  if (groundedPatterns.length === 0) {
    const last = allOutcomes[allOutcomes.length - 1];
    throw new GroundingFailureError(
      `Grounding failed on retry (${last?.lastDroppedCount ?? 0} patterns dropped).`,
    );
  }

  const coverage: ClusterCoverage[] = clusters.map((cluster, i) => {
    const firstOutcome = firstOutcomes[i];
    const gapOutcome = gapOutcomes[i];
    const attempted = gapOutcome !== undefined;
    const finalGrounded = finalCounts[i] ?? 0;
    const gapPass: ClusterGapPass = {
      attempted,
      newCandidates: gapOutcome?.totalExtracted ?? 0,
      newGrounded: attempted
        ? groundedPatterns.filter((pattern) => gap.clusterOf.get(pattern) === i).length
        : 0,
      stillZero: attempted && finalGrounded === 0,
      ...(!attempted && gapBudgetExhausted && zeroYieldIndexes.includes(i) ? { skippedReason: "budget" as const } : {}),
    };
    return {
      name: cluster.name,
      files: cluster.files.length,
      candidates: (firstOutcome?.totalExtracted ?? 0) + (gapOutcome?.totalExtracted ?? 0),
      grounded: finalGrounded,
      dropped: (firstOutcome?.dropped.length ?? 0) + (gapOutcome?.dropped.length ?? 0),
      gapPass,
    };
  });

  const succeeded = allOutcomes.filter((outcome) => outcome.succeeded);
  const firstSucceeded = succeeded[0];
  const constraints: string[] = [];
  for (const outcome of succeeded) {
    for (const constraint of outcome.operatingConstraints) {
      if (!constraints.includes(constraint) && constraints.length < 5) constraints.push(constraint);
    }
  }

  return {
    repoDomainSummary: firstSucceeded?.repoDomainSummary ?? "",
    operatingConstraints: constraints,
    groundedPatterns,
    totalCandidatesExtracted: allOutcomes.reduce((sum, outcome) => sum + outcome.totalExtracted, 0),
    groundingFailures: allOutcomes.reduce((sum, outcome) => sum + outcome.groundingFailures, 0),
    droppedByGrounder: allOutcomes.flatMap((outcome) => outcome.dropped),
    droppedBySemanticGrounder: allOutcomes.flatMap((outcome) => outcome.semanticDropped),
    semanticGroundingNotes: allOutcomes.flatMap((outcome) => outcome.semanticNotes),
    semanticGroundingSkipped: params.skipSemanticGrounding ?? false,
    edgeCaseTests: edgeCaseTestEvidence(params.bundle.files),
    clusters: coverage,
  };
}

/** Runs Stage 3 Pattern Mining with one automatic grounding-repair retry if >50% fail. */
export async function minePatterns(params: MineParams): Promise<MiningResult> {
  const systemPrompt = loadPromptTemplate("miner-system.md");

  if (params.clustered) {
    const coreFiles = params.bundle.files.filter((f) => f.bucket === "core_architecture");
    const clusters = partitionCoreFiles(coreFiles);
    if (clusters.length > 1) {
      return mineClustered(params, clusters, systemPrompt);
    }
    // One cluster (or none): fall through to the single-call path so mining
    // behavior is identical; coverage is synthesized from its outcome below.
    const outcome = await mineBundleView(params, params.bundle, systemPrompt);
    if (!outcome.succeeded) {
      throw new GroundingFailureError(
        `Grounding failed on retry (${outcome.lastDroppedCount} patterns dropped).`,
      );
    }
    return {
      repoDomainSummary: outcome.repoDomainSummary,
      operatingConstraints: outcome.operatingConstraints,
      groundedPatterns: outcome.groundedPatterns,
      totalCandidatesExtracted: outcome.totalExtracted,
      groundingFailures: outcome.groundingFailures,
      droppedByGrounder: outcome.dropped,
      droppedBySemanticGrounder: outcome.semanticDropped,
      semanticGroundingNotes: outcome.semanticNotes,
      semanticGroundingSkipped: params.skipSemanticGrounding ?? false,
      edgeCaseTests: edgeCaseTestEvidence(params.bundle.files),
      clusters: clusters.map((cluster) => ({
        name: cluster.name,
        files: cluster.files.length,
        candidates: outcome.totalExtracted,
        grounded: outcome.groundedPatterns.length,
        dropped: outcome.dropped.length,
      })),
    };
  }

  const outcome = await mineBundleView(params, params.bundle, systemPrompt);
  if (!outcome.succeeded) {
    throw new GroundingFailureError(
      `Grounding failed on retry (${outcome.lastDroppedCount} patterns dropped).`,
    );
  }
  return {
    repoDomainSummary: outcome.repoDomainSummary,
    operatingConstraints: outcome.operatingConstraints,
    groundedPatterns: outcome.groundedPatterns,
    totalCandidatesExtracted: outcome.totalExtracted,
    groundingFailures: outcome.groundingFailures,
    droppedByGrounder: outcome.dropped,
    droppedBySemanticGrounder: outcome.semanticDropped,
    semanticGroundingNotes: outcome.semanticNotes,
    semanticGroundingSkipped: params.skipSemanticGrounding ?? false,
    edgeCaseTests: edgeCaseTestEvidence(params.bundle.files),
  };
}
