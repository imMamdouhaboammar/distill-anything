import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import {
  MergeTensionsOutputSchema,
  type MergedPatternPlan,
  type MergeTension,
} from "../../schemas/merge";
import type { MergeTensionReport } from "../../schemas/report";

/** A detected tension after deterministic validation; resolved iff a distinguishing constraint governs it. */
export interface ValidatedMergeTension extends MergeTension {
  resolved: boolean;
}

/** Report form of a validated tension (resolution prose stays in SKILL.md, not the report). */
export function toMergeTensionReport(tension: ValidatedMergeTension): MergeTensionReport {
  return {
    patternA: tension.patternA,
    patternB: tension.patternB,
    tension: tension.tension,
    ...(tension.distinguishingConstraint
      ? { distinguishingConstraint: tension.distinguishingConstraint }
      : {}),
    resolved: tension.resolved,
  };
}

/**
 * Detects architectural tensions between merged pattern plans (issue #199):
 * one structured call over the candidate patterns, then deterministic
 * validation — unknown pattern ids and self-pairs are dropped, unordered
 * pairs deduped. A tension is resolved only when the detector named a
 * distinguishing constraint; unresolved tensions are never silently picked.
 */
export async function detectMergeTensions(params: {
  plans: MergedPatternPlan[];
  sourceReposByPlanId: Map<string, string[]>;
  operatingConstraints: string[];
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm | undefined;
}): Promise<ValidatedMergeTension[]> {
  if (params.plans.length < 2) return [];

  const patternsJson = JSON.stringify(
    params.plans.map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      problemStatement: p.problemStatement,
      mechanism: p.repoApproach,
      whenToApply: p.whenToApply,
      antiTriggers: p.antiTriggers,
      tradeOffs: p.tradeOffs,
      sourceRepos: params.sourceReposByPlanId.get(p.id) ?? [],
    })),
    null,
    2,
  );

  const prompt = renderTemplate(loadPromptTemplate("merge-tensions.md"), {
    operatingConstraints:
      params.operatingConstraints.length > 0
        ? params.operatingConstraints.map((c) => `- ${c}`).join("\n")
        : "(none stated)",
    patternsJson,
  });

  const invokeLlm = params.llmCall ?? callStructuredLlm;
  const { object } = await invokeLlm({
    stage: "merge_tensions",
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    codexPath: params.codexPath,
    prompt,
    schema: MergeTensionsOutputSchema,
    maxOutputTokens: 1000,
    budget: params.budget,
  });

  const knownIds = new Set(params.plans.map((p) => p.id));
  const seenPairs = new Set<string>();
  const validated: ValidatedMergeTension[] = [];
  for (const tension of object.tensions) {
    if (tension.patternA === tension.patternB) continue;
    if (!knownIds.has(tension.patternA) || !knownIds.has(tension.patternB)) continue;
    const pairKey = [tension.patternA, tension.patternB].sort().join("::");
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const distinguishingConstraint = tension.distinguishingConstraint?.trim() || undefined;
    validated.push({
      ...tension,
      ...(distinguishingConstraint ? { distinguishingConstraint } : {}),
      resolved: distinguishingConstraint !== undefined,
    });
  }
  return validated;
}

/** Minimal compiled-pattern view the matrix renderer needs (avoids a synthesize.ts import cycle). */
export interface MatrixPatternView {
  id: string;
  title: string;
  sourceRepos: string[];
}

function limitWords(text: string, maxWords: number): string {
  const words = text.replace(/\|/g, "/").replace(/\s+/g, " ").trim().split(" ");
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ")}…`;
}

/**
 * Renders the Constraint Decision Matrix section for SKILL.md. Resolved
 * tensions become constraint-conditioned choice rules; unresolved ones are
 * flagged for human decision instead of silently picking a winner.
 * Returns no lines when there are no tensions.
 */
export function renderConstraintDecisionMatrix(
  tensions: ValidatedMergeTension[],
  patternsById: Map<string, MatrixPatternView>,
  maxCellWords?: number,
): string[] {
  if (tensions.length === 0) return [];

  const lines: string[] = [
    "",
    "## Constraint Decision Matrix",
    "",
    "These pattern pairs pull in opposite directions; the governing constraint decides which one to follow.",
    "",
  ];

  for (const tension of tensions) {
    const a = patternsById.get(tension.patternA);
    const b = patternsById.get(tension.patternB);
    if (!a || !b) continue;
    const sources = (p: MatrixPatternView): string =>
      p.sourceRepos.length > 0 ? ` (\`${p.sourceRepos.join(", ")}\`)` : "";
    if (tension.resolved && tension.distinguishingConstraint) {
      const constraint = maxCellWords
        ? limitWords(tension.distinguishingConstraint, maxCellWords)
        : tension.distinguishingConstraint;
      const resolution = tension.resolution
        ? ` — ${maxCellWords ? limitWords(tension.resolution, maxCellWords) : tension.resolution}`
        : "";
      lines.push(
        `- **${a.title}** vs **${b.title}**: If ${constraint} → follow **${a.title}**${sources(a)}; otherwise → follow **${b.title}**${sources(b)}.${resolution}`,
      );
    } else {
      const tensionText = maxCellWords ? limitWords(tension.tension, maxCellWords) : tension.tension;
      lines.push(
        `- ⚠ **Needs human decision** — **${a.title}** vs **${b.title}**: ${tensionText}`,
      );
    }
  }

  return lines;
}
