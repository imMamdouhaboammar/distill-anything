import type { SignalBundle } from "../../schemas/signal-bundle";
import { PatternMiningOutputSchema, type CandidatePattern } from "../../schemas/pattern";
import type { ClusterCoverage, DroppedPatternLog, SemanticGroundingNote } from "../../schemas/report";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { formatCommitBlock } from "../02-signals/git-miner";
import { dedupePatterns, partitionCoreFiles, type FileCluster } from "./cluster";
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

function buildMinerUserPrompt(bundle: SignalBundle, groundingFeedback?: string): string {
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
): Promise<BundleMiningOutcome> {
  const invokeLlm = params.llmCall ?? callStructuredLlm;
  let feedback: string | undefined;
  let lastDropped: DroppedPatternLog[] = [];
  let totalExtracted = 0;
  let totalGroundingFailures = 0;
  const allDropped: DroppedPatternLog[] = [];
  let lastSummary = "";
  let lastConstraints: string[] = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const userPrompt = buildMinerUserPrompt(bundle, feedback);
    const { object } = await invokeLlm({
      stage: "miner",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      system: systemPrompt,
      prompt: userPrompt,
      schema: PatternMiningOutputSchema,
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
    lastDropped = grounded.dropped;
    totalGroundingFailures += grounded.groundingFailures;
    allDropped.push(...grounded.dropped);

    if (grounded.failureRate <= 0.5 && grounded.groundedPatterns.length > 0) {
      const semanticSkipped = params.skipSemanticGrounding ?? false;
      const semantic = semanticSkipped
        ? { kept: grounded.groundedPatterns, dropped: [], notes: [] }
        : await verifyPatternsSemantically({
            patterns: grounded.groundedPatterns,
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

async function mineClustered(
  params: MineParams,
  clusters: FileCluster[],
  systemPrompt: string,
): Promise<MiningResult> {
  const outcomes: BundleMiningOutcome[] = [];
  for (const cluster of clusters) {
    outcomes.push(await mineBundleView(params, clusterBundleView(params.bundle, cluster), systemPrompt));
  }

  const succeeded = outcomes.filter((o) => o.succeeded);
  if (succeeded.length === 0) {
    const last = outcomes[outcomes.length - 1];
    throw new GroundingFailureError(
      `Grounding failed on retry (${last?.lastDroppedCount ?? 0} patterns dropped).`,
    );
  }

  const preDedupe: CandidatePattern[] = [];
  const clusterOf = new Map<CandidatePattern, number>();
  outcomes.forEach((outcome, i) => {
    if (!outcome.succeeded) return;
    for (const pattern of outcome.groundedPatterns) {
      preDedupe.push(pattern);
      clusterOf.set(pattern, i);
    }
  });
  const groundedPatterns = dedupePatterns(preDedupe);

  const coverage: ClusterCoverage[] = clusters.map((cluster, i) => {
    const outcome = outcomes[i];
    return {
      name: cluster.name,
      files: cluster.files.length,
      candidates: outcome?.totalExtracted ?? 0,
      grounded: groundedPatterns.filter((p) => clusterOf.get(p) === i).length,
      dropped: outcome?.dropped.length ?? 0,
    };
  });

  const first = succeeded[0];
  const constraints: string[] = [];
  for (const outcome of succeeded) {
    for (const constraint of outcome.operatingConstraints) {
      if (!constraints.includes(constraint) && constraints.length < 5) constraints.push(constraint);
    }
  }

  return {
    repoDomainSummary: first?.repoDomainSummary ?? "",
    operatingConstraints: constraints,
    groundedPatterns,
    totalCandidatesExtracted: outcomes.reduce((sum, o) => sum + o.totalExtracted, 0),
    groundingFailures: outcomes.reduce((sum, o) => sum + o.groundingFailures, 0),
    droppedByGrounder: outcomes.flatMap((o) => o.dropped),
    droppedBySemanticGrounder: outcomes.flatMap((o) => o.semanticDropped),
    semanticGroundingNotes: outcomes.flatMap((o) => o.semanticNotes),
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
