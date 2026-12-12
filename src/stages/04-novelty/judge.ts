import type { CandidatePattern } from "../../schemas/pattern";
import {
  NoveltyAdversaryOutputSchema,
  NoveltyHintOutputSchema,
  NoveltyJudgeOutputSchema,
  type EscalationDetail,
  type NoveltyDetail,
  type NoveltyJudgeOutput,
  type VerifiedPattern,
} from "../../schemas/novelty";
import type { DroppedPatternLog } from "../../schemas/report";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { BASELINE_FRAMINGS, generateBlindBaseline, type BlindBaseline } from "./baseline";

export function passesNoveltyThreshold(audit: NoveltyJudgeOutput, minNovelty = 4): boolean {
  return (
    audit.noveltyScore >= minNovelty &&
    audit.transferabilityScore >= 3 &&
    audit.antiTriggerQuality !== "weak"
  );
}

export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  // Shared stop flag: the first failure stops siblings from dequeuing new
  // (paid) work; in-flight workers settle before the error is surfaced.
  let stopped = false;
  let firstFailure: unknown;

  async function runNext(): Promise<void> {
    while (!stopped && nextIdx < items.length) {
      const idx = nextIdx++;
      const item = items[idx];
      if (item === undefined) {
        continue;
      }
      try {
        results[idx] = await worker(item);
      } catch (err) {
        if (!stopped) {
          stopped = true;
          firstFailure = err;
        }
        return;
      }
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runNext());
  await Promise.all(runners);
  if (stopped) {
    throw firstFailure;
  }
  return results;
}

interface NoveltyEvaluation {
  baseline: typeof generateBlindBaseline;
  adversary: (params: Parameters<typeof callStructuredLlm<typeof NoveltyAdversaryOutputSchema>>[0]) =>
    ReturnType<typeof callStructuredLlm<typeof NoveltyAdversaryOutputSchema>>;
  score: (params: Parameters<typeof callStructuredLlm<typeof NoveltyJudgeOutputSchema>>[0]) =>
    ReturnType<typeof callStructuredLlm<typeof NoveltyJudgeOutputSchema>>;
  hint: (params: Parameters<typeof callStructuredLlm<typeof NoveltyHintOutputSchema>>[0]) =>
    ReturnType<typeof callStructuredLlm<typeof NoveltyHintOutputSchema>>;
}

const defaultEvaluation: NoveltyEvaluation = {
  baseline: generateBlindBaseline,
  adversary: callStructuredLlm,
  score: callStructuredLlm,
  hint: callStructuredLlm,
};

const JUDGE_SAMPLES = 3;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * Aggregates judge samples into one audit: median novelty, or the min when
 * samples disagree by >= 2 (recorded as min_disagreement). Transferability
 * and anti-trigger quality are medians. A deterministic representative
 * contributes reasoning. Threshold
 * semantics are untouched: passesNoveltyThreshold sees the aggregated audit.
 */
export function aggregateJudgeScores(
  samples: NoveltyJudgeOutput[],
  adversaryStrength: number,
  baselineCount: number,
): { audit: NoveltyJudgeOutput; detail: NoveltyDetail } {
  const judgeScores = samples.map((s) => s.noveltyScore);
  const spread = Math.max(...judgeScores) - Math.min(...judgeScores);
  const disagreement = spread >= 2;
  const noveltyScore = disagreement ? Math.min(...judgeScores) : median(judgeScores);
  const qualities = ["weak", "adequate", "strict"] as const;
  const antiTriggerQuality = qualities[median(samples.map((s) => qualities.indexOf(s.antiTriggerQuality)))]!;
  const representative = samples.filter((s) => s.antiTriggerQuality === antiTriggerQuality).sort((a, b) =>
    Math.abs(a.noveltyScore - noveltyScore) - Math.abs(b.noveltyScore - noveltyScore) ||
    (a.reasoning < b.reasoning ? -1 : a.reasoning > b.reasoning ? 1 : 0)
  )[0]!;
  return {
    audit: {
      ...representative,
      noveltyScore,
      antiTriggerQuality,
      transferabilityScore: median(samples.map((s) => s.transferabilityScore)),
    },
    detail: {
      baselineCount,
      adversaryStrength,
      judgeScores,
      aggregation: disagreement ? "min_disagreement" : "median",
    },
  };
}

function formatBaselines(baselines: BlindBaseline[]): string {
  return baselines
    .map((b, i) => `--- Baseline ${i + 1} (${b.framing}) ---\n${b.text.trim()}`)
    .join("\n\n");
}

