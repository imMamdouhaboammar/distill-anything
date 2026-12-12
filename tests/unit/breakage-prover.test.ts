import { describe, expect, it } from "bun:test";
import { BudgetLedger } from "../../src/core/budget";
import { BreakageProverOutputSchema } from "../../src/schemas/breakage-proof";
import type { CandidatePattern } from "../../src/schemas/pattern";
import type { NoveltyJudgeOutput } from "../../src/schemas/novelty";
import {
  collectKeptNoveltyAudits,
  DistillReportSchema,
  type StageCost,
} from "../../src/schemas/report";
import type { SignalFile } from "../../src/schemas/signal-bundle";
import {
  edgeCaseTestEvidence,
  proveBreakageCase,
  verifyCorroboration,
  type EdgeCaseTestEvidence,
} from "../../src/stages/04-novelty/breakage-prover";
import { runNoveltyGate } from "../../src/stages/04-novelty/judge";

// Issue #188: a pattern that passes the novelty threshold must also name a
// concrete counterfactual breakage case — a scenario where the baseline
// approach violates an invariant or an operating-constraint budget and the
// repo mechanism does not. No statable case → dropped at breakage_proof.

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

const CONSTRAINTS = ["Queue memory must stay under 64MB under bursty producers"];

const TEST_EVIDENCE: EdgeCaseTestEvidence[] = [
  {
    path: "tests/queue.test.ts",
    excerpt: "0001 | it('rejects enqueue beyond maxSize under burst', () => {\n0002 |   expect(q.enqueue(x)).toBe(false);\n0003 | });",
  },
];

const fakeCost = (stage: StageCost["stage"]): StageCost => ({
  stage,
  model: "test-model",
  inputTokens: 10,
  outputTokens: 10,
  costUsd: 0,
  durationMs: 1,
});

function proverLlm(object: unknown, captured?: { prompt?: string; stage?: string; maxOutputTokens?: number }) {
  return async (params: { stage: string; maxOutputTokens: number; prompt: string }) => {
    if (captured) {
      captured.prompt = params.prompt;
      captured.stage = params.stage;
      captured.maxOutputTokens = params.maxOutputTokens;
    }
    return { object, cost: fakeCost("breakage_prover") };
  };
}

describe("BreakageProverOutputSchema (issue #188)", () => {
  it("accepts a concrete case and an honest no-case verdict", () => {
    expect(
      BreakageProverOutputSchema.safeParse({
        hasBreakageCase: true,
        kind: "correctness",
        scenario: "Producer bursts 10k items while the consumer stalls for 5s.",
        violatedInvariant: "Queue memory must stay under 64MB under bursty producers",
        reasoning: "The unbounded baseline grows past the memory budget; the bounded queue rejects writes.",
      }).success,
    ).toBe(true);
    expect(
      BreakageProverOutputSchema.safeParse({
        hasBreakageCase: false,
        kind: "correctness",
        scenario: "",
        violatedInvariant: "",
        reasoning: "No concrete input state separates the baseline from the repo mechanism.",
      }).success,
    ).toBe(true);
  });
});

