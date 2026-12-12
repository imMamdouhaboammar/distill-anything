import { fenceForSnippet } from "../../core/fences";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { EvidenceCitationSchema, type CandidatePattern } from "../../schemas/pattern";
import type { DroppedPatternLog, SemanticGroundingNote } from "../../schemas/report";
import { SemanticGroundingOutputSchema } from "../../schemas/semantic-grounding";

export interface SemanticGroundingResult {
  kept: CandidatePattern[];
  dropped: DroppedPatternLog[];
  notes: SemanticGroundingNote[];
}

/** Audit the exact, bounded evidence already returned by the disk grounder. */
function buildVerifierPrompt(pattern: CandidatePattern): string {
  const citationsSection = pattern.citations.map((c) => {
    const fence = fenceForSnippet(c.verbatimSnippet);
    return [`### ${c.filePath}:${c.startLine}-${c.endLine}`, fence, c.verbatimSnippet, fence].join("\n");
  }).join("\n\n");

  return renderTemplate(loadPromptTemplate("semantic-grounder-user.md"), {
    title: pattern.title,
    problemStatement: pattern.problemStatement,
    repoApproach: pattern.repoApproach,
    whenToApply: pattern.whenToApply.join("; "),
    transferableRule: pattern.transferableRule,
    citationsSection,
  });
}

/**
 * Semantic grounding pass (runs after the syntactic grounder): per grounded
 * pattern, one verification call checks whether the cited code actually
 * implements the claimed mechanism. Only implements can pass; partial
 * evidence is recorded as a rejection and a caveat.
 */
export async function verifyPatternsSemantically(params: {
  patterns: CandidatePattern[];
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm | undefined;
}): Promise<SemanticGroundingResult> {
  const systemPrompt = loadPromptTemplate("semantic-grounder-system.md");
  const invokeLlm = params.llmCall ?? callStructuredLlm;
  const kept: CandidatePattern[] = [];
  const dropped: DroppedPatternLog[] = [];
  const notes: SemanticGroundingNote[] = [];

  for (const pattern of params.patterns) {
    if (pattern.citations.some((citation) => !EvidenceCitationSchema.safeParse(citation).success)) {
      dropped.push({
        patternId: pattern.id,
        title: pattern.title,
        stage: "semantic_grounding",
        reason: "Verified citation exceeds the evidence bounds or has an invalid shape.",
      });
      continue;
    }
    const { object } = await invokeLlm({
      stage: "semantic_grounder",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      system: pattern.evidenceClass === "test"
        ? "Evaluate only the observable behavioral contract asserted by the cited tests. Mark implements only when assertions support the contract as stated. A test is not evidence that implementation code works or that tests were run. Mark partial if the candidate claims internal implementation not shown by the asserted behavior."
        : systemPrompt,
      prompt: buildVerifierPrompt(pattern),
      schema: SemanticGroundingOutputSchema,
      maxOutputTokens: 500,
      budget: params.budget,
    });

    if (object.verdict !== "implements") {
      dropped.push({
        patternId: pattern.id,
        title: pattern.title,
        stage: "semantic_grounding",
        reason: object.verdict === "partial"
          ? `Cited code only partially supports the claimed mechanism: ${object.justification}`
          : `Cited code does not implement the claimed mechanism: ${object.justification}`,
      });
      if (object.verdict === "partial") {
        notes.push({
          patternId: pattern.id,
          title: pattern.title,
          justification: object.justification,
        });
      }
    } else {
      kept.push(pattern);
    }
  }

  return { kept, dropped, notes };
}
