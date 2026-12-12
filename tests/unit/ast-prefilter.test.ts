import { describe, expect, it } from "bun:test";
import { BudgetLedger } from "../../src/core/budget";
import type { NoveltyJudgeOutput } from "../../src/schemas/novelty";
import { VerifiedPatternSchema } from "../../src/schemas/novelty";
import type { CandidatePattern } from "../../src/schemas/pattern";
import {
  collectKeptNoveltyAudits,
  DroppedPatternLogSchema,
  type StageCost,
} from "../../src/schemas/report";
import {
  computeStructuralPrefilter,
  extractCodeSketch,
} from "../../src/stages/04-novelty/ast-skeleton";
import { generateBlindBaseline } from "../../src/stages/04-novelty/baseline";
import { runNoveltyGate } from "../../src/stages/04-novelty/judge";

// Issue #189: a deterministic AST-skeleton pre-filter rejects patterns whose
// cited code is structurally reproduced by a blind baseline sketch, before
// judge tokens are spent. Conservatism is the design constraint: only
// near-identical structures reject; everything else reaches the judge with
// the similarity as one evidence input.

const QUEUE_METHOD = `  enqueue(item: T): boolean {
    if (this.items.length >= this.maxSize) {
      return false;
    }
    this.items.push(item);
    return true;
  }`;

const QUEUE_BASELINE_FN = `function tryEnqueue<T>(queue: T[], item: T, maxSize: number): boolean {
  if (queue.length >= maxSize) {
    return false;
  }
  queue.push(item);
  return true;
}`;

const QUEUE_RENAMED = `  offer(value: E): boolean {
    // renamed identifiers and a fresh comment must not change the skeleton
    if (this.entries.length >= this.capacity) {
      return false;
    }
    this.entries.push(value);
    return true;
  }`;

const LOOP_FN = `function sumAll(values: number[]): number {
  let total = 0;
  for (const v of values) {
    total += v;
  }
  return total;
}`;

const RECURSION_FN = `function sumAll(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  return values[0]! + sumAll(values.slice(1));
}`;

const MEMO_FN = `function memoize(fn: (n: number) => number): (n: number) => number {
  const cache = new Map<number, number>();
  return (n: number) => {
    const hit = cache.get(n);
    if (hit !== undefined) {
      return hit;
    }
    const value = fn(n);
    cache.set(n, value);
    return value;
  };
}`;

function fenced(code: string, lang = "typescript"): string {
  return `Here is the idiomatic solution a senior engineer would write.\n\n\`\`\`${lang}\n${code}\n\`\`\`\n`;
}

describe("extractCodeSketch (issue #189)", () => {
  it("extracts a fenced code block", () => {
    expect(extractCodeSketch(fenced(QUEUE_BASELINE_FN))).toBe(QUEUE_BASELINE_FN);
  });

  it("joins multiple fenced blocks and tolerates a missing language tag", () => {
    const text = `prose\n\n\`\`\`\n${LOOP_FN}\n\`\`\`\n\nmore prose\n\n\`\`\`typescript\n${MEMO_FN}\n\`\`\``;
    expect(extractCodeSketch(text)).toBe(`${LOOP_FN}\n${MEMO_FN}`);
  });

  it("returns null when the baseline has no fenced sketch", () => {
    expect(extractCodeSketch("Just use a mutex and retry a few times on contention.")).toBeNull();
  });
});

