import { describe, expect, it } from "bun:test";
import { BudgetLedger } from "../../src/core/budget";
import type { NoveltyJudgeOutput, VerifiedPattern } from "../../src/schemas/novelty";
import { VerifiedPatternSchema } from "../../src/schemas/novelty";
import type { CandidatePattern } from "../../src/schemas/pattern";
import type { RepoProfile } from "../../src/schemas/repo-profile";
import { DroppedPatternLogSchema, StageCostSchema, type StageCost } from "../../src/schemas/report";
import { generateBlindBaseline } from "../../src/stages/04-novelty/baseline";
import { runNoveltyGate } from "../../src/stages/04-novelty/judge";
import { renderPatternFile } from "../../src/stages/05-compiler/render-pattern";
import { renderSkillIndex } from "../../src/stages/05-compiler/render-skill";

// Issue #187: baselines are matched to the repo's operating constraints,
// a hint-drop probe distinguishes forgotten knowledge from genuine novelty,
// and output is tiered full / micro-trigger / latent.

const CONSTRAINTS = ["Zero-allocation hot path", "Sub-microsecond p99 latency budget"];
const MECHANISM_PHRASE = "Checks length against maxSize on enqueue";

const pattern: CandidatePattern = {
  id: "bounded-queue-backpressure",
  title: "Explicit Backpressure on Bounded Queue",
  category: "concurrency",
  maturityTag: "production_proven",
  evidenceStatus: "seen_explicit",
  problemStatement: "Unbounded in-memory queues cause OOM crashes under slow consumers.",
  naiveApproach: "Push items into an unbounded array and hope consumers catch up.",
  repoApproach: `${MECHANISM_PHRASE} and returns false to signal backpressure.`,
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
  baselineParams: { framing?: string | undefined; operatingConstraints?: string[] | undefined; hint?: string | undefined }[];
  hintPrompts: string[];
  judgePrompts: string[];
}

function makeEvaluate(scoreSamples: NoveltyJudgeOutput[], reproductionSamples: NoveltyJudgeOutput[]) {
  const captured: Captured = { baselineParams: [], hintPrompts: [], judgePrompts: [] };
  let scoreIdx = 0;
  let reproductionIdx = 0;
  const evaluate = {
    baseline: async (params: { framing?: string | undefined; operatingConstraints?: string[] | undefined; hint?: string | undefined }) => {
      captured.baselineParams.push(params);
      const label = params.hint ? "Hinted baseline" : `Blind baseline (${params.framing ?? "direct"})`;
      return `${label}: guard shared state with a mutex and retry on contention. `.repeat(6);
    },
    adversary: async () => ({
      object: {
        standardPracticeCase: "Bounded queues with rejection are textbook producer-consumer practice.",
        strength: 2,
      },
      cost: fakeCost("novelty_adversary"),
    }),
    score: async (params: { prompt: string }) => {
      captured.judgePrompts.push(params.prompt);
      const isReproduction = params.prompt.includes("Hinted baseline");
      const pool = isReproduction ? reproductionSamples : scoreSamples;
      const sampleIndex = isReproduction ? reproductionIdx++ : scoreIdx++;
      const sample = pool[Math.min(sampleIndex, pool.length - 1)]!;
      return { object: sample, cost: fakeCost("novelty_judge") };
    },
    hint: async (params: { stage: string; maxOutputTokens: number; prompt: string }) => {
      captured.hintPrompts.push(params.prompt);
      expect(params.stage).toBe("novelty_hint");
      expect(params.maxOutputTokens).toBe(200);
      return { object: { hint: "bounded rejection signal" }, cost: fakeCost("novelty_hint") };
    },
  };
  return { evaluate, captured };
}

async function runGate(
  scoreSamples: NoveltyJudgeOutput[],
  reproductionSamples: NoveltyJudgeOutput[],
  opts: { thorough?: boolean; operatingConstraints?: string[] } = {},
) {
  const { evaluate, captured } = makeEvaluate(scoreSamples, reproductionSamples);
  const result = await runNoveltyGate(
    {
      patterns: [pattern],
      primaryLanguage: "typescript",
      judgeModelId: "test-model",
      budget: new BudgetLedger(50),
      minNovelty: 3,
      groundingVerified: true,
      thorough: opts.thorough ?? true,
      operatingConstraints: opts.operatingConstraints ?? CONSTRAINTS,
      constraintProbe: true,
      skipBreakageProof: true,
    },
    evaluate,
  );
  return { ...result, captured };
}