describe("proveBreakageCase (issue #188)", () => {
  it("keeps the pattern and records the case with verified corroboration", async () => {
    const captured: { prompt?: string; stage?: string; maxOutputTokens?: number } = {};
    const result = await proveBreakageCase({
      pattern,
      baselines: "Baseline: push into an unbounded array.",
      operatingConstraints: CONSTRAINTS,
      edgeCaseTests: TEST_EVIDENCE,
      modelId: "test-model",
      budget: new BudgetLedger(50),
      llmCall: proverLlm(
        {
          hasBreakageCase: true,
          kind: "correctness",
          scenario: "Producer bursts 10k items while the consumer stalls for 5s; the unbounded array OOMs.",
          violatedInvariant: "Queue memory must stay under 64MB under bursty producers",
          corroboratingTest: "rejects enqueue beyond maxSize under burst",
          reasoning: "The baseline violates the stated memory budget; the bounded queue rejects writes instead.",
        },
        captured,
      ) as never,
    });
    expect(result.proven).toBe(true);
    expect(result.breakageCase?.scenario).toContain("10k items");
    expect(result.breakageCase?.corroboration).toBe("reference_found");
    expect(result.breakageCase?.corroboratingTest).toBe("rejects enqueue beyond maxSize under burst");
    expect(captured.stage).toBe("breakage_prover");
    expect(captured.maxOutputTokens).toBe(500);
    // The prover sees the same evidence set as the judge plus constraints and tests.
    expect(captured.prompt).toContain("64MB");
    expect(captured.prompt).toContain("this.items.length < this.maxSize");
    expect(captured.prompt).toContain("unbounded array");
    expect(captured.prompt).toContain("rejects enqueue beyond maxSize under burst");
  });

  it("records corroboration as unverified when the named test is not in the bundle", async () => {
    const result = await proveBreakageCase({
      pattern,
      baselines: "Baseline: push into an unbounded array.",
      operatingConstraints: CONSTRAINTS,
      edgeCaseTests: TEST_EVIDENCE,
      modelId: "test-model",
      budget: new BudgetLedger(50),
      llmCall: proverLlm({
        hasBreakageCase: true,
        kind: "correctness",
        scenario: "Two producers race past the capacity check and both append.",
        violatedInvariant: "Queue length never exceeds maxSize",
        corroboratingTest: "test that does not exist anywhere",
        reasoning: "The naive check-then-push races; the repo mechanism returns false atomically.",
      }) as never,
    });
    expect(result.proven).toBe(true);
    expect(result.breakageCase?.corroboration).toBe("unverified");
  });

  it("accepts a budget-violation case for a performance pattern", async () => {
    const result = await proveBreakageCase({
      pattern,
      baselines: "Baseline: serialize the whole queue to JSON on every enqueue.",
      operatingConstraints: ["p99 enqueue latency under 1ms"],
      edgeCaseTests: [],
      modelId: "test-model",
      budget: new BudgetLedger(50),
      llmCall: proverLlm({
        hasBreakageCase: true,
        kind: "resource_budget",
        scenario: "At 50k queued items the baseline's per-enqueue serialization costs 40ms, blowing the p99 budget.",
        violatedInvariant: "p99 enqueue latency under 1ms",
        reasoning: "The baseline violates the stated latency budget at scale; the O(1) length check does not.",
      }) as never,
    });
    expect(result.proven).toBe(true);
    expect(result.breakageCase?.corroboration).toBe("none");
  });

  it("rejects claimed resource budgets not present in the operating constraints", async () => {
    const result = await proveBreakageCase({
      pattern, baselines: "Existing queue", operatingConstraints: [], edgeCaseTests: [],
      modelId: "test-model", budget: new BudgetLedger(50),
      llmCall: proverLlm({
        hasBreakageCase: true, kind: "resource_budget",
        scenario: "Serialization on the hot path takes longer after the buffer fills.",
        violatedInvariant: "A measured queue limit of 1ms",
        reasoning: "The response claims a budget that was not provided to the prover.",
      }) as never,
    });
    expect(result.proven).toBe(false);
    expect(result.reason).toContain("not a stated operating constraint");
  });

  it("fails proof when no scenario is statable, carrying the prover reasoning", async () => {
    const result = await proveBreakageCase({
      pattern,
      baselines: "Baseline: push into an unbounded array.",
      operatingConstraints: CONSTRAINTS,
      edgeCaseTests: TEST_EVIDENCE,
      modelId: "test-model",
      budget: new BudgetLedger(50),
      llmCall: proverLlm({
        hasBreakageCase: false,
        kind: "correctness",
        scenario: "",
        violatedInvariant: "",
        reasoning: "No concrete input state separates the baseline from the repo mechanism.",
      }) as never,
    });
    expect(result.proven).toBe(false);
    expect(result.breakageCase).toBeUndefined();
    expect(result.reason).toContain("No concrete input state");
  });
});

describe("corroboration verification (issue #188)", () => {
  it("matches by test name inside excerpts and by file path", () => {
    expect(verifyCorroboration("rejects enqueue beyond maxSize under burst", TEST_EVIDENCE)).toBe(true);
    expect(verifyCorroboration("tests/queue.test.ts", TEST_EVIDENCE)).toBe(true);
    expect(verifyCorroboration("queue.test.ts", TEST_EVIDENCE)).toBe(true);
    expect(verifyCorroboration("some other test", TEST_EVIDENCE)).toBe(false);
    expect(verifyCorroboration("beyond maxSize", TEST_EVIDENCE)).toBe(false);
    expect(verifyCorroboration("rejects enqueue beyond maxSize under burst", [])).toBe(false);
  });

  it("collects evidence only from edge_case_test bucket files", () => {
    const files: SignalFile[] = [
      { path: "src/queue.ts", bucket: "core_architecture", language: "typescript", score: 1, fanIn: 1, tokenCount: 10, truncated: false, numberedContent: "0001 | code" },
      { path: "tests/queue.test.ts", bucket: "edge_case_test", language: "typescript", score: 1, fanIn: 0, tokenCount: 10, truncated: false, numberedContent: "0001 | it('x')" },
    ];
    const evidence = edgeCaseTestEvidence(files);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.path).toBe("tests/queue.test.ts");
  });
});

function judgeSample(noveltyScore: number): NoveltyJudgeOutput {
  return {
    noveltyScore,
    transferabilityScore: 4,
    antiTriggerQuality: "adequate",
    verdict: noveltyScore >= 3 ? "keep" : "drop",
    reasoning: `Sample reasoning for novelty ${noveltyScore} with enough length to pass.`,
  };
}

function makeGateEvaluate(proverObject: unknown, captured: { proverCalls: number }) {
  return {
    baseline: async () => "Blind baseline: push into an unbounded array and hope. ".repeat(6),
    adversary: async () => ({
      object: { standardPracticeCase: "Bounded queues are textbook practice in producer-consumer systems.", strength: 2 },
      cost: fakeCost("novelty_adversary"),
    }),
    score: async () => ({ object: judgeSample(4), cost: fakeCost("novelty_judge") }),
    prover: async () => {
      captured.proverCalls += 1;
      return { object: proverObject, cost: fakeCost("breakage_prover") };
    },
  };
}

