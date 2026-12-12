import { describe, expect, it } from "bun:test";
import { BudgetLedger } from "../../src/core/budget";
import type { NoveltyJudgeOutput } from "../../src/schemas/novelty";
import { VerifiedPatternSchema } from "../../src/schemas/novelty";
import type { CandidatePattern } from "../../src/schemas/pattern";
import { StageCostSchema, type StageCost } from "../../src/schemas/report";
import { generateBlindBaselines } from "../../src/stages/04-novelty/baseline";
import { aggregateJudgeScores, runNoveltyGate } from "../../src/stages/04-novelty/judge";

// Issue #180: novelty is judged against 3 blind baselines with varied
// framings, an adversarial standard-practice pass precedes scoring, and the
// final score aggregates 3 judge samples (median, or min on disagreement).

const pattern: CandidatePattern = {
  id: "bounded-queue-backpressure",
  title: "Explicit Backpressure on Bounded Queue",
  category: "concurrency",
  maturityTag: "production_proven",
  evidenceStatus: "seen_explicit",
  problemStatement: "Unbounded in-memory queues cause OOM crashes under slow consumers.",
  naiveApproach: "Push items into an unbounded array and hope consumers catch up.",
  repoApproach: "Checks length against maxSize on enqueue and returns false to signal backpressure.",
  tradeOffs: ["Callers must handle rejected writes", "Fixed memory footprint"],
  whenToApply: ["Producer/consumer pipelines with bursty traffic"],
  antiTriggers: ["When every event must be buffered regardless of memory", "Single-item state"],
  citations: [
    {
      filePath: "queue.ts",
      startLine: 2,
      endLine: 4,
      verbatimSnippet: "  enqueue(item: T): boolean {\n    return this.items.length < this.maxSize;\n  }",
    },
  ],
  transferableRule: "Return a boolean backpressure signal from enqueue when capacity is reached.",
};

function judgeSample(noveltyScore: number, transferabilityScore = 4): NoveltyJudgeOutput {
  return {
    noveltyScore,
    transferabilityScore,
    antiTriggerQuality: "adequate",
    verdict: noveltyScore >= 3 ? "keep" : "drop",
    reasoning: `Sample reasoning for novelty ${noveltyScore} with enough length to pass.`,
  };
}

const fakeCost = (stage: StageCost["stage"]): StageCost => ({
  stage,
  model: "test-model",
  inputTokens: 10,
  outputTokens: 10,
  costUsd: 0,
  durationMs: 1,
});

interface Captured {
  baselineFramings: (string | undefined)[];
  adversaryCalls: { stage: string; maxOutputTokens: number; prompt: string }[];
  judgeCalls: { stage: string; maxOutputTokens: number; prompt: string }[];
}

function makeEvaluate(samples: NoveltyJudgeOutput[], adversaryStrength = 2) {
  const captured: Captured = { baselineFramings: [], adversaryCalls: [], judgeCalls: [] };
  let judgeIdx = 0;
  const evaluate = {
    baseline: async (params: { framing?: string | undefined; hint?: string | undefined }) => {
      captured.baselineFramings.push(params.framing);
      const label = params.hint ? "Hinted baseline" : `Blind baseline (${params.framing ?? "direct"})`;
      return `${label}: guard shared state with a mutex and retry on contention. `.repeat(6);
    },
    adversary: async (params: { stage: string; maxOutputTokens: number; prompt: string }) => {
      captured.adversaryCalls.push(params);
      return {
        object: {
          standardPracticeCase: "Bounded queues with rejection are textbook producer-consumer practice.",
          strength: adversaryStrength,
        },
        cost: fakeCost("novelty_adversary"),
      };
    },
    prover: async () => ({
      object: {
        hasBreakageCase: true,
        kind: "correctness" as const,
        scenario: "A bursty producer overflows the unbounded baseline queue while the consumer stalls.",
        violatedInvariant: "Queue memory stays bounded under bursty producers",
        reasoning: "The baseline grows without bound; the repo mechanism rejects writes at capacity.",
      },
      cost: fakeCost("breakage_prover"),
    }),
    score: async (params: { stage: string; maxOutputTokens: number; prompt: string }) => {
      captured.judgeCalls.push(params);
      const sample = samples[Math.min(judgeIdx, samples.length - 1)]!;
      judgeIdx += 1;
      return { object: sample, cost: fakeCost("novelty_judge") };
    },
    // Issue #187 hint probe: reproduction samples reuse the last score
    // sample (>= minNovelty in these fixtures), so kept patterns tier full.
    hint: async () => ({
      object: { hint: "bounded rejection signal" },
      cost: fakeCost("novelty_hint"),
    }),
  };
  return { evaluate, captured };
}

