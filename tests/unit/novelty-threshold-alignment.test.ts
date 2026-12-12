import { describe, expect, it } from "bun:test";
import { BudgetLedger } from "../../src/core/budget";
import type { NoveltyJudgeOutput } from "../../src/schemas/novelty";
import type { CandidatePattern } from "../../src/schemas/pattern";
import type { StageCost } from "../../src/schemas/report";
import { renderPatternFile } from "../../src/stages/05-compiler/render-pattern";
import { runNoveltyGate } from "../../src/stages/04-novelty/judge";

// Mocked judge: runNoveltyGate must render the configured threshold into the
// judge prompt and record a verdict that agrees with the deterministic gate
// decision, even when the judge's own verdict contradicts its numeric scores.
let judgeAudit: NoveltyJudgeOutput;
let capturedJudgePrompt = "";

const fakeCost: StageCost = {
  stage: "novelty_judge",
  model: "test-model",
  inputTokens: 10,
  outputTokens: 10,
  costUsd: 0,
  durationMs: 1,
};

const evaluate = {
  score: async (params: { prompt: string }) => {
    capturedJudgePrompt = params.prompt;
    return { object: judgeAudit, cost: fakeCost };
  },
  adversary: async () => ({
    object: {
      standardPracticeCase: "A mutex-guarded queue is standard practice; the case rests on the baseline.",
      strength: 3,
    },
    cost: fakeCost,
  }),
  baseline: async () =>
    "The standard approach guards shared state with a mutex and retries on contention. ".repeat(10),
  prover: async () => ({
    object: {
      hasBreakageCase: true,
      kind: "correctness" as const,
      scenario: "A bursty producer overflows the unbounded baseline queue while the consumer stalls.",
      violatedInvariant: "Queue memory stays bounded under bursty producers",
      reasoning: "The baseline grows without bound; the repo mechanism rejects writes at capacity.",
    },
    cost: fakeCost,
  }),
};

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
      startLine: 4,
      endLine: 10,
      verbatimSnippet: "  enqueue(item: T): boolean {\n    return true;\n  }",
    },
  ],
  transferableRule: "Return a boolean backpressure signal from enqueue when capacity is reached.",
};

function audit(overrides: Partial<NoveltyJudgeOutput>): NoveltyJudgeOutput {
  return {
    noveltyScore: 3,
    transferabilityScore: 4,
    antiTriggerQuality: "adequate",
    verdict: "drop",
    reasoning: "Project-specific invariant with clear anti-triggers and transfer value.",
    ...overrides,
  };
}

async function runGate(minNovelty: number, groundingVerified = true) {
  return runNoveltyGate({
    patterns: [pattern],
    primaryLanguage: "typescript",
    judgeModelId: "test-model",
    budget: new BudgetLedger(2.0),
    minNovelty,
    groundingVerified,
  }, evaluate);
}

describe("Novelty gate threshold alignment (issue #48)", () => {
  it("renders the configured threshold into the judge prompt at 3 and at 4", async () => {
    judgeAudit = audit({});
    await runGate(3);
    expect(capturedJudgePrompt).toContain("noveltyScore >= 3");
    expect(capturedJudgePrompt).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);

    judgeAudit = audit({ noveltyScore: 4, verdict: "keep" });
    await runGate(4);
    expect(capturedJudgePrompt).toContain("noveltyScore >= 4");
    expect(capturedJudgePrompt).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
  });

  it("records verdict=keep when the gate keeps a score-3 pattern at threshold 3 despite a drop verdict", async () => {
    // Judge followed the old fixed-4 instruction and voted drop for a score of 3.
    judgeAudit = audit({ verdict: "drop" });
    const { kept, dropped } = await runGate(3);
    expect(dropped).toHaveLength(0);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.audit.verdict).toBe("keep");
  });

  it("drops the same numeric scores at threshold 4 despite a keep verdict", async () => {
    judgeAudit = audit({ verdict: "keep" });
    const { kept, dropped } = await runGate(4);
    expect(kept).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.patternId).toBe(pattern.id);
  });

  it("records verdict=keep when scores pass at threshold 4 despite a drop verdict", async () => {
    judgeAudit = audit({ noveltyScore: 5, antiTriggerQuality: "strict", verdict: "drop" });
    const { kept, dropped } = await runGate(4);
    expect(dropped).toHaveLength(0);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.audit.verdict).toBe("keep");
  });
});

for (const verified of [true, false]) {
  it(`preserves grounding verified=${verified} after scoring and rendering`, async () => {
    judgeAudit = audit({ noveltyScore: 5, antiTriggerQuality: "strict" });
    const { kept } = await runGate(4, verified);
    expect(kept[0]?.groundingVerified).toBe(verified);
    const { markdown } = renderPatternFile(kept[0]!, "typescript");
    expect(markdown).toContain(verified ? "## Verified Source Evidence" : "## Unverified Source Evidence");
    expect(markdown).not.toContain(verified ? "## Unverified Source Evidence" : "## Verified Source Evidence");
  });
}
