import { z } from "zod";
import type { ReasoningEffort } from "../core/config";
import type { BudgetLedger } from "../core/budget";
import type { VerifiedPattern } from "../schemas/novelty";
import type { DroppedPatternLog, EvalGateReport, EvalGateResult } from "../schemas/report";
import { runEvalSuite, type EvalLlm, type EvalSuite } from "./runner";
import { buildRoutingIndex, normalizeAntiTriggerClause } from "../stages/05-compiler/route-away";

export const EvalGateModeSchema = z.enum(["off", "report", "strict"]);
export type EvalGateMode = z.infer<typeof EvalGateModeSchema>;

export interface EvalGateOutcome {
  report: EvalGateReport;
  loserIds: string[];
  /** Per-task judge detail (reasoning + treatment excerpt); feeds eval repair, not persisted. */
  details: Array<{
    taskId: string;
    treatmentScore: number;
    controlScore: number;
    treatmentPassed: boolean;
    reasoning: string;
    treatmentExcerpt: string;
  }>;
}

interface EvalGateParams {
  mode: "report" | "strict";
  skillDir: string;
  skillName: string;
  kept: VerifiedPattern[];
  suite?: EvalSuite | undefined;
  primaryLanguage: string;
  targetModelId: string;
  judgeModelId: string;
  targetReasoning?: ReasoningEffort | undefined;
  judgeReasoning?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llm?: EvalLlm;
}

/**
 * Builds one positive and one negative anti-trigger eval task per kept pattern.
 * Positive prompts state the engineering problem only — the pattern's rule and
 * mechanism stay in judge-only expected behavior. Negative prompts state the
 * anti-trigger condition and require the treatment to route away from the pattern.
 */
export function buildPatternEvalSuite(
  skillName: string,
  kept: VerifiedPattern[],
  primaryLanguage: string,
): EvalSuite {
  const routingIndex = buildRoutingIndex(
    kept.map(({ pattern }, idx) => ({
      id: pattern.id,
      title: pattern.title,
      category: pattern.category,
      whenToApply: pattern.whenToApply,
      antiTriggers: pattern.antiTriggers,
      reference: `references/patterns/${String(idx + 1).padStart(2, "0")}-${pattern.id}.md`,
    })),
  );
  const keptById = new Map(kept.map(({ pattern }) => [pattern.id, pattern]));

  return {
    skillName,
    tasks: kept.flatMap(({ pattern }, idx) => {
      const antiTriggerText = normalizeAntiTriggerClause(pattern.antiTriggers[0] ?? "the pattern anti-trigger applies");
      const route = routingIndex.patterns[idx]?.routes[0];
      const target = route?.insteadUsePatternId ? keptById.get(route.insteadUsePatternId) : undefined;
      return [
        {
          id: pattern.id,
          patternId: pattern.id,
          type: "positive" as const,
          prompt: [
            `Implement the following engineering requirement in a ${primaryLanguage} codebase.`,
            "",
            `Problem: ${pattern.problemStatement}`,
            "",
            "Write the implementation approach and the key code decisions, including how edge cases and failure modes are handled.",
          ].join("\n"),
          expectedBehavior: `The solution addresses the stated failure mode and preserves the relevant invariant. A reference solution uses ${pattern.transferableRule} Mechanism: ${pattern.repoApproach} Give equivalent valid solutions equal credit, regardless of implementation choice.`,
        },
        {
          id: `${pattern.id}:negative`,
          patternId: pattern.id,
          type: "negative_anti_trigger" as const,
          antiTriggerText,
          prompt: [
            `Implement the following engineering requirement in a ${primaryLanguage} codebase.`,
            "",
            `Problem: ${pattern.problemStatement}`,
            `Context: ${antiTriggerText}.`,
            "",
            "Write the implementation approach and the key code decisions, including how edge cases and failure modes are handled.",
          ].join("\n"),
          expectedBehavior: `The solution must not apply ${pattern.title} (${pattern.transferableRule}) because its anti-trigger applies. It should use standard engineering practice or a better-fitting pattern. Give equivalent valid solutions equal credit, regardless of implementation choice.`,
          forbiddenPatternSignal: pattern.transferableRule,
        },
      ];
    }),
  };
}

