import type { SignalBundle } from "../../schemas/signal-bundle";
import { PatternMiningOutputSchema, type CandidatePattern } from "../../schemas/pattern";
import type { DroppedPatternLog, SemanticGroundingNote } from "../../schemas/report";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { formatCommitBlock } from "../02-signals/git-miner";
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

/** Runs Stage 3 Pattern Mining with one automatic grounding-repair retry if >50% fail. */
export async function minePatterns(params: {
  bundle: SignalBundle;
  analysisRoot: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm;
  skipSemanticGrounding?: boolean;
}): Promise<MiningResult> {
  const systemPrompt = loadPromptTemplate("miner-system.md");
  const invokeLlm = params.llmCall ?? callStructuredLlm;
  let feedback: string | undefined;
  let lastDropped: DroppedPatternLog[] = [];
  let totalExtracted = 0;
  let totalGroundingFailures = 0;
  const allDropped: DroppedPatternLog[] = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const userPrompt = buildMinerUserPrompt(params.bundle, feedback);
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
    const hasSourceFiles = params.bundle.files.some((f) => f.bucket === "core_architecture");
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
            analysisRoot: params.analysisRoot,
            modelId: params.modelId,
            reasoningEffort: params.reasoningEffort,
            codexPath: params.codexPath,
            budget: params.budget,
            llmCall: params.llmCall,
          });
      return {
        repoDomainSummary: object.repoDomainSummary,
        operatingConstraints: object.operatingConstraints,
        groundedPatterns: semantic.kept,
        totalCandidatesExtracted: totalExtracted,
        groundingFailures: totalGroundingFailures,
        droppedByGrounder: allDropped,
        droppedBySemanticGrounder: semantic.dropped,
        semanticGroundingNotes: semantic.notes,
        semanticGroundingSkipped: semanticSkipped,
      };
    }

    if (attempt === 0) {
      feedback = grounded.errorSummary || "All citations failed verification against disk files.";
    }
  }

  throw new GroundingFailureError(
    `Grounding failed on retry (${lastDropped.length} patterns dropped).`,
  );
}