describe("computeStructuralPrefilter (issue #189)", () => {
  it("measures identical structure", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(QUEUE_BASELINE_FN)],
      citedCode: QUEUE_BASELINE_FN,
      language: "typescript",
    });
    expect(result).toEqual({ similarity: 1, verdict: "pass" });
  });

  it("measures renamed-only structure (identifiers and comments stripped)", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(QUEUE_RENAMED)],
      citedCode: QUEUE_METHOD,
      language: "typescript",
    });
    expect(result?.verdict).toBe("pass");
    expect(result?.similarity).toBeGreaterThanOrEqual(0.92);
  });

  it("measures when a baseline function reproduces a cited method fragment", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(QUEUE_BASELINE_FN)],
      citedCode: QUEUE_METHOD,
      language: "typescript",
    });
    expect(result?.verdict).toBe("pass");
  });

  it("passes loop-vs-recursion shapes of the same algorithm to the judge", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(RECURSION_FN)],
      citedCode: LOOP_FN,
      language: "typescript",
    });
    expect(result?.verdict).toBe("pass");
    expect(result?.similarity).toBeLessThan(0.92);
  });

  it("passes genuinely different mechanisms", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(MEMO_FN)],
      citedCode: QUEUE_METHOD,
      language: "typescript",
    });
    expect(result?.verdict).toBe("pass");
    expect(result?.similarity).toBeLessThan(0.6);
  });

  it("uses the closest baseline when several are provided", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(MEMO_FN), fenced(QUEUE_BASELINE_FN)],
      citedCode: QUEUE_METHOD,
      language: "typescript",
    });
    expect(result?.verdict).toBe("pass");
  });

  it("falls through (undefined) when no baseline carries a sketch", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: ["Guard the queue with a mutex and retry on contention. ".repeat(4)],
      citedCode: QUEUE_METHOD,
      language: "typescript",
    });
    expect(result).toBeUndefined();
  });

  it("falls through (undefined) on an unparseable sketch", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced("this is not code at all, just words in a fence")],
      citedCode: QUEUE_METHOD,
      language: "typescript",
    });
    expect(result).toBeUndefined();
  });

  it("falls through (undefined) for an unsupported language", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(QUEUE_BASELINE_FN, "cobol")],
      citedCode: QUEUE_METHOD,
      language: "cobol",
    });
    expect(result).toBeUndefined();
  });

  it("falls through (undefined) when the cited skeleton is too small to judge", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(QUEUE_BASELINE_FN)],
      citedCode: "return this.items.length < this.maxSize;",
      language: "typescript",
    });
    expect(result).toBeUndefined();
  });
});

// --- gate integration ---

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
      endLine: 9,
      verbatimSnippet: QUEUE_METHOD,
    },
  ],
  transferableRule: "Return a boolean backpressure signal from enqueue when capacity is reached.",
};

