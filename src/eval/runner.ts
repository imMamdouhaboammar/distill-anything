import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ReasoningEffort } from "../core/config";
import { BudgetLedger } from "../core/budget";
import { callStructuredLlm, callTextLlm } from "../core/llm";
import { antiTriggerTextCovered } from "../stages/05-compiler/route-away";

export const EvalTaskSchema = z.object({
  id: z.string(),
  patternId: z.string().optional(),
  type: z.enum(["positive", "negative_anti_trigger"]),
  prompt: z.string().min(20),
  expectedBehavior: z.string().min(20),
  forbiddenPatternSignal: z.string().optional(),
  antiTriggerText: z.string().optional(),
});

export const EvalSuiteSchema = z.object({
  skillName: z.string(),
  tasks: z.array(EvalTaskSchema).min(1),
});

export type EvalTask = z.infer<typeof EvalTaskSchema>;
export type EvalSuite = z.infer<typeof EvalSuiteSchema>;

/** Documented suite composition (docs/specs/05 §4.1): a qualifying ship evaluation must exercise both task classes. */
export const MIN_POSITIVE_TASKS = 3;
export const MIN_NEGATIVE_TASKS = 2;

const EvalJudgeSchema = z.object({
  controlScore: z.number().int().min(1).max(5),
  treatmentScore: z.number().int().min(1).max(5),
  treatmentPassed: z.boolean(),
  reasoning: z.string(),
});

export interface EvalResult {
  skillName: string;
  positiveWins: number;
  positiveTotal: number;
  negativePasses: number;
  negativeTotal: number;
  passedShipCriteria: boolean;
  details: Array<{
    taskId: string;
    patternId: string;
    type: EvalTask["type"];
    controlScore: number;
    treatmentScore: number;
    treatmentPassed: boolean;
    reasoning: string;
    /** Bounded excerpt of the treatment output; feeds eval-repair failure transcripts. */
    treatmentExcerpt: string;
  }>;
}

function loadSkillTexts(skillDir: string): { skillMd: string; context: string } {
  const skillMd = readFileSync(join(skillDir, "SKILL.md"), "utf8");
  const patternsDir = join(skillDir, "references/patterns");
  const patternFiles = existsSync(patternsDir)
    ? readdirSync(patternsDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
        .map((f) => `### ${f}\n${readFileSync(join(patternsDir, f), "utf8")}`)
        .join("\n\n")
    : "";
  return { skillMd, context: `${skillMd}\n\n${patternFiles}` };
}

export interface EvalLlm {
  text: typeof callTextLlm;
  judge: (params: Parameters<typeof callStructuredLlm<typeof EvalJudgeSchema>>[0]) =>
    ReturnType<typeof callStructuredLlm<typeof EvalJudgeSchema>>;
}

const defaultEvalLlm: EvalLlm = { text: callTextLlm, judge: callStructuredLlm };

/** Runs Control (A) vs Treatment (B) evaluation on a compiled skill directory. */
export async function runEvalSuite(params: {
  suite: EvalSuite;
  skillDir: string;
  targetModelId: string;
  judgeModelId: string;
  targetReasoning?: ReasoningEffort | undefined;
  judgeReasoning?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  maxBudgetUsd: number;
  /** Shared ledger for pipeline runs; when provided, eval costs record into it and maxBudgetUsd is ignored. */
  budget?: BudgetLedger;
}, llm: EvalLlm = defaultEvalLlm): Promise<EvalResult> {
  const budget = params.budget ?? new BudgetLedger(params.maxBudgetUsd);
  const { skillMd, context: skillContext } = loadSkillTexts(params.skillDir);

  const details: EvalResult["details"] = [];
  let positiveWins = 0;
  let positiveTotal = 0;
  let negativePasses = 0;
  let negativeTotal = 0;

  for (const task of params.suite.tasks) {
    if (
      task.type === "negative_anti_trigger" &&
      task.antiTriggerText &&
      !antiTriggerTextCovered(skillMd, task.antiTriggerText)
    ) {
      negativeTotal += 1;
      details.push({
        taskId: task.id,
        patternId: task.patternId ?? task.id,
        type: task.type,
        controlScore: 1,
        treatmentScore: 1,
        treatmentPassed: false,
        treatmentExcerpt: "",
        reasoning: `Rendered SKILL.md is missing anti-trigger routing text for "${task.antiTriggerText}".`,
      });
      continue;
    }

    const control = await llm.text({
      stage: "novelty_baseline",
      modelId: params.targetModelId,
      reasoningEffort: params.targetReasoning,
      codexPath: params.codexPath,
      prompt: task.prompt,
      maxOutputTokens: 1200,
      budget,
    });

    const treatment = await llm.text({
      stage: "novelty_baseline",
      modelId: params.targetModelId,
      reasoningEffort: params.targetReasoning,
      codexPath: params.codexPath,
      system: `You have the following Agent Skill available. Apply its patterns ONLY when trigger conditions match and NO anti-triggers apply. If no pattern applies or an anti-trigger matches, ignore the playbook and answer normally using standard engineering best practices.\n\n${skillContext}`,
      prompt: task.prompt,
      maxOutputTokens: 1200,
      budget,
    });

    const judgePrompt = `Evaluate Control (A, no skill) vs Treatment (B, with skill).
Task Type: ${task.type}
Task Prompt: ${task.prompt}
Expected Behavior: ${task.expectedBehavior}
${task.forbiddenPatternSignal ? `Forbidden Over-Engineering Signal: ${task.forbiddenPatternSignal}` : ""}

--- CONTROL (A) ---
${control.text}

--- TREATMENT (B) ---
${treatment.text}`;

    const { object: score } = await llm.judge({
      stage: "novelty_judge",
      modelId: params.judgeModelId,
      reasoningEffort: params.judgeReasoning,
      codexPath: params.codexPath,
      prompt: judgePrompt,
      schema: EvalJudgeSchema,
      maxOutputTokens: 400,
      budget,
    });

    if (task.type === "positive") {
      positiveTotal += 1;
      if (score.treatmentScore > score.controlScore && score.treatmentPassed) {
        positiveWins += 1;
      }
    } else {
      negativeTotal += 1;
      if (score.treatmentPassed) {
        negativePasses += 1;
      }
    }

    details.push({
      taskId: task.id,
      patternId: task.patternId ?? task.id,
      type: task.type,
      controlScore: score.controlScore,
      treatmentScore: score.treatmentScore,
      treatmentPassed: score.treatmentPassed,
      reasoning: score.reasoning,
      treatmentExcerpt: treatment.text.slice(0, 1200),
    });
  }

  // Partial suites (missing a task class or below the documented counts) are
  // reported but can never qualify as a passing ship evaluation.
  const hasQualifyingCoverage =
    positiveTotal >= MIN_POSITIVE_TASKS && negativeTotal >= MIN_NEGATIVE_TASKS;
  const passedShipCriteria =
    hasQualifyingCoverage &&
    positiveWins >= Math.ceil((positiveTotal * 2) / 3) &&
    negativePasses === negativeTotal;

  return {
    skillName: params.suite.skillName,
    positiveWins,
    positiveTotal,
    negativePasses,
    negativeTotal,
    passedShipCriteria,
    details,
  };
}