const PROVEN = {
  hasBreakageCase: true,
  kind: "correctness",
  scenario: "Producer bursts 10k items while the consumer stalls for 5s; the unbounded array OOMs.",
  violatedInvariant: "Queue memory must stay under 64MB under bursty producers",
  corroboratingTest: "rejects enqueue beyond maxSize under burst",
  reasoning: "The baseline violates the stated memory budget; the bounded queue rejects writes instead.",
};

const UNPROVEN = {
  hasBreakageCase: false,
  kind: "correctness",
  scenario: "",
  violatedInvariant: "",
  reasoning: "No concrete input state separates the baseline from the repo mechanism.",
};

describe("novelty gate breakage proof (issue #188)", () => {
  it("drops a novelty-passing pattern with no breakage case at breakage_proof", async () => {
    const captured = { proverCalls: 0 };
    const result = await runNoveltyGate(
      {
        patterns: [pattern],
        primaryLanguage: "typescript",
        judgeModelId: "test-model",
        budget: new BudgetLedger(50),
        minNovelty: 3,
        groundingVerified: true,
        thorough: true,
        operatingConstraints: CONSTRAINTS,
        edgeCaseTests: TEST_EVIDENCE,
      },
      makeGateEvaluate(UNPROVEN, captured) as never,
    );
    expect(captured.proverCalls).toBe(1);
    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.stage).toBe("breakage_proof");
    expect(result.dropped[0]?.reason).toContain("No concrete input state");
    expect(result.dropped[0]?.noveltyScore).toBe(4);
    expect(result.breakageProofSkipped).toBe(false);
  });

  it("keeps a proven pattern with the breakage case on its audit (standard path)", async () => {
    const captured = { proverCalls: 0 };
    const result = await runNoveltyGate(
      {
        patterns: [pattern],
        primaryLanguage: "typescript",
        judgeModelId: "test-model",
        budget: new BudgetLedger(50),
        minNovelty: 3,
        groundingVerified: true,
        thorough: false,
        operatingConstraints: CONSTRAINTS,
        edgeCaseTests: TEST_EVIDENCE,
      },
      makeGateEvaluate(PROVEN, captured) as never,
    );
    expect(result.kept).toHaveLength(1);
    const audit = result.kept[0]?.audit;
    expect(audit?.status).toBe("evaluated");
    if (audit?.status === "evaluated") {
      expect(audit.breakageCase?.corroboration).toBe("reference_found");
      expect(audit.breakageCase?.violatedInvariant).toContain("64MB");
    }
    // The standard-path audit reaches the report through keptNoveltyAudits.
    const audits = collectKeptNoveltyAudits(result.kept);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.audit.breakageCase?.scenario).toContain("10k items");
  });

  it("skip flag bypasses the prover and records the skip", async () => {
    const captured = { proverCalls: 0 };
    const result = await runNoveltyGate(
      {
        patterns: [pattern],
        primaryLanguage: "typescript",
        judgeModelId: "test-model",
        budget: new BudgetLedger(50),
        minNovelty: 3,
        groundingVerified: true,
        thorough: true,
        operatingConstraints: CONSTRAINTS,
        edgeCaseTests: TEST_EVIDENCE,
        skipBreakageProof: true,
      },
      makeGateEvaluate(UNPROVEN, captured) as never,
    );
    expect(captured.proverCalls).toBe(0);
    expect(result.kept).toHaveLength(1);
    expect(result.breakageProofSkipped).toBe(true);
  });

  it("report schema accepts breakageProofSkipped and breakage-only kept audits", () => {
    const parsed = DistillReportSchema.safeParse({
      version: "1.0",
      profile: {
        repoName: "fixture",
        primaryLanguage: "typescript",
        skillSlug: "fixture",
        source: "fixture",
        commitSha: null,
        subpath: ".",
        analyzedAt: "2026-01-01T00:00:00.000Z",
        languages: [{ language: "typescript", fileCount: 10, loc: 1200, sharePercent: 100 }],
        totalFilesScanned: 10,
        skippedOversizedFiles: [],
        maturity: {
          classification: "production",
          hasCiWorkflows: true,
          hasBenchmarks: true,
          hasStrictTyping: true,
          testToSourceRatio: 0.5,
          experimentalMarkersPerKloc: 1.0,
        },
        worktreeStatus: "clean",
      },
      outputPath: "/tmp/fixture",
      breakageProofSkipped: false,
      totalCandidatesExtracted: 1,
      groundingFailures: 0,
      keptNoveltyAudits: [
        {
          patternId: pattern.id,
          audit: {
            ...judgeSample(4),
            status: "evaluated",
            breakageCase: {
              scenario: PROVEN.scenario,
              violatedInvariant: PROVEN.violatedInvariant,
              corroboratingTest: PROVEN.corroboratingTest,
              corroboration: "reference_found",
            },
          },
        },
      ],
      patternsKept: 1,
      patternsDropped: [],
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 10,
    });
    expect(parsed.success).toBe(true);
  });
});
