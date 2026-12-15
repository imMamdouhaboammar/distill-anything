import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import type { callStructuredLlm } from "../../src/core/llm";
import { loadPromptTemplate, renderTemplate } from "../../src/core/prompts";
import type { CandidatePattern } from "../../src/schemas/pattern";
import { DistillReportSchema } from "../../src/schemas/report";
import type { SignalBundle } from "../../src/schemas/signal-bundle";
import { minePatterns } from "../../src/stages/03-miner/extract";
import { verifyPatternsSemantically } from "../../src/stages/03-miner/semantic-grounder";
import { parseCliArgs } from "../../src/cli/args";

let fixtureDir: string;

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "distill-semantic-"));
  writeFileSync(
    join(fixtureDir, "ring.ts"),
    [
      "export class RingBuffer<T> {",
      "  private buf: Array<T | undefined>;",
      "  private head = 0;",
      "  private tail = 0;",
      "  constructor(private readonly cap: number) {",
      "    this.buf = new Array(cap);",
      "  }",
      "  push(item: T): boolean {",
      "    const next = (this.tail + 1) % this.cap;",
      "    if (next === this.head) return false;",
      "    this.buf[this.tail] = item;",
      "    this.tail = next;",
      "    return true;",
      "  }",
      "}",
    ].join("\n"),
  );
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function makePattern(overrides: Partial<CandidatePattern>): CandidatePattern {
  return {
    id: "bounded-ring-buffer",
    title: "Fixed-Capacity Ring Buffer",
    category: "memory_performance",
    maturityTag: "production_proven",
    evidenceStatus: "inferred_from_code",
    problemStatement: "Unbounded queues cause OOM under slow consumers during traffic spikes.",
    naiveApproach: "Use Array.push and Array.shift which shifts elements in O(n) and grows unboundedly.",
    repoApproach: "Pre-allocates a fixed array with modular head/tail indices and returns false when full.",
    tradeOffs: ["Drops or rejects items when full", "Requires power-of-two or modulo wrap"],
    whenToApply: ["High-throughput producer/consumer queues with bounded memory"],
    antiTriggers: ["When every message must be persisted without backpressure", "Low-volume CRUD lists"],
    citations: [
      {
        filePath: "ring.ts",
        startLine: 8,
        endLine: 14,
        verbatimSnippet: [
          "  push(item: T): boolean {",
          "    const next = (this.tail + 1) % this.cap;",
          "    if (next === this.head) return false;",
          "    this.buf[this.tail] = item;",
          "    this.tail = next;",
          "    return true;",
          "  }",
        ].join("\n"),
      },
    ],
    transferableRule: "Use a fixed-capacity ring buffer with explicit backpressure return instead of unbounded Array.shift.",
    ...overrides,
  };
}

type Verdict = "implements" | "partial" | "does_not_implement";

function fakeVerdictCall(verdict: Verdict, capture?: { prompts: string[]; stages: string[]; bounds: number[] }) {
  return (async (params: Parameters<typeof callStructuredLlm>[0]) => {
    capture?.prompts.push(params.prompt);
    capture?.stages.push(params.stage);
    capture?.bounds.push(params.maxOutputTokens);
    return {
      object: { verdict, justification: `Verifier says ${verdict} for this pattern.` },
      cost: {
        stage: "semantic_grounder",
        model: "anthropic:claude-sonnet-4-5",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.001,
        durationMs: 10,
      },
    };
  }) as typeof callStructuredLlm;
}

function fakeVerdictSequence(verdicts: Verdict[], capture?: { prompts: string[]; stages: string[]; bounds: number[] }) {
  let call = 0;
  return (async (params: Parameters<typeof callStructuredLlm>[0]) => {
    capture?.prompts.push(params.prompt);
    capture?.stages.push(params.stage);
    capture?.bounds.push(params.maxOutputTokens);
    const verdict = verdicts[Math.min(call, verdicts.length - 1)]!;
    call += 1;
    return {
      object: { verdict, justification: `Verifier says ${verdict} on call ${call}.` },
      cost: {
        stage: "semantic_grounder",
        model: "anthropic:claude-sonnet-4-5",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.001,
        durationMs: 10,
      },
    };
  }) as typeof callStructuredLlm;
}

function makeMockBundle(): SignalBundle {
  return {
    profile: {
      source: fixtureDir,
      repoName: "ring-repo",
      skillSlug: "ring-repo",
      commitSha: null,
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: 1, loc: 15, sharePercent: 100 }],
      totalFilesScanned: 1,
      skippedOversizedFiles: [],
      maturity: {
        classification: "production",
        hasCiWorkflows: false,
        hasBenchmarks: false,
        hasStrictTyping: true,
        testToSourceRatio: 0,
        experimentalMarkersPerKloc: 0,
      },
    },
    totalTokens: 100,
    files: [],
    commits: [],
  };
}

