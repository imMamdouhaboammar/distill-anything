import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minePatterns } from "../../src/stages/03-miner/extract";
import { BudgetLedger } from "../../src/core/budget";
import { CandidatePatternSchema, type CandidatePattern } from "../../src/schemas/pattern";
import { DistillReportSchema } from "../../src/schemas/report";
import type { SignalBundle, SignalFile } from "../../src/schemas/signal-bundle";

let fixtureDir: string;

const RING_SOURCE = [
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
].join("\n");

const RING_TEST = [
  "import { describe, expect, it } from \"bun:test\";",
  "import { RingBuffer } from \"./ring\";",
  "",
  "describe(\"RingBuffer\", () => {",
  "  it(\"rejects pushes when full instead of overwriting unread items\", () => {",
  "    const ring = new RingBuffer<number>(2);",
  "    expect(ring.push(1)).toBe(true);",
  "    expect(ring.push(2)).toBe(false);",
  "  });",
  "",
  "  it(\"never overwrites an unread slot under wraparound\", () => {",
  "    const ring = new RingBuffer<number>(2);",
  "    expect(ring.push(1)).toBe(true);",
  "    expect(ring.push(2)).toBe(false);",
  "    expect(ring.push(3)).toBe(false);",
  "  });",
  "});",
].join("\n");

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "distill-test-mining-"));
  writeFileSync(join(fixtureDir, "ring.ts"), RING_SOURCE);
  writeFileSync(join(fixtureDir, "ring.test.ts"), RING_TEST);
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function numbered(content: string): string {
  const lines = content.split("\n");
  const width = Math.max(4, String(lines.length).length);
  return lines.map((line, i) => `${String(i + 1).padStart(width, "0")} | ${line}`).join("\n");
}

function makeFile(path: string, bucket: SignalFile["bucket"], content: string): SignalFile {
  return {
    path,
    bucket,
    language: "typescript",
    score: 1,
    fanIn: 1,
    tokenCount: 100,
    truncated: false,
    numberedContent: numbered(content),
  };
}

function makeBundle(withTests: boolean): SignalBundle {
  const files: SignalFile[] = [makeFile("ring.ts", "core_architecture", RING_SOURCE)];
  if (withTests) files.push(makeFile("ring.test.ts", "edge_case_test", RING_TEST));
  return {
    profile: {
      repoName: "ring-repo",
      skillSlug: "ring-repo",
      source: "local",
      commitSha: null,
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: 2, loc: 30, sharePercent: 100 }],
      totalFilesScanned: 2,
      skippedOversizedFiles: [],
      maturity: {
        classification: "production",
        hasCiWorkflows: false,
        hasBenchmarks: false,
        hasStrictTyping: true,
        testToSourceRatio: 1,
        experimentalMarkersPerKloc: 0,
      },
    },
    totalTokens: 200,
    files,
    commits: [],
  };
}

