import type { z } from "zod";
import type { SignalBundle } from "../../schemas/signal-bundle";
import {
  PatternMiningOutputSchema,
  TestPatternMiningOutputSchema,
  type CandidatePattern,
} from "../../schemas/pattern";
import type { ClusterCoverage, DroppedPatternLog, SemanticGroundingNote } from "../../schemas/report";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { formatCommitBlock } from "../02-signals/git-miner";
import { isTestFilePath } from "../01-ingest";
import { dedupePatterns, partitionCoreFiles, type FileCluster } from "./cluster";
import { groundCandidatePatterns } from "./grounder";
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
  /** Grounded patterns kept per evidence class, after cross-pass dedupe. */
  evidenceCounts: { source: number; test: number };
  /** IDs of source patterns a test-derived duplicate corroborated. */
  testCorroborations: string[];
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
  /** Skip the test-evidence mining pass even when the bundle has tests. */
  skipTestMining?: boolean;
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
    requireTestCitation: boolean;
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
    if (params.requireTestCitation) {
      kept = [];
      for (const pattern of grounded.groundedPatterns) {
        if (pattern.citations.some((c) => isTestFilePath(c.filePath))) {
          kept.push(pattern);
        } else {
          dropped.push({
            patternId: pattern.id,
            title: pattern.title,
            stage: "grounder",
            reason:
              "Test-evidence candidate cites no test file; at least one citation must point to a test assertion.",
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
      const testCitationHint = params.requireTestCitation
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

function dedupeKey(pattern: CandidatePattern): string {
  const normalizedTitle = pattern.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  return `${normalizedTitle}|${pattern.category}`;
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
    byKey.set(dedupeKey(pattern), pattern);
    usedIds.add(pattern.id);
  }

  const merged = [...sourcePatterns];
  const corroborations: string[] = [];
  for (const pattern of testPatterns) {
    const existing = byKey.get(dedupeKey(pattern));
    if (existing) {
      corroborations.push(existing.id);
      continue;
    }
    const id = uniquePatternId(pattern.id, usedIds);
    const kept = id === pattern.id ? pattern : { ...pattern, id };
    usedIds.add(id);
    byKey.set(dedupeKey(kept), kept);
    merged.push(kept);
  }
  return { merged, corroborations };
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
    evidenceCounts: { source: groundedPatterns.length, test: 0 },
    testCorroborations: [],
    clusters: coverage,
  };
}

/** Source-evidence mining: clustered or single-bundle, per params. */
async function mineSourcePatterns(params: MineParams): Promise<MiningResult> {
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
export async function minePatterns(params: MineParams): Promise<MiningResult> {
  const source = await mineSourcePatterns(params);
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
    extractPatterns: (object) => object.patterns,
    requireSourceCitation: false,
    requireTestCitation: true,
    acceptEmpty: true,
  });

  const semanticSkipped = params.skipSemanticGrounding ?? false;
  const semantic =
    semanticSkipped || testPass.groundedPatterns.length === 0
      ? { kept: testPass.groundedPatterns, dropped: [], notes: [] }
      : await verifyPatternsSemantically({
          patterns: testPass.groundedPatterns,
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
}
