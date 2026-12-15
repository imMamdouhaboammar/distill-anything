import { existsSync, readFileSync } from "node:fs";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { truncateToTokens } from "../../core/tokens";
import { PatternMiningOutputSchema } from "../../schemas/pattern";
import type { DroppedPatternLog } from "../../schemas/report";
import { GroundingFailureError, type MiningResult } from "./extract";
import { groundCandidatePatterns } from "./grounder";
import { verifyPatternsSemantically } from "./semantic-grounder";

const MAX_FINDINGS_TOKENS = 40_000;

export interface FromFindingsParams {
  findingsFile: string;
  repoName: string;
  primaryLanguage: string;
  analysisRoot?: string | undefined;
  allowUngrounded: boolean;
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm;
  skipSemanticGrounding?: boolean;
}

/**
 * Structures raw findings from a conversation into CandidatePattern[]
 * and grounds them against disk unless allowUngrounded is set.
 */
export async function extractPatternsFromFindings(params: FromFindingsParams): Promise<MiningResult> {
  if (!existsSync(params.findingsFile)) {
    throw new Error(`Findings file not found: ${params.findingsFile}`);
  }

  const rawContent = readFileSync(params.findingsFile, "utf8");
  if (rawContent.trim().length === 0) {
    throw new Error(`Findings file is empty: ${params.findingsFile}`);
  }

  const { text: findingsText } = truncateToTokens(rawContent, MAX_FINDINGS_TOKENS);
  const template = loadPromptTemplate("findings-structurer.md");
  const invokeLlm = params.llmCall ?? callStructuredLlm;
  const shouldGround = !params.allowUngrounded && Boolean(params.analysisRoot);
  const groundingMode = shouldGround ? "verified_disk" : "ungrounded_notes";

  let feedback: string | undefined;
  let lastDropped: DroppedPatternLog[] = [];
  let totalExtracted = 0;
  let totalGroundingFailures = 0;
  const allDropped: DroppedPatternLog[] = [];

  const maxAttempts = shouldGround ? 2 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const prompt = renderTemplate(template, {
      repoName: params.repoName,
      primaryLanguage: params.primaryLanguage,
      groundingMode,
      groundingFeedback: feedback ? `PREVIOUS EXTRACTION HAD GROUNDING ERRORS:\n${feedback}` : "",
      findingsText,
    });

    const { object } = await invokeLlm({
      stage: "miner",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      prompt,
      schema: PatternMiningOutputSchema,
      maxOutputTokens: 4096,
      budget: params.budget,
    });

    totalExtracted += object.patterns.length;

    if (!shouldGround || !params.analysisRoot) {
      return {
        repoDomainSummary: object.repoDomainSummary,
        operatingConstraints: object.operatingConstraints,
        groundedPatterns: object.patterns.map((pattern) => ({ ...pattern, evidenceClass: "source" as const })),
        totalCandidatesExtracted: totalExtracted,
        groundingFailures: 0,
        droppedByGrounder: [],
        // No disk grounding means no cited code to verify against.
        droppedBySemanticGrounder: [],
        semanticGroundingNotes: [],
        semanticGroundingSkipped: true,
        // Findings mode has no signal bundle, so no test evidence to corroborate against.
        edgeCaseTests: [],
        evidenceCounts: { source: object.patterns.length, test: 0 },
        testCorroborations: [],
      };
    }

    const grounded = groundCandidatePatterns(object.patterns.map((pattern) => ({ ...pattern, evidenceClass: "source" as const })), params.analysisRoot, {
      requireSourceCitation: false,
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
        edgeCaseTests: [],
        evidenceCounts: { source: semantic.kept.length, test: 0 },
        testCorroborations: [],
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
