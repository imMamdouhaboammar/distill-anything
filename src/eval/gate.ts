import { z } from "zod";
import type { ReasoningEffort } from "../core/config";
import type { BudgetLedger } from "../core/budget";
import type { VerifiedPattern } from "../schemas/novelty";
import type { DroppedPatternLog, EvalGateReport, EvalGateResult } from "../schemas/report";
import { runEvalSuite, type EvalLlm, type EvalSuite } from "./runner";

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
 * Builds one positive eval task per kept pattern. The task prompt states the
 * engineering problem and its application context only — the pattern's rule
 * and mechanism stay in the judge-only expected behavior so neither arm is
 * handed the answer.
 */
export function buildPatternEvalSuite(
  skillName: string,
  kept: VerifiedPattern[],
  primaryLanguage: string,
): EvalSuite {
  return {
    skillName,
    tasks: kept.map(({ pattern }) => ({
      id: pattern.id,
      type: "positive" as const,
      prompt: [
        `Implement the following engineering requirement in a ${primaryLanguage} codebase.`,
        "",
        `Problem: ${pattern.problemStatement}`,
        "",
        "Write the implementation approach and the key code decisions, including how edge cases and failure modes are handled.",
      ].join("\n"),
      expectedBehavior: `The solution addresses the stated failure mode and preserves the relevant invariant. A reference solution uses ${pattern.transferableRule} Mechanism: ${pattern.repoApproach} Give equivalent valid solutions equal credit, regardless of implementation choice.`,
    })),
  };
}

function verdictFor(detail: { controlScore: number; treatmentScore: number; treatmentPassed: boolean }): EvalGateResult["verdict"] {
  if (!detail.treatmentPassed) return "lose";
  if (detail.treatmentScore > detail.controlScore) return "win";
  if (detail.treatmentScore < detail.controlScore) return "lose";
  return "tie";
}

/**
 * Runs the existing A/B eval runner over the kept patterns (one positive task
 * per pattern) and maps task details to per-pattern verdicts. Eval prompts
 * and scoring are the runner's, unchanged; costs record into the shared
 * pipeline budget ledger.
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

  const results: EvalGateResult[] = result.details.map((detail) => ({
    patternId: detail.taskId,
    treatmentScore: detail.treatmentScore,
    controlScore: detail.controlScore,
    verdict: verdictFor(detail),
  }));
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
      reason: `A/B eval gate: treatment scored ${result?.treatmentScore ?? "?"} vs control ${result?.controlScore ?? "?"}; strict mode drops failed or lower-scoring treatments.`,
    });
  }
  return { survivors, dropped };
}