function judgeSample(noveltyScore: number): NoveltyJudgeOutput {
  return {
    noveltyScore,
    transferabilityScore: 4,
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

function makeEvaluate(baselineText: string) {
  const captured = { adversaryCalls: 0, judgePrompts: [] as string[] };
  const evaluate = {
    baseline: async () => baselineText,
    adversary: async () => {
      captured.adversaryCalls += 1;
      return {
        object: {
          standardPracticeCase: "Bounded queues with rejection are textbook producer-consumer practice.",
          strength: 2,
        },
        cost: fakeCost("novelty_adversary"),
      };
    },
    score: async (params: { prompt: string }) => {
      captured.judgePrompts.push(params.prompt);
      return { object: judgeSample(4), cost: fakeCost("novelty_judge") };
    },
  };
  return { evaluate, captured };
}

async function runGate(baselineText: string, thorough: boolean) {
  const { evaluate, captured } = makeEvaluate(baselineText);
  const result = await runNoveltyGate(
    {
      patterns: [pattern],
      primaryLanguage: "typescript",
      judgeModelId: "test-model",
      budget: new BudgetLedger(50),
      minNovelty: 3,
      groundingVerified: true,
      thorough,
      skipBreakageProof: true,
    },
    evaluate,
  );
  return { ...result, captured };
}

describe("novelty gate structural pre-filter (issue #189)", () => {
  it("always judges even identical structures in standard and thorough mode", async () => {
    for (const thorough of [false, true]) {
      const { kept, dropped, captured } = await runGate(fenced(QUEUE_BASELINE_FN), thorough);
      expect(kept).toHaveLength(1);
      expect(dropped).toHaveLength(0);
      expect(captured.judgePrompts).toHaveLength(thorough ? 3 : 1);
      expect(captured.adversaryCalls).toBe(thorough ? 1 : 0);
    }
  });

  it("does not mistake opposite capacity bounds for equivalent behavior", async () => {
    const code = "function hasCapacity(size: number, max: number) { if (size >= max) return false; return true; }";
    const baseline = code.replace(">=", "<");
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(baseline)], citedCode: code, language: "typescript",
    });
    expect(result?.similarity).toBeLessThan(1);
    expect(result?.verdict).toBe("pass");
    const { captured } = await runGate(fenced(baseline), false);
    expect(captured.judgePrompts).toHaveLength(1);
  });

  it("omits advisory evidence when the input is outside the measurement bounds", async () => {
    const result = await computeStructuralPrefilter({
      baselineTexts: [fenced(QUEUE_BASELINE_FN)], citedCode: QUEUE_BASELINE_FN.repeat(2000), language: "typescript",
    });
    expect(result).toBeUndefined();
  });

  it("passes different structures to the judge with a similarity evidence line", async () => {
    const { kept, captured } = await runGate(fenced(MEMO_FN), false);
    expect(kept).toHaveLength(1);
    expect(captured.judgePrompts).toHaveLength(1);
    expect(captured.judgePrompts[0]).toContain("Structural skeleton similarity");
    expect(captured.judgePrompts[0]).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
    expect(kept[0]!.audit).toMatchObject({
      structuralPrefilter: { verdict: "pass" },
    });
    const parsed = VerifiedPatternSchema.parse(kept[0]);
    expect(parsed.audit).toMatchObject({ structuralPrefilter: { verdict: "pass" } });
  });

  it("falls through to the judge unchanged when the baseline has no sketch", async () => {
    const prose = "Guard shared state with a mutex and retry on contention. ".repeat(6);
    const { kept, captured } = await runGate(prose, false);
    expect(kept).toHaveLength(1);
    expect(captured.judgePrompts[0]).not.toContain("Structural skeleton similarity");
    expect(captured.judgePrompts[0]).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
    expect(kept[0]!.audit).not.toHaveProperty("structuralPrefilter");
  });

  it("records the pre-filter verdict on judge drops too", async () => {
    const { evaluate } = makeEvaluate(fenced(MEMO_FN));
    evaluate.score = async () => ({ object: judgeSample(2), cost: fakeCost("novelty_judge") });
    const { dropped } = await runNoveltyGate(
      {
        patterns: [pattern],
        primaryLanguage: "typescript",
        judgeModelId: "test-model",
        budget: new BudgetLedger(50),
        minNovelty: 3,
        groundingVerified: true,
        thorough: false,
      },
      evaluate,
    );
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.stage).toBe("novelty_gate");
    expect(dropped[0]!.structuralPrefilter?.verdict).toBe("pass");
  });
});

describe("baseline sketch requirement (issue #189)", () => {
  it("asks for a fenced code sketch in the repo language", async () => {
    let prompt = "";
    await generateBlindBaseline({
      primaryLanguage: "typescript",
      problemStatement: pattern.problemStatement,
      judgeModelId: "test-model",
      budget: new BudgetLedger(50),
      llmCall: async (params: { prompt: string }) => {
        prompt = params.prompt;
        return { text: fenced(QUEUE_BASELINE_FN), cost: fakeCost("novelty_baseline") };
      },
    });
    expect(prompt).toContain("```typescript");
    expect(prompt).toMatch(/code sketch|fenced code block/i);
    expect(prompt).not.toContain(pattern.title);
  });
});

describe("report schema (issue #189)", () => {
  it("accepts structural_equivalence drops with a pre-filter record", () => {
    const parsed = DroppedPatternLogSchema.parse({
      patternId: pattern.id,
      title: pattern.title,
      stage: "structural_equivalence",
      reason: "Baseline sketch is structurally equivalent to the cited code.",
      structuralPrefilter: { similarity: 0.97, verdict: "rejected" },
    });
    expect(parsed.stage).toBe("structural_equivalence");
    expect(parsed.structuralPrefilter?.similarity).toBe(0.97);
  });

  it("collects kept audits carrying only a structural pre-filter record", async () => {
    const { kept } = await runGate(fenced(MEMO_FN), false);
    const audits = collectKeptNoveltyAudits(kept);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.audit.structuralPrefilter?.verdict).toBe("pass");
    expect(audits[0]!.audit.noveltyDetail).toBeUndefined();
  });
});