function buildCitedExcerpts(pattern: CandidatePattern): string {
  return pattern.citations
    .map((c) => {
      const text = c.verbatimSnippet;
      return `--- ${c.filePath}:${c.startLine}-${c.endLine} ---\n${text}`;
    })
    .join("\n\n");
}

function patternPromptVars(pattern: CandidatePattern): Record<string, string> {
  return {
    problemStatement: pattern.problemStatement,
    title: pattern.title,
    category: pattern.category,
    naiveApproach: pattern.naiveApproach,
    repoApproach: pattern.repoApproach,
    tradeOffs: pattern.tradeOffs.join("; "),
    whenToApply: pattern.whenToApply.join("; "),
    antiTriggers: pattern.antiTriggers.join("; "),
    transferableRule: pattern.transferableRule,
  };
}

/** Runs Stage 4 Blind Baselines + Adversarial Pass + Head-to-Head Judge with concurrency limit 4. */
export async function runNoveltyGate(params: {
  patterns: CandidatePattern[];
  primaryLanguage: string;
  judgeModelId: string;
  judgeReasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  minNovelty?: number;
  groundingVerified: boolean;
  thorough?: boolean | undefined;
  /** Repo operating constraints matched into every baseline (solution-free). */
  operatingConstraints?: string[] | undefined;
}, evaluateOverride: Partial<NoveltyEvaluation> = {}): Promise<{ kept: VerifiedPattern[]; dropped: DroppedPatternLog[] }> {
  const evaluate: NoveltyEvaluation = { ...defaultEvaluation, ...evaluateOverride };
  const judgeTemplate = loadPromptTemplate(params.thorough ? "novelty-judge.md" : "novelty-judge-standard.md");
  const adversaryTemplate = loadPromptTemplate("novelty-adversary.md");
  const hintTemplate = loadPromptTemplate("novelty-hint.md");
  const minNovelty = params.minNovelty ?? 3;
  const operatingConstraints = params.operatingConstraints;
  const constraintsUsed = (operatingConstraints ?? []).some((c) => c.trim().length > 0);

  // Escalation for outcomes that never reach the hint probe: novelty below
  // threshold against constraint-matched baselines means the mechanism was
  // reproduced under constraints alone (latent); drops for other gate
  // reasons record probeStage "none".
  const unprobedEscalation = (audit: NoveltyJudgeOutput, keep: boolean): EscalationDetail => ({
    tier: keep ? "full" : "latent",
    constraintsUsed,
    probeStage: keep || audit.noveltyScore < minNovelty ? "constraints" : "none",
  });

  const evaluations = await runWithConcurrency(params.patterns, 4, async (pattern) => {
    if (!params.thorough) {
      const blindBaseline = await evaluate.baseline({
        primaryLanguage: params.primaryLanguage,
        problemStatement: pattern.problemStatement,
        judgeModelId: params.judgeModelId,
        judgeReasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        budget: params.budget,
        operatingConstraints,
      });
      const { object: audit } = await evaluate.score({
        stage: "novelty_judge",
        modelId: params.judgeModelId,
        reasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        prompt: renderTemplate(judgeTemplate, { ...patternPromptVars(pattern), minNovelty: String(minNovelty), blindBaseline }),
        schema: NoveltyJudgeOutputSchema,
        maxOutputTokens: 500,
        budget: params.budget,
      });
      const escalation = unprobedEscalation(audit, passesNoveltyThreshold(audit, minNovelty));
      return { pattern, blindBaselines: blindBaseline, audit, detail: undefined, escalation };
    }
    const baselines: BlindBaseline[] = [];
    for (const framing of BASELINE_FRAMINGS) {
      const text = await evaluate.baseline({
        primaryLanguage: params.primaryLanguage,
        problemStatement: pattern.problemStatement,
        judgeModelId: params.judgeModelId,
        judgeReasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        budget: params.budget,
        framing,
        operatingConstraints,
      });
      baselines.push({ framing, text });
    }

    const blindBaselines = formatBaselines(baselines);
    const citedExcerpts = buildCitedExcerpts(pattern);
    const sharedVars = { ...patternPromptVars(pattern), blindBaselines, citedExcerpts };

    const { object: adversary } = await evaluate.adversary({
      stage: "novelty_adversary",
      modelId: params.judgeModelId,
      reasoningEffort: params.judgeReasoningEffort,
      codexPath: params.codexPath,
      prompt: renderTemplate(adversaryTemplate, sharedVars),
      schema: NoveltyAdversaryOutputSchema,
      maxOutputTokens: 400,
      budget: params.budget,
    });

    const prompt = renderTemplate(judgeTemplate, {
      ...sharedVars,
      minNovelty: String(minNovelty),
      adversarialCase: adversary.standardPracticeCase,
      adversaryStrength: String(adversary.strength),
    });

    const samples: NoveltyJudgeOutput[] = [];
    for (let i = 0; i < JUDGE_SAMPLES; i++) {
      const { object } = await evaluate.score({
        stage: "novelty_judge",
        modelId: params.judgeModelId,
        reasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        prompt,
        schema: NoveltyJudgeOutputSchema,
        maxOutputTokens: 500,
        budget: params.budget,
      });
      samples.push(object);
    }

    const { audit, detail } = aggregateJudgeScores(samples, adversary.strength, baselines.length);

    // Hint-drop probe (issue #187): only patterns that passed the gate
    // against constraint-matched baselines are probed, so micro tier can
    // never smuggle a sub-threshold pattern past the gate. The hint call
    // sees category + problem statement only — never the mechanism.
    let escalation = unprobedEscalation(audit, passesNoveltyThreshold(audit, minNovelty));
    if (passesNoveltyThreshold(audit, minNovelty)) {
      const { object: hintOut } = await evaluate.hint({
        stage: "novelty_hint",
        modelId: params.judgeModelId,
        reasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        prompt: renderTemplate(hintTemplate, {
          category: pattern.category,
          problemStatement: pattern.problemStatement,
          primaryLanguage: params.primaryLanguage,
        }),
        schema: NoveltyHintOutputSchema,
        maxOutputTokens: 200,
        budget: params.budget,
      });
      const hintedText = await evaluate.baseline({
        primaryLanguage: params.primaryLanguage,
        problemStatement: pattern.problemStatement,
        judgeModelId: params.judgeModelId,
        judgeReasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        budget: params.budget,
        operatingConstraints,
        hint: hintOut.hint,
      });
      const reproductionPrompt = renderTemplate(judgeTemplate, {
        ...sharedVars,
        blindBaselines: `--- Baseline 1 (direct, hinted) ---\n${hintedText.trim()}`,
        minNovelty: String(minNovelty),
        adversarialCase: adversary.standardPracticeCase,
        adversaryStrength: String(adversary.strength),
      });
      const reproductionSamples: NoveltyJudgeOutput[] = [];
      for (let i = 0; i < JUDGE_SAMPLES; i++) {
        const { object } = await evaluate.score({
          stage: "novelty_judge",
          modelId: params.judgeModelId,
          reasoningEffort: params.judgeReasoningEffort,
          codexPath: params.codexPath,
          prompt: reproductionPrompt,
          schema: NoveltyJudgeOutputSchema,
          maxOutputTokens: 500,
          budget: params.budget,
        });
        reproductionSamples.push(object);
      }
      const reproduced =
        aggregateJudgeScores(reproductionSamples, adversary.strength, 1).audit.noveltyScore < minNovelty;
      escalation = {
        tier: reproduced ? "micro" : "full",
        constraintsUsed,
        hintUsed: hintOut.hint,
        probeStage: "hint",
      };
    }
    return { pattern, blindBaselines, audit, detail, escalation };
  });

  const kept: VerifiedPattern[] = [];
  const dropped: DroppedPatternLog[] = [];

  for (const ev of evaluations) {
    const keep = passesNoveltyThreshold(ev.audit, minNovelty);
    // The deterministic gate governs: normalize the recorded verdict so the audit trail agrees with the threshold decision.
    const audit: NoveltyJudgeOutput = { ...ev.audit, verdict: keep ? "keep" : "drop" };
    if (keep) {
      kept.push({
        pattern: ev.pattern,
        groundingVerified: params.groundingVerified,
        blindBaselineSummary: ev.blindBaselines,
        audit: { ...audit, status: "evaluated", ...(ev.detail ? { noveltyDetail: ev.detail } : {}), escalation: ev.escalation },
      });
    } else {
      dropped.push({
        patternId: ev.pattern.id,
        title: ev.pattern.title,
        stage: "novelty_gate",
        reason: audit.reasoning,
        noveltyScore: audit.noveltyScore,
        ...(ev.detail ? { noveltyDetail: ev.detail } : {}),
        escalation: ev.escalation,
      });
    }
  }

  return { kept, dropped };
}