describe("constraint-matched baselines (issue #187)", () => {
  it("injects operating constraints into the baseline prompt without leaking the solution", async () => {
    const prompts: string[] = [];
    await generateBlindBaseline({
      primaryLanguage: "typescript",
      problemStatement: pattern.problemStatement,
      judgeModelId: "test-model",
      budget: new BudgetLedger(50),
      operatingConstraints: CONSTRAINTS,
      llmCall: async (params: { prompt: string }) => {
        prompts.push(params.prompt);
        return {
          text: "Use a bounded ring buffer and return false when full so producers can shed load. ".repeat(6),
          cost: fakeCost("novelty_baseline"),
        };
      },
    });
    expect(prompts).toHaveLength(1);
    for (const c of CONSTRAINTS) expect(prompts[0]).toContain(c);
    expect(prompts[0]).toContain(pattern.problemStatement);
    // Solution-free: constraints and problem only, never the mechanism.
    expect(prompts[0]).not.toContain(MECHANISM_PHRASE);
    expect(prompts[0]).not.toContain(pattern.transferableRule);
    expect(prompts[0]).not.toContain(pattern.title);
    expect(prompts[0]).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
  });

  it("leaves the baseline prompt unchanged when no constraints are supplied", async () => {
    const prompts: string[] = [];
    await generateBlindBaseline({
      primaryLanguage: "typescript",
      problemStatement: pattern.problemStatement,
      judgeModelId: "test-model",
      budget: new BudgetLedger(50),
      llmCall: async (params: { prompt: string }) => {
        prompts.push(params.prompt);
        return {
          text: "Use a bounded ring buffer and return false when full so producers can shed load. ".repeat(6),
          cost: fakeCost("novelty_baseline"),
        };
      },
    });
    expect(prompts[0]).not.toContain("Operating Constraints");
    expect(prompts[0]).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
  });

  it("threads constraints into thorough baselines without changing the standard path", async () => {
    const thoroughRun = await runGate([judgeSample(2), judgeSample(2), judgeSample(2)], []);
    expect(thoroughRun.captured.baselineParams).toHaveLength(3);
    for (const p of thoroughRun.captured.baselineParams) {
      expect(p.operatingConstraints).toEqual(CONSTRAINTS);
    }

    const standardRun = await runGate([judgeSample(4)], [], { thorough: false });
    expect(standardRun.captured.baselineParams).toHaveLength(1);
    expect(standardRun.captured.baselineParams[0]!.operatingConstraints).toBeUndefined();
    expect(standardRun.captured.hintPrompts).toHaveLength(0);
    expect(standardRun.captured.judgePrompts).toHaveLength(1);
    expect(standardRun.kept[0]!.audit).not.toHaveProperty("escalation");
  });
});

describe("hint-drop probe and tiering (issue #187)", () => {
  it("tiers micro when the hinted baseline reproduces the mechanism", async () => {
    const { kept, dropped, captured } = await runGate(
      [judgeSample(4), judgeSample(4), judgeSample(4)],
      [judgeSample(2), judgeSample(2), judgeSample(2)],
    );
    expect(dropped).toHaveLength(0);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.audit).toMatchObject({
      escalation: {
        tier: "micro",
        constraintsUsed: true,
        probeStage: "hint",
        hintUsed: "bounded rejection signal",
        hintJudgeScores: [2, 2, 2],
        hintAggregation: "median",
      },
    });
    // The hinted baseline was generated with constraints + hint.
    const hinted = captured.baselineParams.find((p) => p.hint !== undefined);
    expect(hinted?.hint).toBe("bounded rejection signal");
    expect(hinted?.operatingConstraints).toEqual(CONSTRAINTS);
  });

  it("uses only the hinted answer and records the unanimous/discordant score evidence", async () => {
    const { kept, captured } = await runGate(
      [judgeSample(5), judgeSample(5), judgeSample(5)],
      [judgeSample(4), judgeSample(2), judgeSample(4)],
    );
    expect(kept[0]!.audit).toMatchObject({
      escalation: { tier: "micro", hintJudgeScores: [4, 2, 4], hintAggregation: "min_disagreement" },
    });
    for (const prompt of captured.judgePrompts.slice(3)) {
      expect(prompt).toContain("HINTED ANSWER (one baseline)");
      expect(prompt).not.toContain("Blind baseline (direct)");
      expect(prompt).not.toContain("textbook producer-consumer practice");
    }
  });

  it("tiers full when even the hinted baseline cannot reproduce the mechanism", async () => {
    const { kept } = await runGate(
      [judgeSample(5), judgeSample(4), judgeSample(5)],
      [judgeSample(4), judgeSample(4), judgeSample(4)],
    );
    expect(kept).toHaveLength(1);
    expect(kept[0]!.audit).toMatchObject({
      escalation: { tier: "full", constraintsUsed: true, probeStage: "hint" },
    });
  });

  it("tiers latent and never probes when constraint-matched baselines already reproduce it", async () => {
    const { kept, dropped, captured } = await runGate(
      [judgeSample(2), judgeSample(2), judgeSample(2)],
      [judgeSample(2), judgeSample(2), judgeSample(2)],
    );
    expect(kept).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      stage: "novelty_gate",
      escalation: { tier: "latent", constraintsUsed: true, probeStage: "constraints" },
    });
    expect(captured.hintPrompts).toHaveLength(0);
  });

  it("never lets the hint prompt see the mechanism, rule, title, or citations", async () => {
    const { captured } = await runGate(
      [judgeSample(4), judgeSample(4), judgeSample(4)],
      [judgeSample(4), judgeSample(4), judgeSample(4)],
    );
    expect(captured.hintPrompts).toHaveLength(1);
    const prompt = captured.hintPrompts[0]!;
    expect(prompt).toContain(pattern.category);
    expect(prompt).toContain(pattern.problemStatement);
    expect(prompt).not.toContain(MECHANISM_PHRASE);
    expect(prompt).not.toContain(pattern.repoApproach);
    expect(prompt).not.toContain(pattern.transferableRule);
    expect(prompt).not.toContain(pattern.title);
    expect(prompt).not.toContain("queue.ts");
    expect(prompt).not.toContain("maxSize");
    expect(prompt).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
  });

  it("does not smuggle sub-threshold patterns into micro: probe only runs after the gate passes", async () => {
    // Novelty passes but transferability fails: no probe, no micro.
    const { kept, dropped, captured } = await runGate(
      [judgeSample(5, 2), judgeSample(5, 2), judgeSample(5, 2)],
      [judgeSample(2), judgeSample(2), judgeSample(2)],
    );
    expect(kept).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    expect(captured.hintPrompts).toHaveLength(0);
    expect(dropped[0]!.escalation).toBeUndefined();
  });
});

