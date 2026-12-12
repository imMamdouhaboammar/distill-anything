import type { BudgetLedger } from "../core/budget";
import type { ReasoningEffort } from "../core/config";
import { callStructuredLlm } from "../core/llm";
import { loadPromptTemplate, renderTemplate } from "../core/prompts";
import {
  EvalRepairOutputSchema,
  type EvalRepairOutput,
  type PatternWording,
} from "../schemas/eval-repair";
import type { VerifiedPattern } from "../schemas/novelty";
import {
  CandidatePatternSchema,
  type CandidatePattern,
  type EvidenceCitation,
} from "../schemas/pattern";
import type { EvalGateResult, EvalRepairRecord } from "../schemas/report";
import { groundCandidatePatterns } from "../stages/03-miner/grounder";
import { buildPatternEvalSuite, type EvalGateOutcome } from "./gate";

/** Hard bound on repair rounds per losing pattern (issue #206). */
export const MAX_REPAIR_ROUNDS = 2;

/** Structured-call seam for the repair call, injectable in tests like the prover's. */
export type EvalRepairLlm = (
  params: Parameters<typeof callStructuredLlm<typeof EvalRepairOutputSchema>>[0],
) => ReturnType<typeof callStructuredLlm<typeof EvalRepairOutputSchema>>;

/** Renders the candidate skill and reports whether the hard token caps hold. */
export type TokenCapCheck = (
  kept: VerifiedPattern[],
) => { ok: true } | { ok: false; reason: string };

export interface EvalRepairLoopResult {
  /** Kept patterns with accepted repairs applied; originals otherwise. */
  kept: VerifiedPattern[];
  /** Final gate outcome over `kept` (the last accepted re-evaluation). */
  outcome: EvalGateOutcome;
  repairs: EvalRepairRecord[];
}

interface EvalRepairLoopParams {
  kept: VerifiedPattern[];
  outcome: EvalGateOutcome;
  skillName: string;
  primaryLanguage: string;
  /** Stages the candidate skill and runs the eval gate over it. */
  stageAndEval: (kept: VerifiedPattern[]) => Promise<EvalGateOutcome>;
  checkTokenCaps: TokenCapCheck;
  /** Disk root for grounder re-verification; absent in ungrounded mode. */
  analysisRoot?: string | undefined;
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  maxRounds?: number | undefined;
  llmCall?: EvalRepairLlm | undefined;
}

function wordingOf(pattern: CandidatePattern): PatternWording {
  return {
    transferableRule: pattern.transferableRule,
    whenToApply: [...pattern.whenToApply],
    antiTriggers: [...pattern.antiTriggers],
  };
}

