import type { CandidatePattern } from "../../schemas/pattern";
import {
  NoveltyAdversaryOutputSchema,
  NoveltyJudgeOutputSchema,
  type NoveltyDetail,
  type NoveltyJudgeOutput,
  type VerifiedPattern,
} from "../../schemas/novelty";
import type { DroppedPatternLog } from "../../schemas/report";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { readCitationExcerpt } from "../03-miner/grounder";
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
}

const defaultEvaluation: NoveltyEvaluation = {
  baseline: generateBlindBaseline,
  adversary: callStructuredLlm,
  score: callStructuredLlm,
};

const JUDGE_SAMPLES = 3;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * Aggregates judge samples into one audit: median novelty, or the min when
 * samples disagree by >= 2 (recorded as min_disagreement). Transferability
 * is the median. The representative sample (first one matching the final
 * novelty) contributes anti-trigger quality and reasoning. Threshold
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
  const representative = samples.find((s) => s.noveltyScore === noveltyScore) ?? samples[0]!;
  return {
    audit: {
      ...representative,
      noveltyScore,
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

function buildCitedExcerpts(pattern: CandidatePattern, analysisRoot?: string): string {
  return pattern.citations
    .map((c) => {
      const text = (analysisRoot ? readCitationExcerpt(c, analysisRoot) : undefined) ?? c.verbatimSnippet;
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
  analysisRoot?: string;
}, evaluateOverride: Partial<NoveltyEvaluation> = {}): Promise<{ kept: VerifiedPattern[]; dropped: DroppedPatternLog[] }> {
  const evaluate: NoveltyEvaluation = { ...defaultEvaluation, ...evaluateOverride };
  const judgeTemplate = loadPromptTemplate("novelty-judge.md");
  const adversaryTemplate = loadPromptTemplate("novelty-adversary.md");
  const minNovelty = params.minNovelty ?? 3;

  const evaluations = await runWithConcurrency(params.patterns, 4, async (pattern) => {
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
      });
      baselines.push({ framing, text });
    }

    const blindBaselines = formatBaselines(baselines);
    const citedExcerpts = buildCitedExcerpts(pattern, params.analysisRoot);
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
    return { pattern, blindBaselines, audit, detail };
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
        audit: { ...audit, status: "evaluated", noveltyDetail: ev.detail },
      });
    } else {
      dropped.push({
        patternId: ev.pattern.id,
        title: ev.pattern.title,
        stage: "novelty_gate",
        reason: audit.reasoning,
        noveltyScore: audit.noveltyScore,
        noveltyDetail: ev.detail,
      });
    }
  }

  return { kept, dropped };
}
