import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import type { CandidatePattern, EvidenceCitation } from "../../schemas/pattern";
import type { DroppedPatternLog, SemanticGroundingNote } from "../../schemas/report";
import { SemanticGroundingOutputSchema } from "../../schemas/semantic-grounding";

export interface SemanticGroundingResult {
  kept: CandidatePattern[];
  dropped: DroppedPatternLog[];
  notes: SemanticGroundingNote[];
}

/**
 * Reads the cited line range back from disk under the same path-safety rules
 * the syntactic grounder enforces. Falls back to the grounded verbatim
 * snippet if the range cannot be re-read (the grounder already verified it).
 */
function readCitedExcerpt(citation: EvidenceCitation, analysisRoot: string): string {
  const root = resolve(analysisRoot);
  const normalizedRoot = root.endsWith(sep) ? root : `${root}${sep}`;
  const targetPath = resolve(root, citation.filePath);
  if (targetPath !== root && !targetPath.startsWith(normalizedRoot)) {
    return citation.verbatimSnippet;
  }
  if (!existsSync(targetPath)) return citation.verbatimSnippet;

  try {
    const physicalRoot = realpathSync(root);
    const physicalTarget = realpathSync(targetPath);
    const physicalPrefix = physicalRoot.endsWith(sep) ? physicalRoot : `${physicalRoot}${sep}`;
    if (!physicalTarget.startsWith(physicalPrefix)) return citation.verbatimSnippet;
    if (!statSync(physicalTarget).isFile()) return citation.verbatimSnippet;

    const lines = readFileSync(physicalTarget, "utf8").replace(/\r\n/g, "\n").split("\n");
    const startIdx = Math.max(0, citation.startLine - 1);
    const endIdx = Math.min(lines.length, citation.endLine);
    if (startIdx >= endIdx) return citation.verbatimSnippet;
    return lines.slice(startIdx, endIdx).join("\n");
  } catch {
    return citation.verbatimSnippet;
  }
}

function buildVerifierPrompt(pattern: CandidatePattern, analysisRoot: string): string {
  const citationsSection = pattern.citations
    .map(
      (c) =>
        `### ${c.filePath}:${c.startLine}-${c.endLine}\n\`\`\`\n${readCitedExcerpt(c, analysisRoot)}\n\`\`\``,
    )
    .join("\n\n");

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
 * implements the claimed mechanism. does_not_implement drops the pattern;
 * partial keeps it and records the caveat as a note.
 */
export async function verifyPatternsSemantically(params: {
  patterns: CandidatePattern[];
  analysisRoot: string;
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
    const { object } = await invokeLlm({
      stage: "semantic_grounder",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      system: systemPrompt,
      prompt: buildVerifierPrompt(pattern, params.analysisRoot),
      schema: SemanticGroundingOutputSchema,
      maxOutputTokens: 500,
      budget: params.budget,
    });

    if (object.verdict === "does_not_implement") {
      dropped.push({
        patternId: pattern.id,
        title: pattern.title,
        stage: "semantic_grounding",
        reason: `Cited code does not implement the claimed mechanism: ${object.justification}`,
      });
    } else {
      kept.push(pattern);
      if (object.verdict === "partial") {
        notes.push({
          patternId: pattern.id,
          title: pattern.title,
          justification: object.justification,
        });
      }
    }
  }

  return { kept, dropped, notes };
}
