import { z } from "zod";
import type { ExecutionCorridor, SignalBundle } from "../../schemas/signal-bundle";
import { CandidatePatternSchema, PatternMiningOutputSchema, TestPatternMiningOutputSchema, type CandidatePattern } from "../../schemas/pattern";
import type { ClusterCoverage, ClusterGapPass, CorridorSummary, DroppedPatternLog, DrillDownReport, SemanticGroundingNote } from "../../schemas/report";
import { BudgetExceededError, type BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { formatCommitBlock } from "../02-signals/git-miner";
import { renderInvariantsSection } from "../02-signals/invariants";
import { formatCorridorBlock, summarizeCorridors } from "../02-signals/corridors";
import { dedupePatterns, normalizedTitleKey, partitionCoreFiles, type FileCluster } from "./cluster";
import type { DiscoveredFile } from "../01-ingest";
import { runDrillDown } from "./drilldown";
import { groundCandidatePatterns } from "./grounder";
import { edgeCaseTestEvidence, type EdgeCaseTestEvidence } from "../04-novelty/breakage-prover";
import { verifyPatternsSemantically } from "./semantic-grounder";
import { mineDocConflicts, type DocClaimStats } from "./doc-conflicts";
import type { DocConflictFinding } from "../../schemas/doc-conflicts";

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
  /** Grounded patterns kept per evidence class, after cross-pass dedupe. */
  evidenceCounts: { source: number; test: number };
  /** IDs of source patterns a test-derived duplicate corroborated. */
  testCorroborations: string[];
  testMiningSkippedForBudget?: boolean;
  /** Type/state invariants detected in Stage 2; present when the bundle carried them. */
  invariantsDetected?: { count: number; kinds: string[] };
  /** Verified doc-vs-code contradictions; present when the doc-conflict pass ran. */
  docConflicts?: DocConflictFinding[];
  /** Doc-claim accounting from the doc-conflict pass. */
  docClaimStats?: DocClaimStats;
  docConflictsSkippedForBudget?: boolean;
  /** Per-cluster coverage; present only when clustered mining ran. */
  clusters?: ClusterCoverage[];
  /** Drill-down fetch accounting; present only when drill-down ran. */
  drillDown?: DrillDownReport;
  /** Execution corridors presented to the miner, when the bundle carried any. */
  corridors?: CorridorSummary[];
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
  /** Skip the test-evidence mining pass even when the bundle has tests. */
  skipTestMining?: boolean;
  /** Skip the doc-vs-code conflict pass over architecture docs. */
  skipDocConflicts?: boolean;
  /** Let the miner request bounded fetches from the repo skeleton first. */
  drillDown?: boolean;
  drillDownFiles?: readonly DiscoveredFile[];
  /** Rendered drill-down fetches shared by every mining call. */
  drillDownSection?: string;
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

/** Renders the corridors visible to one bundle view; empty when none. */
function renderCorridorsSection(corridors: ExecutionCorridor[]): string | undefined {
  if (corridors.length === 0) return undefined;
  return corridors.map((corridor, i) => formatCorridorBlock(corridor, i + 1)).join("\n\n");
}

function buildMinerUserPrompt(
  bundle: SignalBundle,
  groundingFeedback?: string,
  gapContext?: string,
  drillDownSection?: string,
  corridorsSection?: string,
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

  const invariantsSection = bundle.invariants ? renderInvariantsSection(bundle.invariants) : undefined;

  return renderTemplate(userTemplate, {
    repoName: bundle.profile.repoName,
    primaryLanguage: bundle.profile.primaryLanguage,
    maturityClassification: bundle.profile.maturity.classification,
    subpath: bundle.profile.subpath,
    groundingFeedback,
    gapContext,
    filesSection,
    invariantsSection,
    corridorsSection,
    drillDownSection,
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
    // Cluster views see only corridors touching their files; the full
    // bundle view sees every corridor (hops may run through unselected
    // files whose signatures the trace still carries).
    const viewPaths = new Set(bundle.files.map((f) => f.path));
    const visibleCorridors = (bundle.corridors ?? []).filter(
      (corridor) =>
        bundle === params.bundle || corridor.hops.some((hop) => viewPaths.has(hop.file)),
    );
    const userPrompt = buildMinerUserPrompt(
      bundle,
      feedback,
      options.gapContext,
      params.drillDownSection,
      renderCorridorsSection(visibleCorridors),
    );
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
    const grounded = groundCandidatePatterns(object.patterns.map((pattern) => ({ ...pattern, evidenceClass: "source" as const })), params.analysisRoot, {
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
            analysisRoot: params.analysisRoot,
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

interface MiningPassParams {
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  analysisRoot: string;
  invokeLlm: typeof callStructuredLlm;
}

interface MiningPassResult<S extends z.ZodTypeAny> {
  /** Output of the successful attempt; undefined when the pass failed. */
  object: z.infer<S> | undefined;
  groundedPatterns: CandidatePattern[];
  totalExtracted: number;
  groundingFailures: number;
  dropped: DroppedPatternLog[];
  failed: boolean;
  lastDroppedCount: number;
}

const SIGNATURE_LINE =
  /^\s*(export|function|class|interface|type|const|let|var|def|fn|pub|struct|enum|trait|impl|async)\b/;

/**
 * Compact declaration context for the test pass: core file paths plus their
 * declaration lines, so the miner knows what the tests exercise without
 * re-sending whole source files.
 */
function buildSignaturesSection(bundle: SignalBundle): string {
  const coreFiles = bundle.files.filter((f) => f.bucket === "core_architecture");
  if (coreFiles.length === 0) return "_No core source files in bundle._";
  return coreFiles
    .map((f) => {
      const declarations = f.numberedContent
        .split("\n")
        .map((line) => line.replace(/^\d+ \| /, ""))
        .filter((line) => SIGNATURE_LINE.test(line))
        .slice(0, 20);
      const body = declarations.length > 0 ? declarations.join("\n") : "(no declarations extracted)";
      return `### ${f.path} (${f.language})\n${body}`;
    })
    .join("\n\n");
}

function buildTestMinerUserPrompt(bundle: SignalBundle, groundingFeedback?: string): string {
  const userTemplate = loadPromptTemplate("miner-tests-user.md");

  const testsSection = bundle.files
    .filter((f) => f.bucket === "edge_case_test")
    .map(
      (f) =>
        `### File: ${f.path} (${f.language}, bucket=${f.bucket}, fanIn=${f.fanIn})\n\`\`\`${f.language}\n${f.numberedContent}\n\`\`\``,
    )
    .join("\n\n");

  return renderTemplate(userTemplate, {
    repoName: bundle.profile.repoName,
    primaryLanguage: bundle.profile.primaryLanguage,
    maturityClassification: bundle.profile.maturity.classification,
    subpath: bundle.profile.subpath,
    groundingFeedback,
    testsSection,
    signaturesSection: buildSignaturesSection(bundle),
  });
}

/**
 * One mining pass with a single grounding-repair retry when >50% of
 * candidates fail. Never throws on grounding failure; the caller decides
 * whether failure is fatal (source pass) or tolerated (test pass).
 * `requireTestCitation` additionally rejects grounded candidates that cite
 * no test file, counting them as grounding failures so the retry feedback
 * can ask for test assertions.
 */
async function runMiningPass<S extends z.ZodTypeAny>(
  params: MiningPassParams & {
    systemPrompt: string;
    buildPrompt: (groundingFeedback?: string) => string;
    schema: S;
    extractPatterns: (object: z.infer<S>) => CandidatePattern[];
    requireSourceCitation: boolean;
    allowedTestPaths?: ReadonlySet<string>;
    acceptEmpty: boolean;
  },
): Promise<MiningPassResult<S>> {
  let feedback: string | undefined;
  let lastDropped: DroppedPatternLog[] = [];
  let totalExtracted = 0;
  let totalGroundingFailures = 0;
  const allDropped: DroppedPatternLog[] = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const { object } = await params.invokeLlm({
      stage: "miner",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      system: params.systemPrompt,
      prompt: params.buildPrompt(feedback),
      schema: params.schema,
      maxOutputTokens: 4096,
      budget: params.budget,
    });

    const candidates = params.extractPatterns(object);
    totalExtracted += candidates.length;

    if (candidates.length === 0 && params.acceptEmpty) {
      return {
        object,
        groundedPatterns: [],
        totalExtracted,
        groundingFailures: totalGroundingFailures,
        dropped: allDropped,
        failed: false,
        lastDroppedCount: 0,
      };
    }

    const grounded = groundCandidatePatterns(candidates, params.analysisRoot, {
      requireSourceCitation: params.requireSourceCitation,
    });
    const dropped = [...grounded.dropped];
    let kept = grounded.groundedPatterns;
    if (params.allowedTestPaths) {
      const allowed = params.allowedTestPaths;
      kept = [];
      for (const pattern of grounded.groundedPatterns) {
        if (pattern.citations.length > 0 && pattern.citations.every((c) => allowed.has(c.filePath))) {
          kept.push(pattern);
        } else {
          dropped.push({
            patternId: pattern.id,
            title: pattern.title,
            stage: "grounder",
            reason:
              "Test-evidence candidate must cite only test files supplied in this bundle.",
          });
        }
      }
    }
    lastDropped = dropped;
    totalGroundingFailures += dropped.length;
    allDropped.push(...dropped);

    const failureRate = candidates.length > 0 ? dropped.length / candidates.length : 1;
    if (failureRate <= 0.5 && kept.length > 0) {
      return {
        object,
        groundedPatterns: kept,
        totalExtracted,
        groundingFailures: totalGroundingFailures,
        dropped: allDropped,
        failed: false,
        lastDroppedCount: lastDropped.length,
      };
    }

    if (attempt === 0) {
      const testCitationHint = params.allowedTestPaths
        ? "\nTest-evidence patterns must cite test files (test name plus assertions), not source files."
        : "";
      feedback =
        (grounded.errorSummary || "All citations failed verification against disk files.") +
        testCitationHint;
    }
  }

  return {
    object: undefined,
    groundedPatterns: [],
    totalExtracted,
    groundingFailures: totalGroundingFailures,
    dropped: allDropped,
    failed: true,
    lastDroppedCount: lastDropped.length,
  };
}

function uniquePatternId(id: string, usedIds: Set<string>): string {
  if (!usedIds.has(id)) return id;
  let candidate = `${id}-test`;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${id}-test-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/**
 * Merges test-derived candidates into the source-mined set. A test
 * candidate duplicating a source pattern (same normalized title and
 * category) is dropped in favor of the source-evidenced one and recorded
 * as corroboration; ID collisions across passes are renamed so pattern
 * IDs stay unique within the skill.
 */
function mergeTestPatterns(
  sourcePatterns: CandidatePattern[],
  testPatterns: CandidatePattern[],
): { merged: CandidatePattern[]; corroborations: string[] } {
  const byKey = new Map<string, CandidatePattern>();
  const usedIds = new Set<string>();
  for (const pattern of sourcePatterns) {
    byKey.set(normalizedTitleKey(pattern), pattern);
    usedIds.add(pattern.id);
  }

  const merged = [...sourcePatterns];
  const corroborations = new Set<string>();
  const seenTests = new Set<string>();
  for (const pattern of testPatterns) {
    const existing = byKey.get(normalizedTitleKey(pattern));
    if (existing) {
      corroborations.add(existing.id);
      continue;
    }
    const key = normalizedTitleKey(pattern);
    if (seenTests.has(key)) continue;
    seenTests.add(key);
    const id = uniquePatternId(pattern.id, usedIds);
    const kept = id === pattern.id ? pattern : { ...pattern, id };
    usedIds.add(id);
    merged.push(kept);
  }
  return { merged, corroborations: [...corroborations] };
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
    evidenceCounts: { source: groundedPatterns.length, test: 0 },
    testCorroborations: [],
    clusters: coverage,
  };
}

/** Runs Stage 3 Pattern Mining with one automatic grounding-repair retry if >50% fail. */
async function mineSourcePatterns(params: MineParams): Promise<MiningResult> {
  let drillDownReport: DrillDownReport | undefined;
  if (params.drillDown && params.bundle.skeleton) {
    const drill = await runDrillDown({
      bundle: params.bundle,
      discoveredFiles: params.drillDownFiles ?? [],
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      budget: params.budget,
      llmCall: params.llmCall,
    });
    drillDownReport = drill.report;
    if (drill.section.length > 0) {
      params = { ...params, drillDownSection: drill.section };
    }
  }
  const result = await minePatternsInner(params);
  const withDrillDown = drillDownReport ? { ...result, drillDown: drillDownReport } : result;
  const corridors = params.bundle.corridors ?? [];
  return corridors.length > 0
    ? { ...withDrillDown, corridors: summarizeCorridors(corridors) }
    : withDrillDown;
}

async function minePatternsInner(params: MineParams): Promise<MiningResult> {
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
      evidenceCounts: { source: outcome.groundedPatterns.length, test: 0 },
      testCorroborations: [],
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
    evidenceCounts: { source: outcome.groundedPatterns.length, test: 0 },
    testCorroborations: [],
  };
}

/**
 * Runs Stage 3 Pattern Mining: source-evidence mining (clustered or
 * single-bundle) followed by the test-evidence pass over edge-case tests.
 * Test-derived patterns merge into the source set with dedupe/corroboration;
 * a failed test pass is tolerated (its drops are recorded, the source
 * result stands).
 */
async function minePatternsCore(params: MineParams): Promise<MiningResult> {
  const sourceBase = await mineSourcePatterns(params);
  const invariantsDetected = params.bundle.invariants
    ? {
        count: params.bundle.invariants.items.length,
        kinds: [...new Set(params.bundle.invariants.items.map((i) => i.kind))].sort(),
      }
    : undefined;
  const source = invariantsDetected ? { ...sourceBase, invariantsDetected } : sourceBase;
  const sourcePatterns = source.groundedPatterns.map((p) => ({
    ...p,
    evidenceClass: "source" as const,
  }));

  const hasTests = params.bundle.files.some((f) => f.bucket === "edge_case_test");
  if (!hasTests || params.skipTestMining) {
    return {
      ...source,
      groundedPatterns: sourcePatterns,
      evidenceCounts: { source: sourcePatterns.length, test: 0 },
      testCorroborations: [],
    };
  }

  try {
    const testPass = await runMiningPass({
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      budget: params.budget,
      analysisRoot: params.analysisRoot,
      invokeLlm: params.llmCall ?? callStructuredLlm,
      systemPrompt: loadPromptTemplate("miner-tests-system.md"),
      buildPrompt: (feedback) => buildTestMinerUserPrompt(params.bundle, feedback),
      schema: TestPatternMiningOutputSchema,
      extractPatterns: (object) => object.patterns.map((pattern) => ({ ...pattern, evidenceClass: "test" as const })),
      requireSourceCitation: false,
      allowedTestPaths: new Set(params.bundle.files.filter((f) => f.bucket === "edge_case_test").map((f) => f.path)),
      acceptEmpty: true,
    });

    const semanticSkipped = params.skipSemanticGrounding ?? false;
    const semantic =
      semanticSkipped || testPass.groundedPatterns.length === 0
        ? { kept: testPass.groundedPatterns, dropped: [], notes: [] }
        : await verifyPatternsSemantically({
            patterns: testPass.groundedPatterns,
            analysisRoot: params.analysisRoot,
            modelId: params.modelId,
            reasoningEffort: params.reasoningEffort,
            codexPath: params.codexPath,
            budget: params.budget,
            llmCall: params.llmCall,
          });
    const testPatterns = semantic.kept.map((p) => ({ ...p, evidenceClass: "test" as const }));

    const { merged, corroborations } = mergeTestPatterns(sourcePatterns, testPatterns);

    return {
      ...source,
      groundedPatterns: merged,
      totalCandidatesExtracted: source.totalCandidatesExtracted + testPass.totalExtracted,
      groundingFailures: source.groundingFailures + testPass.groundingFailures,
      droppedByGrounder: [...source.droppedByGrounder, ...testPass.dropped],
      droppedBySemanticGrounder: [...source.droppedBySemanticGrounder, ...semantic.dropped],
      semanticGroundingNotes: [...source.semanticGroundingNotes, ...semantic.notes],
      evidenceCounts: {
        source: merged.filter((p) => p.evidenceClass === "source").length,
        test: merged.filter((p) => p.evidenceClass === "test").length,
      },
      testCorroborations: corroborations,
    };
  } catch (error) {
    if (!(error instanceof BudgetExceededError)) throw error;
    return {
      testMiningSkippedForBudget: true,
      ...source,
      groundedPatterns: sourcePatterns,
      evidenceCounts: { source: sourcePatterns.length, test: 0 },
      testCorroborations: [],
    };
  }
}

/**
 * Stage 3 entry point: pattern mining, then the doc-vs-code conflict pass
 * over the bundle's architecture docs (issue #207). Findings are verified
 * facts recorded alongside the patterns; they never enter novelty gating.
 * The doc pass runs last so patterns keep budget priority.
 */
export async function minePatterns(params: MineParams): Promise<MiningResult> {
  const result = await minePatternsCore(params);
  if (params.skipDocConflicts) return result;
  const doc = await mineDocConflicts({
    bundle: params.bundle,
    analysisRoot: params.analysisRoot,
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    codexPath: params.codexPath,
    budget: params.budget,
    llmCall: params.llmCall,
  });
  return {
    ...result,
    docConflicts: doc.findings,
    docClaimStats: doc.stats,
    ...(doc.skippedForBudget ? { docConflictsSkippedForBudget: true } : {}),
  };
}