describe("verifyPatternsSemantically", () => {
  it("rejects oversized canonical evidence without a provider call", async () => {
    const pattern = makePattern({});
    const citation = pattern.citations[0]!;
    const capture = { prompts: [] as string[], stages: [] as string[], bounds: [] as number[] };
    const result = await verifyPatternsSemantically({
      patterns: [{ ...pattern, citations: [{ ...citation, verbatimSnippet: "x".repeat(2501) }] }],
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2),
      llmCall: fakeVerdictCall("implements", capture),
    });
    expect(result.kept).toHaveLength(0);
    expect(result.dropped[0]?.stage).toBe("semantic_grounding");
    expect(capture.stages).toHaveLength(0);
  });

  it("keeps patterns whose cited code implements the claim, prompting with claim + verified excerpt", async () => {
    const capture = { prompts: [] as string[], stages: [] as string[], bounds: [] as number[] };
    const result = await verifyPatternsSemantically({
      patterns: [makePattern({})],
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: fakeVerdictCall("implements", capture),
    });

    expect(result.kept).toHaveLength(1);
    expect(result.dropped).toHaveLength(0);
    expect(result.notes).toHaveLength(0);
    expect(capture.stages).toEqual(["semantic_grounder"]);
    expect(capture.bounds).toEqual([500]);
    // Prompt carries the claim and the bounded verified excerpt.
    expect(capture.prompts[0]).toContain("Pre-allocates a fixed array with modular head/tail indices");
    expect(capture.prompts[0]).toContain("const next = (this.tail + 1) % this.cap;");
    expect(capture.prompts[0]).toContain("ring.ts");
  });

  it("drops partial verdicts and records the caveat as a note", async () => {
    const result = await verifyPatternsSemantically({
      patterns: [makePattern({})],
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: fakeVerdictCall("partial"),
    });

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.reason).toContain("partially supports");
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]?.patternId).toBe("bounded-ring-buffer");
    expect(result.notes[0]?.justification).toContain("partial");
  });

  it("keeps a partial pattern when the widened-context pass implements the claim (#238)", async () => {
    const capture = { prompts: [] as string[], stages: [] as string[], bounds: [] as number[] };
    const pattern = makePattern({});
    const result = await verifyPatternsSemantically({
      patterns: [pattern],
      analysisRoot: fixtureDir,
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: fakeVerdictSequence(["partial", "implements"], capture),
    });

    expect(result.kept).toHaveLength(1);
    expect(result.dropped).toHaveLength(0);
    // Published evidence is unchanged: widening informs the verdict only.
    expect(result.kept[0]?.citations).toEqual(pattern.citations);
    expect(capture.stages).toEqual(["semantic_grounder", "semantic_grounder"]);
    // The second prompt shows disk lines outside the cited 8-14 range
    // (the constructor's pre-allocation at line 6) under a widened header.
    expect(capture.prompts[0]).not.toContain("this.buf = new Array(cap);");
    expect(capture.prompts[1]).toContain("this.buf = new Array(cap);");
    expect(capture.prompts[1]).toContain("ring.ts:1-15");
    // The rescue is measurable in the report notes.
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]?.justification).toContain("widened");
  });

  it("still drops a partial pattern when the widened excerpt does not implement the claim (#238)", async () => {
    const capture = { prompts: [] as string[], stages: [] as string[], bounds: [] as number[] };
    const result = await verifyPatternsSemantically({
      patterns: [makePattern({})],
      analysisRoot: fixtureDir,
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: fakeVerdictSequence(["partial", "partial"], capture),
    });

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.reason).toContain("partially supports");
    expect(result.dropped[0]?.reason).toContain("widened");
    expect(capture.stages).toHaveLength(2);
    expect(result.notes).toHaveLength(1);
  });

  it("does not widen does_not_implement verdicts (#238)", async () => {
    const capture = { prompts: [] as string[], stages: [] as string[], bounds: [] as number[] };
    const result = await verifyPatternsSemantically({
      patterns: [makePattern({})],
      analysisRoot: fixtureDir,
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: fakeVerdictSequence(["does_not_implement", "implements"], capture),
    });

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(capture.stages).toHaveLength(1);
  });

  it("skips the widened pass when the cited file cannot be re-read from disk (#238)", async () => {
    const capture = { prompts: [] as string[], stages: [] as string[], bounds: [] as number[] };
    const pattern = makePattern({});
    const missing = {
      ...pattern,
      citations: [{ ...pattern.citations[0]!, filePath: "gone.ts" }],
    };
    const result = await verifyPatternsSemantically({
      patterns: [missing],
      analysisRoot: fixtureDir,
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: fakeVerdictSequence(["partial", "implements"], capture),
    });

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(capture.stages).toHaveLength(1);
  });

  it("drops does_not_implement verdicts at the semantic_grounding stage", async () => {
    const result = await verifyPatternsSemantically({
      patterns: [makePattern({})],
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: fakeVerdictCall("does_not_implement"),
    });

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.stage).toBe("semantic_grounding");
    expect(result.dropped[0]?.patternId).toBe("bounded-ring-buffer");
    expect(result.dropped[0]?.reason).toContain("does_not_implement");
  });
});

