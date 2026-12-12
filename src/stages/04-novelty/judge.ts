import type { CandidatePattern } from "../../schemas/pattern";
import type { PatternEvolution } from "../../schemas/git-evolution";
import type { BreakageCase } from "../../schemas/breakage-proof";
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
import { formatEvolutionForPrompt } from "../02-signals/git-evolution";
import { BASELINE_FRAMINGS, generateBlindBaseline, type BlindBaseline } from "./baseline";
import { computeStructuralPrefilter, type StructuralPrefilterResult } from "./ast-skeleton";
import { proveBreakageCase, type BreakageProverLlm, type EdgeCaseTestEvidence } from "./breakage-prover";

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
  prover: BreakageProverLlm;
  hint: (params: Parameters<typeof callStructuredLlm<typeof NoveltyHintOutputSchema>>[0]) =>
    ReturnType<typeof callStructuredLlm<typeof NoveltyHintOutputSchema>>;
}

const defaultEvaluation: NoveltyEvaluation = {
  baseline: generateBlindBaseline,
  adversary: callStructuredLlm,
  score: callStructuredLlm,
  prover: callStructuredLlm,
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

function structuralEvidenceLine(value: StructuralPrefilterResult | undefined): string | undefined {
  return value ? `Structural skeleton similarity: ${value.similarity.toFixed(3)}. This is advisory shape overlap, not behavioral equivalence; compare boundaries, constants, state transitions, and error behavior independently.` : undefined;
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
  constraintProbe?: boolean | undefined;
  /** Cited-file git evolution evidence per pattern ID, shown to the judge as history context. */
  evolutionByPatternId?: ReadonlyMap<string, PatternEvolution> | undefined;
  /** Repo operating constraints; the prover's only allowed budget source. */
  operatingConstraints?: string[] | undefined;
  /** Edge-case test evidence for corroboration checks. */
  edgeCaseTests?: EdgeCaseTestEvidence[] | undefined;
  /** Skip the counterfactual breakage proof (recorded in the report). */
  skipBreakageProof?: boolean | undefined;
}, evaluateOverride: Partial<NoveltyEvaluation> = {}): Promise<{ kept: VerifiedPattern[]; dropped: DroppedPatternLog[]; breakageProofSkipped: boolean }> {
  const evaluate: NoveltyEvaluation = { ...defaultEvaluation, ...evaluateOverride };
  const judgeTemplate = loadPromptTemplate(params.thorough ? "novelty-judge.md" : "novelty-judge-standard.md");
  const adversaryTemplate = loadPromptTemplate("novelty-adversary.md");
  const constraintProbe = params.thorough && params.constraintProbe;
  const hintTemplate = constraintProbe ? loadPromptTemplate("novelty-hint.md") : "";
  const hintJudgeTemplate = constraintProbe ? loadPromptTemplate("novelty-hint-judge.md") : "";
  const minNovelty = params.minNovelty ?? 3;
  const operatingConstraints = constraintProbe ? params.operatingConstraints : undefined;
  const constraintsUsed = (operatingConstraints ?? []).some((c) => c.trim().length > 0);

  const evaluations = await runWithConcurrency(params.patterns, 4, async (pattern) => {
    const evolution = params.evolutionByPatternId?.get(pattern.id);
    const gitEvolution = evolution ? formatEvolutionForPrompt(evolution) : undefined;
    const citedCode = pattern.citations.map((citation) => citation.verbatimSnippet).join("\n");
    const measure = (baselineTexts: string[]) => computeStructuralPrefilter({
      baselineTexts, citedCode, language: params.primaryLanguage,
    });
    if (!params.thorough) {
      const blindBaseline = await evaluate.baseline({
        primaryLanguage: params.primaryLanguage,
        problemStatement: pattern.problemStatement,
        judgeModelId: params.judgeModelId,
        judgeReasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        budget: params.budget,
      });
      const prefilter = await measure([blindBaseline]);
      const { object: audit } = await evaluate.score({
        stage: "novelty_judge",
        modelId: params.judgeModelId,
        reasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        prompt: renderTemplate(judgeTemplate, { ...patternPromptVars(pattern), minNovelty: String(minNovelty), blindBaseline, gitEvolution, structuralEvidence: structuralEvidenceLine(prefilter) }),
        schema: NoveltyJudgeOutputSchema,
        maxOutputTokens: 500,
        budget: params.budget,
      });
      return { pattern, blindBaselines: blindBaseline, audit, detail: undefined, evolution, prefilter, escalation: undefined };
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

    const prefilter = await measure(baselines.map(({ text }) => text));
    const blindBaselines = formatBaselines(baselines);
    const citedExcerpts = buildCitedExcerpts(pattern);
    const sharedVars = { ...patternPromptVars(pattern), blindBaselines, citedExcerpts, gitEvolution };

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
      structuralEvidence: structuralEvidenceLine(prefilter),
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
    let escalation: EscalationDetail | undefined = constraintProbe && audit.noveltyScore < minNovelty
      ? { tier: "latent", constraintsUsed, probeStage: constraintsUsed ? "constraints" : "none" }
      : undefined;
    if (constraintProbe && passesNoveltyThreshold(audit, minNovelty)) {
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
      const reproductionPrompt = renderTemplate(hintJudgeTemplate, {
        ...patternPromptVars(pattern),
        citedExcerpts,
        hintedAnswer: hintedText.trim(),
        operatingConstraintsLabel: operatingConstraints?.filter((c) => c.trim()).join("; ") || "(none stated)",
        minNovelty: String(minNovelty),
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
      const hintJudgeScores = reproductionSamples.map((sample) => sample.noveltyScore);
      const spread = Math.max(...hintJudgeScores) - Math.min(...hintJudgeScores);
      const hintAggregation = spread >= 2 ? "min_disagreement" : "median";
      const hintNoveltyScore = spread >= 2 ? Math.min(...hintJudgeScores) : median(hintJudgeScores);
      const reproduced = hintNoveltyScore < minNovelty;
      escalation = {
        tier: reproduced ? "micro" : "full",
        constraintsUsed,
        hintUsed: hintOut.hint,
        probeStage: "hint",
        hintJudgeScores,
        hintAggregation,
      };
    }
    return { pattern, blindBaselines, audit, detail, escalation, evolution, prefilter };
  });

  const kept: VerifiedPattern[] = [];
  const dropped: DroppedPatternLog[] = [];
  let breakageProofSkipped = true;

  for (const ev of evaluations) {
    const keep = passesNoveltyThreshold(ev.audit, minNovelty);
    // The deterministic gate governs: normalize the recorded verdict so the audit trail agrees with the threshold decision.
    const audit: NoveltyJudgeOutput = { ...ev.audit, verdict: keep ? "keep" : "drop" };
    if (!keep) {
      dropped.push({
        patternId: ev.pattern.id,
        title: ev.pattern.title,
        stage: "novelty_gate",
        reason: audit.reasoning,
        noveltyScore: audit.noveltyScore,
        ...(ev.detail ? { noveltyDetail: ev.detail } : {}),
        ...(ev.prefilter ? { structuralPrefilter: ev.prefilter } : {}),
        ...(ev.evolution ? { evolution: ev.evolution } : {}),
        ...(ev.escalation ? { escalation: ev.escalation } : {}),
      });
      continue;
    }

    // Counterfactual breakage proof (issue #188): novelty alone is not
    // value — a kept pattern must name where the baseline actually breaks.
    let breakageCase: BreakageCase | undefined;
    if (!params.skipBreakageProof) {
      breakageProofSkipped = false;
      const proof = await proveBreakageCase({
        pattern: ev.pattern,
        baselines: ev.blindBaselines,
        operatingConstraints: params.operatingConstraints ?? [],
        edgeCaseTests: params.edgeCaseTests ?? [],
        modelId: params.judgeModelId,
        reasoningEffort: params.judgeReasoningEffort,
        codexPath: params.codexPath,
        budget: params.budget,
        llmCall: evaluate.prover,
      });
      if (!proof.proven) {
        dropped.push({
          patternId: ev.pattern.id,
          title: ev.pattern.title,
          stage: "breakage_proof",
          reason: proof.reason,
          noveltyScore: audit.noveltyScore,
          ...(ev.detail ? { noveltyDetail: ev.detail } : {}),
        ...(ev.prefilter ? { structuralPrefilter: ev.prefilter } : {}),
        });
        continue;
      }
      breakageCase = proof.breakageCase;
    }

    kept.push({
      pattern: ev.pattern,
      groundingVerified: params.groundingVerified,
      blindBaselineSummary: ev.blindBaselines,
      audit: {
        ...audit,
        status: "evaluated",
        ...(ev.detail ? { noveltyDetail: ev.detail } : {}),
        ...(ev.prefilter ? { structuralPrefilter: ev.prefilter } : {}),
        ...(breakageCase ? { breakageCase } : {}),
        ...(ev.escalation ? { escalation: ev.escalation } : {}),
      },
      ...(ev.evolution ? { evolution: ev.evolution } : {}),
    });
  }

  return { kept, dropped, breakageProofSkipped };
}
