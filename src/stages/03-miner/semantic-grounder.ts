import { fenceForSnippet } from "../../core/fences";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { EvidenceCitationSchema, type CandidatePattern } from "../../schemas/pattern";
import type { DroppedPatternLog, SemanticGroundingNote } from "../../schemas/report";
import { SemanticGroundingOutputSchema } from "../../schemas/semantic-grounding";
import { readCitationFileLines } from "./grounder";

export interface SemanticGroundingResult {
  kept: CandidatePattern[];
  dropped: DroppedPatternLog[];
  notes: SemanticGroundingNote[];
}

/** Lines of disk context added on each side of a citation in the widened pass. */
export const WIDENED_CONTEXT_LINES = 40;

interface PromptExcerpt {
  filePath: string;
  startLine: number;
  endLine: number;
  text: string;
}

/** Audit the exact, bounded evidence already returned by the disk grounder. */
function buildVerifierPrompt(pattern: CandidatePattern, excerpts?: PromptExcerpt[]): string {
  const shown = excerpts ?? pattern.citations.map((c) => ({
    filePath: c.filePath,
    startLine: c.startLine,
    endLine: c.endLine,
    text: c.verbatimSnippet,
  }));
  const citationsSection = shown.map((c) => {
    const fence = fenceForSnippet(c.text);
    return [`### ${c.filePath}:${c.startLine}-${c.endLine}`, fence, c.text, fence].join("\n");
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
 * Re-reads each citation's file from disk with WIDENED_CONTEXT_LINES of
 * context on both sides. Returns null when widening would show the verifier
 * nothing new (every file unreadable, or every widened slice identical to
 * the cited snippet), so the caller can skip a wasted second call.
 * Widened text comes from disk only and informs the verdict; the pattern's
 * published citations keep the grounder's original bounds.
 */
function widenExcerpts(pattern: CandidatePattern, analysisRoot: string): PromptExcerpt[] | null {
  let widenedAny = false;
  const excerpts = pattern.citations.map((c) => {
    const read = readCitationFileLines(c.filePath, analysisRoot);
    if (!read.ok) {
      return { filePath: c.filePath, startLine: c.startLine, endLine: c.endLine, text: c.verbatimSnippet };
    }
    const startIdx = Math.max(0, c.startLine - 1 - WIDENED_CONTEXT_LINES);
    const endIdx = Math.min(read.lines.length, c.endLine + WIDENED_CONTEXT_LINES);
    const text = read.lines.slice(startIdx, endIdx).join("\n");
    if (text !== c.verbatimSnippet) widenedAny = true;
    return { filePath: c.filePath, startLine: startIdx + 1, endLine: endIdx, text };
  });
  return widenedAny ? excerpts : null;
}

/**
 * Semantic grounding pass (runs after the syntactic grounder): per grounded
 * pattern, one verification call checks whether the cited code actually
 * implements the claimed mechanism. Only implements can pass. A partial
 * verdict gets one widened-context second pass (when analysisRoot is given)
 * before dropping, so a mechanism spanning beyond the cited lines is judged
 * on disk context instead of a truncated excerpt (#238); partial evidence
 * that survives neither pass is recorded as a rejection and a caveat.
 */
export async function verifyPatternsSemantically(params: {
  patterns: CandidatePattern[];
  analysisRoot?: string | undefined;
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
    const verify = async (excerpts?: PromptExcerpt[]) => {
      const { object } = await invokeLlm({
        stage: "semantic_grounder",
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
        codexPath: params.codexPath,
        system: pattern.evidenceClass === "test"
          ? "Evaluate only the observable behavioral contract asserted by the cited tests. Mark implements only when assertions support the contract as stated. A test is not evidence that implementation code works or that tests were run. Mark partial if the candidate claims internal implementation not shown by the asserted behavior."
          : systemPrompt,
        prompt: buildVerifierPrompt(pattern, excerpts),
        schema: SemanticGroundingOutputSchema,
        maxOutputTokens: 500,
        budget: params.budget,
      });
      return object;
    };

    let object = await verify();
    let widenedVerdict: typeof object | null = null;
    if (object.verdict === "partial" && params.analysisRoot !== undefined) {
      const widened = widenExcerpts(pattern, params.analysisRoot);
      if (widened !== null) {
        widenedVerdict = await verify(widened);
        object = widenedVerdict;
      }
    }

    if (object.verdict !== "implements") {
      dropped.push({
        patternId: pattern.id,
        title: pattern.title,
        stage: "semantic_grounding",
        reason: object.verdict === "partial"
          ? `Cited code only partially supports the claimed mechanism${widenedVerdict !== null ? " (widened-context pass also partial)" : ""}: ${object.justification}`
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
      if (widenedVerdict !== null) {
        // Partial on the cited excerpt, kept on widened disk context: record
        // the rescue so benchmark runs can split partial->kept from
        // partial->still-dropped (#238 acceptance).
        notes.push({
          patternId: pattern.id,
          title: pattern.title,
          justification: `Partial on the cited excerpt; kept after widened-context pass: ${object.justification}`,
        });
      }
    }
  }

  return { kept, dropped, notes };
}