describe("minePatterns semantic grounding integration", () => {
  function miningFake(verdict: Verdict) {
    return (async (params: Parameters<typeof callStructuredLlm>[0]) => {
      if (params.stage === "semantic_grounder") {
        return {
          object: { verdict, justification: `Verifier says ${verdict} for this pattern.` },
          cost: {
            stage: "semantic_grounder",
            model: "anthropic:claude-sonnet-4-5",
            inputTokens: 100,
            outputTokens: 50,
            costUsd: 0.001,
            durationMs: 10,
          },
        };
      }
      return {
        object: {
          repoDomainSummary: "Fixed-capacity ring buffer queue implementation.",
          operatingConstraints: ["Bounded heap allocation"],
          patterns: [makePattern({})],
        },
        cost: {
          stage: "miner",
          model: "anthropic:claude-sonnet-4-5",
          inputTokens: 100,
          outputTokens: 100,
          costUsd: 0.001,
          durationMs: 10,
        },
      };
    }) as typeof callStructuredLlm;
  }

  it("runs the semantic pass by default and drops mismatches", async () => {
    const result = await minePatterns({
      bundle: makeMockBundle(),
      analysisRoot: fixtureDir,
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: miningFake("does_not_implement"),
    });

    expect(result.groundedPatterns).toHaveLength(0);
    expect(result.droppedBySemanticGrounder).toHaveLength(1);
    expect(result.droppedBySemanticGrounder[0]?.stage).toBe("semantic_grounding");
    expect(result.semanticGroundingSkipped).toBe(false);
  });

  it("skipSemanticGrounding bypasses the pass and records the skip", async () => {
    let semanticCalls = 0;
    const base = miningFake("does_not_implement");
    const counting = (async (params: Parameters<typeof callStructuredLlm>[0]) => {
      if (params.stage === "semantic_grounder") semanticCalls += 1;
      return base(params);
    }) as typeof callStructuredLlm;

    const result = await minePatterns({
      bundle: makeMockBundle(),
      analysisRoot: fixtureDir,
      modelId: "anthropic:claude-sonnet-4-5",
      budget: new BudgetLedger(2.0),
      llmCall: counting,
      skipSemanticGrounding: true,
    });

    expect(semanticCalls).toBe(0);
    expect(result.groundedPatterns).toHaveLength(1);
    expect(result.semanticGroundingSkipped).toBe(true);
    expect(result.droppedBySemanticGrounder).toHaveLength(0);
  });
});

describe("semantic grounding CLI flag", () => {
  it("--no-semantic-grounding parses to noSemanticGrounding=true; default is false", () => {
    const skipped = parseCliArgs(["bun", "distill-anything", "https://github.com/o/r", "--no-semantic-grounding"]);
    expect(skipped.mode).toBe("repo");
    if (skipped.mode === "repo") expect(skipped.noSemanticGrounding).toBe(true);

    const dflt = parseCliArgs(["bun", "distill-anything", "https://github.com/o/r"]);
    if (dflt.mode === "repo") expect(dflt.noSemanticGrounding).toBe(false);
  });
});

describe("semantic grounding report fields", () => {
  it("DistillReportSchema accepts semantic_grounding drops, notes, and skip flag additively", () => {
    const parsed = DistillReportSchema.parse({
      version: "1.0",
      profile: makeMockBundle().profile,
      outputPath: "/tmp/out",
      semanticGroundingSkipped: false,
      totalCandidatesExtracted: 1,
      groundingFailures: 0,
      patternsKept: 0,
      patternsDropped: [
        {
          patternId: "bounded-ring-buffer",
          title: "Fixed-Capacity Ring Buffer",
          stage: "semantic_grounding",
          reason: "Cited code does not implement the claimed mechanism.",
        },
      ],
      semanticGroundingNotes: [
        {
          patternId: "bounded-ring-buffer",
          title: "Fixed-Capacity Ring Buffer",
          justification: "Only the push path is present in the excerpt.",
        },
      ],
      costs: [
        {
          stage: "semantic_grounder",
          model: "anthropic:claude-sonnet-4-5",
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.001,
          durationMs: 10,
        },
      ],
      totalCostUsd: 0.001,
      skillIndexTokens: 0,
    });

    expect(parsed.patternsDropped[0]?.stage).toBe("semantic_grounding");
    expect(parsed.semanticGroundingNotes).toHaveLength(1);
    expect(parsed.semanticGroundingSkipped).toBe(false);
  });

  it("semantic grounder prompt templates render claim and excerpts", () => {
    const system = loadPromptTemplate("semantic-grounder-system.md");
    expect(system.length).toBeGreaterThan(50);
    const rendered = renderTemplate(loadPromptTemplate("semantic-grounder-user.md"), {
      title: "Fixed-Capacity Ring Buffer",
      problemStatement: "Unbounded queues cause OOM.",
      repoApproach: "Pre-allocates a fixed array.",
      whenToApply: "Bounded queues",
      transferableRule: "Use a ring buffer.",
      citationsSection: "ring.ts:8-14\npush code",
    });
    expect(rendered).toContain("Fixed-Capacity Ring Buffer");
    expect(rendered).toContain("push code");
    expect(rendered).not.toContain("{{");
  });
});