function wordingEquals(a: PatternWording, b: PatternWording): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function citationsEqual(a: EvidenceCitation[], b: EvidenceCitation[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Applies a repair output to a pattern copy; citations and mechanism carry over untouched. */
function applyRepair(pattern: CandidatePattern, output: EvalRepairOutput): CandidatePattern {
  return {
    ...pattern,
    ...(output.transferableRule !== undefined ? { transferableRule: output.transferableRule } : {}),
    ...(output.whenToApply !== undefined ? { whenToApply: output.whenToApply } : {}),
    ...(output.antiTriggers !== undefined ? { antiTriggers: output.antiTriggers } : {}),
  };
}

function verdictById(outcome: EvalGateOutcome): Map<string, EvalGateResult["verdict"]> {
  return new Map(outcome.report.results.map((r) => [r.patternId, r.verdict]));
}

function buildFailingTasksBlock(params: {
  vp: VerifiedPattern;
  outcome: EvalGateOutcome;
  skillName: string;
  primaryLanguage: string;
}): string {
  const task = buildPatternEvalSuite(params.skillName, [params.vp], params.primaryLanguage).tasks[0];
  const detail = params.outcome.details.find((d) => d.taskId === params.vp.pattern.id);
  const lines = [
    `Task: ${task?.prompt ?? params.vp.pattern.problemStatement}`,
    `Expected behavior: ${task?.expectedBehavior ?? "(unavailable)"}`,
  ];
  if (detail) {
    lines.push(
      `Scores: treatment ${detail.treatmentScore}/5 vs control ${detail.controlScore}/5 (treatment ${detail.treatmentPassed ? "passed" : "failed"} the requirement)`,
      `Judge reasoning: ${detail.reasoning}`,
      `Treatment output excerpt:\n${detail.treatmentExcerpt}`,
    );
  }
  return lines.join("\n\n");
}

function buildRepairPrompt(params: {
  vp: VerifiedPattern;
  outcome: EvalGateOutcome;
  skillName: string;
  primaryLanguage: string;
  feedback?: string | undefined;
}): string {
  const { pattern } = params.vp;
  return renderTemplate(loadPromptTemplate("eval-repair.md"), {
    patternTitle: pattern.title,
    problemStatement: pattern.problemStatement,
    repoApproach: pattern.repoApproach,
    transferableRule: pattern.transferableRule,
    whenToApply: pattern.whenToApply.map((w) => `- ${w}`).join("\n"),
    antiTriggers: pattern.antiTriggers.map((a) => `- ${a}`).join("\n"),
    failingTasks: buildFailingTasksBlock(params),
    feedback: params.feedback,
  });
}

function rejectionFeedback(params: {
  round: number;
  reeval: EvalGateOutcome;
  patternId: string;
  regressedIds: string[];
}): string {
  const detail = params.reeval.details.find((d) => d.taskId === params.patternId);
  const parts = [
    `Previous repair attempt (round ${params.round}) was rejected by re-evaluation: the pattern still lost its eval task.`,
  ];
  if (detail) {
    parts.push(
      `Scores: treatment ${detail.treatmentScore}/5 vs control ${detail.controlScore}/5. Judge reasoning: ${detail.reasoning}`,
      `Treatment output excerpt:\n${detail.treatmentExcerpt}`,
    );
  }
  if (params.regressedIds.length > 0) {
    parts.push(
      `It also regressed pattern(s) ${params.regressedIds.map((id) => `"${id}"`).join(", ")} that previously passed; the rewrite must not break them.`,
    );
  }
  return parts.join("\n");
}

/**
 * Closed-loop eval repair (issue #206): for each pattern the eval gate
 * marked as losing, a repair call rewrites only its rule/trigger/anti-trigger
 * wording from the failure transcript. A repair ships only when every hard
 * rail holds — citations unchanged and re-grounded against disk, token caps
 * intact — and a full re-evaluation shows the pattern passing with no
 * previously passing pattern regressed. Anything else keeps the original
 * pattern and follows the gate's normal path. Bounded at MAX_REPAIR_ROUNDS
 * rounds per pattern; every attempt is recorded for the report.
 */
export async function runEvalRepairLoop(params: EvalRepairLoopParams): Promise<EvalRepairLoopResult> {
  const invokeLlm: EvalRepairLlm = params.llmCall ?? callStructuredLlm;
  const maxRounds = Math.max(1, params.maxRounds ?? MAX_REPAIR_ROUNDS);
  let working = params.kept;
  let baseline = params.outcome;
  const repairs: EvalRepairRecord[] = [];

  for (const loserId of params.outcome.loserIds) {
    // An earlier accepted repair may already have fixed this pattern.
    if (verdictById(baseline).get(loserId) !== "lose") continue;
    const vp = working.find((candidate) => candidate.pattern.id === loserId);
    if (!vp) continue;

    const before = wordingOf(vp.pattern);
    let lastAfter: PatternWording | undefined;
    let feedback: string | undefined;
    let record: EvalRepairRecord | undefined;

    for (let round = 1; round <= maxRounds && !record; round += 1) {
      const { object } = await invokeLlm({
        stage: "eval_repair",
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
        codexPath: params.codexPath,
        prompt: buildRepairPrompt({ vp, outcome: baseline, skillName: params.skillName, primaryLanguage: params.primaryLanguage, feedback }),
        schema: EvalRepairOutputSchema,
        maxOutputTokens: 1200,
        budget: params.budget,
      });

      if (object.unrepairable) {
        record = {
          patternId: loserId,
          rounds: round,
          outcome: "unrepairable",
          failingTasks: [loserId],
          reason: object.reason,
          before,
          ...(lastAfter ? { after: lastAfter } : {}),
        };
        break;
      }

      const candidate = applyRepair(vp.pattern, object);
      const after = wordingOf(candidate);
      lastAfter = after;

      if (wordingEquals(after, before)) {
        feedback =
          "Previous repair attempt returned the wording unchanged; the rewrite must change the rule, trigger, or anti-trigger text.";
        if (round === maxRounds) {
          record = {
            patternId: loserId,
            rounds: round,
            outcome: "unrepairable",
            failingTasks: [loserId],
            reason: "Repair returned the wording unchanged in every round.",
            before,
            after,
          };
        }
        continue;
      }

      const parsed = CandidatePatternSchema.safeParse(candidate);
      if (!parsed.success) {
        feedback = `Previous repair attempt produced invalid pattern wording: ${parsed.error.issues.map((i) => i.message).join("; ")}.`;
        if (round === maxRounds) {
          record = {
            patternId: loserId,
            rounds: round,
            outcome: "unrepairable",
            failingTasks: [loserId],
            reason: "Repair output failed pattern validation in every round.",
            before,
            after,
          };
        }
        continue;
      }

      // Citations are structurally outside the repair surface; assert anyway,
      // then re-verify against disk. Wording cannot fix a grounding failure,
      // so this rejection is terminal.
      if (!citationsEqual(candidate.citations, vp.pattern.citations)) {
        record = {
          patternId: loserId,
          rounds: round,
          outcome: "rejected_grounding",
          failingTasks: [loserId],
          reason: "Repair altered the pattern's citations.",
          before,
          after,
        };
        break;
      }
      if (params.analysisRoot) {
        const grounded = groundCandidatePatterns([candidate], params.analysisRoot);
        const regrounded = grounded.groundedPatterns[0];
        if (!regrounded || !citationsEqual(regrounded.citations, vp.pattern.citations)) {
          record = {
            patternId: loserId,
            rounds: round,
            outcome: "rejected_grounding",
            failingTasks: [loserId],
            reason: grounded.dropped[0]?.reason ?? "Repaired pattern no longer grounds against disk.",
            before,
            after,
          };
          break;
        }
      }

      const candidateKept = working.map((w) => (w.pattern.id === loserId ? { ...w, pattern: candidate } : w));
      const cap = params.checkTokenCaps(candidateKept);
      if (!cap.ok) {
        feedback = `Previous repair attempt exceeded the token cap: ${cap.reason}. Shorten the wording.`;
        if (round === maxRounds) {
          record = {
            patternId: loserId,
            rounds: round,
            outcome: "rejected_token_cap",
            failingTasks: [loserId],
            reason: cap.reason,
            before,
            after,
          };
        }
        continue;
      }

      const reeval = await params.stageAndEval(candidateKept);
      const reevalVerdicts = verdictById(reeval);
      const expectedIds = new Set(candidateKept.map(({ pattern }) => pattern.id));
      if (reeval.report.results.length !== expectedIds.size || reevalVerdicts.size !== expectedIds.size
          || [...expectedIds].some((id) => !reevalVerdicts.has(id))) {
        throw new Error("Eval repair returned incomplete or duplicate results; repaired skill was not applied.");
      }
      const regressedIds = [...verdictById(baseline)]
        .filter(([id, verdict]) => verdict !== "lose" && reevalVerdicts.get(id) === "lose")
        .map(([id]) => id);
      if (reevalVerdicts.get(loserId) !== "lose" && regressedIds.length === 0) {
        working = candidateKept;
        baseline = reeval;
        record = {
          patternId: loserId,
          rounds: round,
          outcome: "repaired",
          failingTasks: [loserId],
          reason: object.reason,
          before,
          after,
        };
        break;
      }

      feedback = rejectionFeedback({ round, reeval, patternId: loserId, regressedIds });
      if (round === maxRounds) {
        record = {
          patternId: loserId,
          rounds: round,
          outcome: "rejected_regression",
          failingTasks: [loserId],
          reason:
            reevalVerdicts.get(loserId) === "lose"
              ? "Repaired wording still lost its eval task."
              : `Repair regressed previously passing pattern(s): ${regressedIds.join(", ")}.`,
          before,
          after,
        };
      }
    }

    if (record) repairs.push(record);
  }

  return { kept: working, outcome: baseline, repairs };
}