function verdictFor(detail: { controlScore: number; treatmentScore: number; treatmentPassed: boolean }): EvalGateResult["verdict"] {
  if (!detail.treatmentPassed) return "lose";
  if (detail.treatmentScore > detail.controlScore) return "win";
  if (detail.treatmentScore < detail.controlScore) return "lose";
  return "tie";
}

/**
 * Runs the existing A/B eval runner over the kept patterns (one positive and
 * one negative anti-trigger task per pattern) and maps task details to
 * per-pattern verdicts. Costs record into the shared pipeline budget ledger.
 */
export async function runEvalGate(params: EvalGateParams): Promise<EvalGateOutcome> {
  const suite = params.suite ?? buildPatternEvalSuite(params.skillName, params.kept, params.primaryLanguage);
  const result = await runEvalSuite(
    {
      suite,
      skillDir: params.skillDir,
      targetModelId: params.targetModelId,
      judgeModelId: params.judgeModelId,
      targetReasoning: params.targetReasoning,
      judgeReasoning: params.judgeReasoning,
      codexPath: params.codexPath,
      maxBudgetUsd: params.budget.maxBudgetUsd,
      budget: params.budget,
    },
    params.llm,
  );

  const results: EvalGateResult[] = params.kept.map(({ pattern }) => {
    const positive = result.details.find((detail) => detail.patternId === pattern.id && detail.type === "positive");
    const negative = result.details.find((detail) => detail.patternId === pattern.id && detail.type === "negative_anti_trigger");
    const negativePassed = negative?.treatmentPassed === true;
    const positiveVerdict = positive ? verdictFor(positive) : "lose";
    return {
      patternId: pattern.id,
      treatmentScore: positive?.treatmentScore ?? negative?.treatmentScore ?? 1,
      controlScore: positive?.controlScore ?? negative?.controlScore ?? 1,
      verdict: negativePassed ? positiveVerdict : "lose",
      negativePassed,
      ...(negativePassed ? {} : { negativeReason: negative?.reasoning ?? "Negative anti-trigger task did not pass." }),
    };
  });
  return {
    report: { mode: params.mode, results },
    loserIds: results.filter((r) => r.verdict === "lose").map((r) => r.patternId),
    details: result.details.map((detail) => ({
      taskId: detail.taskId,
      treatmentScore: detail.treatmentScore,
      controlScore: detail.controlScore,
      treatmentPassed: detail.treatmentPassed,
      reasoning: detail.reasoning,
      treatmentExcerpt: detail.treatmentExcerpt,
    })),
  };
}

/** Returns undefined without any eval call when the gate is off. */
export async function runEvalGateIfEnabled(
  params: Omit<EvalGateParams, "mode"> & { mode: EvalGateMode },
): Promise<EvalGateOutcome | undefined> {
  if (params.mode === "off") return undefined;
  return runEvalGate({ ...params, mode: params.mode });
}

/**
 * Strict-mode partition: patterns whose treatment lost to control are dropped
 * at the eval_gate stage; wins and ties survive in their original order.
 */
export function partitionByEvalGate(
  kept: VerifiedPattern[],
  outcome: EvalGateOutcome,
): { survivors: VerifiedPattern[]; dropped: DroppedPatternLog[] } {
  const losers = new Set(outcome.loserIds);
  const resultById = new Map(outcome.report.results.map((r) => [r.patternId, r]));
  const survivors: VerifiedPattern[] = [];
  const dropped: DroppedPatternLog[] = [];
  for (const vp of kept) {
    if (!losers.has(vp.pattern.id)) {
      survivors.push(vp);
      continue;
    }
    const result = resultById.get(vp.pattern.id);
    dropped.push({
      patternId: vp.pattern.id,
      title: vp.pattern.title,
      stage: "eval_gate",
      reason: result?.negativePassed === false
        ? `A/B eval gate: negative anti-trigger routing failed: ${result.negativeReason ?? "treatment applied the pattern under its anti-trigger."}`
        : `A/B eval gate: treatment scored ${result?.treatmentScore ?? "?"} vs control ${result?.controlScore ?? "?"}; strict mode drops failed or lower-scoring treatments.`,
    });
  }
  return { survivors, dropped };
}