async function runGate(
  samples: NoveltyJudgeOutput[],
  opts: { minNovelty?: number; thorough?: boolean; adversaryStrength?: number } = {},
) {
  const { evaluate, captured } = makeEvaluate(samples, opts.adversaryStrength);
  const result = await runNoveltyGate(
    {
      patterns: [pattern],
      primaryLanguage: "typescript",
      judgeModelId: "test-model",
      budget: new BudgetLedger(50),
      minNovelty: opts.minNovelty ?? 3,
      groundingVerified: true,
      thorough: opts.thorough ?? true,
    },
    evaluate,
  );
  return { ...result, captured };
}

describe("multi-baseline generation (issue #180)", () => {
  it("generates 3 blind baselines with distinct framings and distinct prompts", async () => {
    const prompts: string[] = [];
    const baselines = await generateBlindBaselines({
      primaryLanguage: "typescript",
      problemStatement: pattern.problemStatement,
      judgeModelId: "test-model",
      budget: new BudgetLedger(50),
      llmCall: async (params: { stage: string; maxOutputTokens: number; prompt: string }) => {
        prompts.push(params.prompt);
        expect(params.stage).toBe("novelty_baseline");
        expect(params.maxOutputTokens).toBe(1200);
        return {
          text: "Use a bounded ring buffer and return false when full so producers can shed load. ".repeat(6),
          cost: fakeCost("novelty_baseline"),
        };
      },
    });

    expect(baselines).toHaveLength(3);
    expect(new Set(baselines.map((b) => b.framing)).size).toBe(3);
    expect(new Set(prompts).size).toBe(3);
    for (const prompt of prompts) {
      // Blind: the problem is present, the pattern never is.
      expect(prompt).toContain(pattern.problemStatement);
      expect(prompt).not.toContain(pattern.title);
      expect(prompt).not.toContain(pattern.repoApproach);
      expect(prompt).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
    }
  });

  it("keeps the stub retry per baseline (1200 then 1600)", async () => {
    const bounds: number[] = [];
    let calls = 0;
    const baselines = await generateBlindBaselines({
      primaryLanguage: "typescript",
      problemStatement: pattern.problemStatement,
      judgeModelId: "test-model",
      budget: new BudgetLedger(50),
      llmCall: async (params: { maxOutputTokens: number }) => {
        bounds.push(params.maxOutputTokens);
        calls += 1;
        return {
          text: calls === 1 ? "short" : "A bounded queue with explicit rejection keeps memory flat under bursts. ".repeat(6),
          cost: fakeCost("novelty_baseline"),
        };
      },
    });
    expect(baselines).toHaveLength(3);
    expect(bounds.slice(0, 2)).toEqual([1200, 1600]);
  });
});

describe("judge aggregation (issue #180)", () => {
  it("uses the same anti-trigger quality regardless of sample order", () => {
    const samples = (["weak", "adequate", "strict"] as const).map((antiTriggerQuality) =>
      ({ ...judgeSample(4), antiTriggerQuality }));
    expect(aggregateJudgeScores(samples, 3, 3).audit.antiTriggerQuality).toBe("adequate");
    expect(aggregateJudgeScores(samples.reverse(), 3, 3).audit.antiTriggerQuality).toBe("adequate");
  });

  it("takes the median novelty and median transferability across 3 samples", () => {
    const { audit, detail } = aggregateJudgeScores(
      [judgeSample(4, 5), judgeSample(3, 2), judgeSample(4, 4)],
      2,
      3,
    );
    expect(audit.noveltyScore).toBe(4);
    expect(audit.transferabilityScore).toBe(4);
    expect(detail).toEqual({
      baselineCount: 3,
      adversaryStrength: 2,
      judgeScores: [4, 3, 4],
      aggregation: "median",
    });
  });

  it("takes the min and records disagreement when samples spread by >= 2", () => {
    const { audit, detail } = aggregateJudgeScores(
      [judgeSample(5), judgeSample(2), judgeSample(4)],
      4,
      3,
    );
    expect(audit.noveltyScore).toBe(2);
    expect(detail.aggregation).toBe("min_disagreement");
    expect(detail.judgeScores).toEqual([5, 2, 4]);
  });

  it("keeps median at spread exactly 1", () => {
    const { audit, detail } = aggregateJudgeScores(
      [judgeSample(4), judgeSample(3), judgeSample(4)],
      1,
      3,
    );
    expect(audit.noveltyScore).toBe(4);
    expect(detail.aggregation).toBe("median");
  });
});