describe("micro-trigger compilation (issue #187)", () => {
  const profile: RepoProfile = {
    repoName: "fixture-repo",
    skillSlug: "fixture-repo",
    source: "https://example.invalid/fixture-repo",
    primaryLanguage: "typescript",
    commitSha: "abc123",
    subpath: "",
    analyzedAt: "2026-12-12T00:00:00.000Z",
    worktreeDirty: false,
    worktreeStatus: "clean",
    languages: [{ language: "typescript", fileCount: 10, loc: 1000, sharePercent: 100 }],
    totalFilesScanned: 10,
    skippedOversizedFiles: [],
    maturity: {
      classification: "production",
      hasCiWorkflows: true,
      hasBenchmarks: false,
      hasStrictTyping: true,
      testToSourceRatio: 0.5,
      experimentalMarkersPerKloc: 0,
    },
  };

  function vp(tier: "full" | "micro", id: string): VerifiedPattern {
    return {
      pattern: { ...pattern, id, title: `Pattern ${id} Title Here` },
      groundingVerified: true,
      blindBaselineSummary: "baseline summary",
      audit: {
        noveltyScore: 4,
        transferabilityScore: 4,
        antiTriggerQuality: "adequate",
        verdict: "keep",
        reasoning: "Reasoning with enough length to satisfy the schema minimum.",
        status: "evaluated",
        escalation: { tier, constraintsUsed: true, probeStage: "hint" },
      },
    };
  }

  it("retains canonical links and anti-triggers for micro and full audit tiers", () => {
    const micro = vp("micro", "micro-one");
    const { markdown } = renderSkillIndex({
      profile,
      operatingConstraints: CONSTRAINTS,
      patterns: [micro, vp("full", "full-one")],
    });
    expect(markdown).toContain("[`01-micro-one.md`](references/patterns/01-micro-one.md)");
    expect(markdown).toContain("[`02-full-one.md`](references/patterns/02-full-one.md)");
    const microFile = renderPatternFile(micro, profile.primaryLanguage).markdown;
    for (const antiTrigger of pattern.antiTriggers) expect(microFile).toContain(antiTrigger);
    expect(microFile).toContain("queue.ts");
  });

  it("keeps full-only skills byte-stable in structure (no micro markers)", () => {
    const { markdown } = renderSkillIndex({
      profile,
      operatingConstraints: CONSTRAINTS,
      patterns: [vp("full", "full-one")],
    });
    expect(markdown).not.toContain("Micro-trigger:");
    expect(markdown).toContain("[`01-full-one.md`](references/patterns/01-full-one.md)");
  });
});

describe("escalation report shape (issue #187)", () => {
  it("round-trips escalation on a verified pattern audit", async () => {
    const { kept } = await runGate(
      [judgeSample(4), judgeSample(4), judgeSample(4)],
      [judgeSample(2), judgeSample(2), judgeSample(2)],
    );
    const parsed = VerifiedPatternSchema.parse(kept[0]);
    expect(parsed.audit).toMatchObject({ escalation: { tier: "micro", probeStage: "hint" } });
  });

  it("accepts escalation on drop logs and novelty_hint as a cost stage", () => {
    const log = DroppedPatternLogSchema.parse({
      patternId: "x",
      title: "Some Title",
      stage: "novelty_gate",
      reason: "reason",
      noveltyScore: 2,
      escalation: { tier: "latent", constraintsUsed: true, probeStage: "constraints" },
    });
    expect(log.escalation?.tier).toBe("latent");
    expect(StageCostSchema.parse(fakeCost("novelty_hint")).stage).toBe("novelty_hint");
  });
});