function makeSourcePattern(overrides: Partial<CandidatePattern> = {}): CandidatePattern {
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

function makeTestPattern(overrides: Partial<CandidatePattern> = {}): CandidatePattern {
  return makeSourcePattern({
    id: "reject-on-full-contract",
    title: "Reject-On-Full Backpressure Contract",
    category: "error_resilience",
    repoApproach:
      "The test suite pins the contract that push returns false once the ring holds cap-1 items, so producers must treat false as a drop/retry signal rather than assuming enqueue success.",
    citations: [
      {
        filePath: "ring.test.ts",
        startLine: 5,
        endLine: 9,
        verbatimSnippet: [
          "  it(\"rejects pushes when full instead of overwriting unread items\", () => {",
          "    const ring = new RingBuffer<number>(2);",
          "    expect(ring.push(1)).toBe(true);",
          "    expect(ring.push(2)).toBe(false);",
          "  });",
        ].join("\n"),
      },
    ],
    transferableRule: "When a bounded queue rejects on full, surface the rejection to the producer; never overwrite unread items silently.",
    ...overrides,
  });
}

type FakeLlm = typeof import("../../src/core/llm").callStructuredLlm;

function semanticResult() {
  return {
    object: { verdict: "implements" as const, justification: "cited code implements the claim" },
    cost: {
      stage: "semantic_grounder" as const,
      model: "fake",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0,
      durationMs: 1,
    },
  };
}

function fakeResult(patterns: CandidatePattern[]) {
  return {
    object: {
      repoDomainSummary: "Fixed-capacity ring buffer queue implementation.",
      operatingConstraints: ["Bounded heap allocation"],
      patterns,
    },
    cost: {
      stage: "miner" as const,
      model: "fake",
      inputTokens: 100,
      outputTokens: 100,
      costUsd: 0.001,
      durationMs: 10,
    },
  };
}

describe("evidence class schema", () => {
  it("accepts patterns without evidenceClass (absent means source)", () => {
    const parsed = CandidatePatternSchema.parse(makeSourcePattern());
    expect(parsed.evidenceClass).toBeUndefined();
  });

  it("accepts evidenceClass test", () => {
    const parsed = CandidatePatternSchema.parse({ ...makeTestPattern(), evidenceClass: "test" });
    expect(parsed.evidenceClass).toBe("test");
  });
});

describe("test-evidence mining pass", () => {
  it("grounds a test-derived candidate against the test file and marks its evidence class", async () => {
    const prompts: string[] = [];
    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: fixtureDir,
      modelId: "fake",
      budget: new BudgetLedger(2.0),
      llmCall: (async (params) => {
        if (params.stage === "semantic_grounder") return semanticResult();
        prompts.push(params.prompt);
        if (params.prompt.includes("Edge-Case Test Files")) {
          return fakeResult([makeTestPattern()]);
        }
        return fakeResult([makeSourcePattern()]);
      }) as FakeLlm,
    });

    expect(prompts).toHaveLength(2);
    expect(result.groundedPatterns.map((p) => p.id).sort()).toEqual([
      "bounded-ring-buffer",
      "reject-on-full-contract",
    ]);
    const testPattern = result.groundedPatterns.find((p) => p.id === "reject-on-full-contract");
    expect(testPattern?.evidenceClass).toBe("test");
    expect(testPattern?.citations[0]?.filePath).toBe("ring.test.ts");
    const sourcePattern = result.groundedPatterns.find((p) => p.id === "bounded-ring-buffer");
    expect(sourcePattern?.evidenceClass).toBe("source");
    expect(result.evidenceCounts).toEqual({ source: 1, test: 1 });
    expect(result.testCorroborations).toEqual([]);
  });

  it("dedupes a test-derived duplicate against the source pattern and records corroboration", async () => {
    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: fixtureDir,
      modelId: "fake",
      budget: new BudgetLedger(2.0),
      llmCall: (async (params) => {
        if (params.stage === "semantic_grounder") return semanticResult();
        if (params.prompt.includes("Edge-Case Test Files")) {
          return fakeResult([
            makeTestPattern({
              id: "ring-buffer-from-tests",
              title: "fixed-capacity ring buffer!",
              category: "memory_performance",
            }),
          ]);
        }
        return fakeResult([makeSourcePattern()]);
      }) as FakeLlm,
    });

    expect(result.groundedPatterns).toHaveLength(1);
    expect(result.groundedPatterns[0]?.id).toBe("bounded-ring-buffer");
    expect(result.groundedPatterns[0]?.evidenceClass).toBe("source");
    expect(result.testCorroborations).toEqual(["bounded-ring-buffer"]);
    expect(result.evidenceCounts).toEqual({ source: 1, test: 0 });
  });

  it("makes no extra LLM call when the tests bucket is empty", async () => {
    let calls = 0;
    const result = await minePatterns({
      bundle: makeBundle(false),
      analysisRoot: fixtureDir,
      modelId: "fake",
      budget: new BudgetLedger(2.0),
      llmCall: (async (params) => {
        if (params.stage === "semantic_grounder") return semanticResult();
        calls += 1;
        return fakeResult([makeSourcePattern()]);
      }) as FakeLlm,
    });

    expect(calls).toBe(1);
    expect(result.groundedPatterns).toHaveLength(1);
    expect(result.evidenceCounts).toEqual({ source: 1, test: 0 });
  });

  it("makes no extra LLM call when test mining is disabled", async () => {
    let calls = 0;
    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: fixtureDir,
      modelId: "fake",
      budget: new BudgetLedger(2.0),
      skipTestMining: true,
      llmCall: (async (params) => {
        if (params.stage === "semantic_grounder") return semanticResult();
        calls += 1;
        return fakeResult([makeSourcePattern()]);
      }) as FakeLlm,
    });

    expect(calls).toBe(1);
    expect(result.groundedPatterns).toHaveLength(1);
    expect(result.evidenceCounts).toEqual({ source: 1, test: 0 });
  });

  it("drops test-pass candidates that cite no test file", async () => {
    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: fixtureDir,
      modelId: "fake",
      budget: new BudgetLedger(2.0),
      llmCall: (async (params) => {
        if (params.stage === "semantic_grounder") return semanticResult();
        if (params.prompt.includes("Edge-Case Test Files")) {
          return fakeResult([
            makeTestPattern({
              id: "source-only-from-test-pass",
              citations: makeSourcePattern().citations,
            }),
          ]);
        }
        return fakeResult([makeSourcePattern()]);
      }) as FakeLlm,
    });

    expect(result.groundedPatterns.map((p) => p.id)).toEqual(["bounded-ring-buffer"]);
    expect(result.droppedByGrounder.map((d) => d.patternId)).toContain("source-only-from-test-pass");
    expect(result.evidenceCounts).toEqual({ source: 1, test: 0 });
  });

  it("rejects mixed test and source citations instead of labeling implementation as a test contract", async () => {
    const mixed = makeTestPattern({
      citations: [...makeTestPattern().citations, ...makeSourcePattern().citations],
    });
    const result = await minePatterns({
      bundle: makeBundle(true), analysisRoot: fixtureDir, modelId: "fake",
      budget: new BudgetLedger(2),
      llmCall: (async (params) => {
        if (params.stage === "semantic_grounder") return semanticResult();
        return fakeResult(params.prompt.includes("Edge-Case Test Files") ? [mixed] : [makeSourcePattern()]);
      }) as FakeLlm,
    });
    expect(result.evidenceCounts).toEqual({ source: 1, test: 0 });
    expect(result.droppedByGrounder.some((drop) => drop.patternId === mixed.id)).toBe(true);
  });

  it("renames a test-pass pattern whose ID collides with a source pattern", async () => {
    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: fixtureDir,
      modelId: "fake",
      budget: new BudgetLedger(2.0),
      llmCall: (async (params) => {
        if (params.stage === "semantic_grounder") return semanticResult();
        if (params.prompt.includes("Edge-Case Test Files")) {
          return fakeResult([makeTestPattern({ id: "bounded-ring-buffer" })]);
        }
        return fakeResult([makeSourcePattern()]);
      }) as FakeLlm,
    });

    const ids = result.groundedPatterns.map((p) => p.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids).toContain("bounded-ring-buffer");
    expect(result.evidenceCounts).toEqual({ source: 1, test: 1 });
  });

  it("survives a test pass that finds no contracts", async () => {
    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: fixtureDir,
      modelId: "fake",
      budget: new BudgetLedger(2.0),
      llmCall: (async (params) => {
        if (params.stage === "semantic_grounder") return semanticResult();
        if (params.prompt.includes("Edge-Case Test Files")) {
          return fakeResult([]);
        }
        return fakeResult([makeSourcePattern()]);
      }) as FakeLlm,
    });

    expect(result.groundedPatterns).toHaveLength(1);
    expect(result.evidenceCounts).toEqual({ source: 1, test: 0 });
  });
});

describe("report evidence counts", () => {
  it("accepts a report with additive evidenceCounts", () => {
    const report = DistillReportSchema.parse({
      version: "1.0",
      profile: makeBundle(false).profile,
      outputPath: "/tmp/out",
      totalCandidatesExtracted: 2,
      groundingFailures: 0,
      patternsKept: 2,
      patternsDropped: [],
      evidenceCounts: { source: 1, test: 1, corroborated: 0 },
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 0,
    });
    expect(report.evidenceCounts).toEqual({ source: 1, test: 1, corroborated: 0 });
  });
});