describe("novelty gate orchestration (issue #180)", () => {
  it("runs 3 baselines, one adversary pass, and 3 judge samples per pattern", async () => {
    const { kept, captured } = await runGate([judgeSample(4), judgeSample(4), judgeSample(3)]);

    expect(captured.baselineFramings).toHaveLength(3);
    expect(new Set(captured.baselineFramings).size).toBe(3);
    expect(captured.adversaryCalls).toHaveLength(1);
    expect(captured.adversaryCalls[0]!.stage).toBe("novelty_adversary");
    expect(captured.adversaryCalls[0]!.maxOutputTokens).toBe(400);
    expect(captured.judgeCalls).toHaveLength(3);
    for (const call of captured.judgeCalls) {
      expect(call.stage).toBe("novelty_judge");
      expect(call.maxOutputTokens).toBe(500);
      // All three baselines, the adversarial case, and cited excerpts reach the judge.
      expect(call.prompt).toContain("Blind baseline (direct)");
      expect(call.prompt).toContain("Blind baseline (simplest)");
      expect(call.prompt).toContain("Blind baseline (hardened)");
      expect(call.prompt).toContain("Bounded queues with rejection are textbook");
      expect(call.prompt).toContain("queue.ts");
      expect(call.prompt).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
    }
    expect(kept).toHaveLength(1);
    expect(kept[0]!.audit.noveltyScore).toBe(4);
    expect(kept[0]!.audit).toMatchObject({
      noveltyDetail: {
        baselineCount: 3,
        adversaryStrength: 2,
        judgeScores: [4, 4, 3],
        aggregation: "median",
      },
    });
  });

  it("uses one baseline and one judge by default", async () => {
    const { kept, captured } = await runGate([judgeSample(4)], { thorough: false });
    expect(captured.baselineFramings).toHaveLength(1);
    expect(captured.adversaryCalls).toHaveLength(0);
    expect(captured.judgeCalls).toHaveLength(1);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.audit).not.toHaveProperty("noveltyDetail");
  });

  it("uses the evidence snapshot previously verified against disk", async () => {
    const { captured } = await runGate([judgeSample(4), judgeSample(4), judgeSample(4)]);
    expect(captured.judgeCalls[0]!.prompt).toContain("return this.items.length < this.maxSize;");
  });

  it("preserves threshold semantics at the boundary: aggregated 3 keeps at minNovelty 3", async () => {
    const { kept, dropped } = await runGate([judgeSample(3), judgeSample(3), judgeSample(4)], {
      minNovelty: 3,
    });
    expect(kept).toHaveLength(1);
    expect(dropped).toHaveLength(0);
    expect(kept[0]!.audit.noveltyScore).toBe(3);
  });

  it("drops on disagreement-min below threshold and records the detail on the drop log", async () => {
    const { kept, dropped } = await runGate([judgeSample(5), judgeSample(2), judgeSample(4)], {
      minNovelty: 3,
      adversaryStrength: 5,
    });
    expect(kept).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.noveltyScore).toBe(2);
    expect(dropped[0]!.noveltyDetail).toEqual({
      baselineCount: 3,
      adversaryStrength: 5,
      judgeScores: [5, 2, 4],
      aggregation: "min_disagreement",
    });
  });
});

describe("report schema (issue #180)", () => {
  it("accepts novelty_adversary as a cost stage", () => {
    expect(StageCostSchema.parse(fakeCost("novelty_adversary")).stage).toBe("novelty_adversary");
  });

  it("round-trips noveltyDetail on a verified pattern audit", async () => {
    const { kept } = await runGate([judgeSample(4), judgeSample(5), judgeSample(4)]);
    const parsed = VerifiedPatternSchema.parse(kept[0]);
    expect(parsed.audit).toMatchObject({ noveltyDetail: { judgeScores: [4, 5, 4] } });
  });
});
