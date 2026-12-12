import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import type { DiscoveredFile } from "../../src/stages/01-ingest";
import { buildRepoSkeleton, renderSkeleton } from "../../src/stages/02-signals/skeleton";
import { runDrillDown } from "../../src/stages/03-miner/drilldown";
import { minePatterns } from "../../src/stages/03-miner/extract";
import type { CandidatePattern } from "../../src/schemas/pattern";
import { DistillReportSchema } from "../../src/schemas/report";
import type { SignalBundle, SignalFile } from "../../src/schemas/signal-bundle";

let fixtureDir: string;

const ENGINE_TS = [
  "// Engine entry points for the fixture repository.",
  "// Kept intentionally small for skeleton tests.",
  "export function startEngine(port: number): void {",
  "  listen(port);",
  "}",
  "",
  "export class Engine {",
  "  run(): void {}",
  "}",
  "",
].join("\n");

const HIDDEN_TS = [
  "const registry = new Map<string, number>();",
  "",
  "export function registerDeepWidget(id: string, weight: number): void {",
  "  if (weight <= 0) throw new Error('weight must be positive');",
  "  registry.set(id, weight);",
  "}",
  "",
  "export function lookupDeepWidget(id: string): number {",
  "  return registry.get(id) ?? 0;",
  "}",
  "",
].join("\n");

const HIDDEN_SNIPPET = [
  "export function registerDeepWidget(id: string, weight: number): void {",
  "  if (weight <= 0) throw new Error('weight must be positive');",
  "  registry.set(id, weight);",
  "}",
].join("\n");

const UTIL_PY = [
  '"""Utility helpers."""',
  "",
  "def clamp(value, low, high):",
  "    return max(low, min(high, value))",
  "",
  "class RingBuffer:",
  "    def push(self, item):",
  "        pass",
  "",
].join("\n");

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "distill-drilldown-"));
  mkdirSync(join(fixtureDir, "src/core"), { recursive: true });
  mkdirSync(join(fixtureDir, "src/deep"), { recursive: true });
  writeFileSync(join(fixtureDir, "src/core/engine.ts"), ENGINE_TS);
  writeFileSync(join(fixtureDir, "src/deep/hidden.ts"), HIDDEN_TS);
  writeFileSync(join(fixtureDir, "src/deep/util.py"), UTIL_PY);
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function discovered(relPath: string, language: string, content: string): DiscoveredFile {
  return {
    relPath,
    absPath: join(fixtureDir, relPath),
    language,
    isTest: false,
    loc: content.split("\n").length,
    content,
  };
}

function fixtureFiles(): DiscoveredFile[] {
  return [
    discovered("src/core/engine.ts", "typescript", ENGINE_TS),
    discovered("src/deep/hidden.ts", "typescript", HIDDEN_TS),
    discovered("src/deep/util.py", "python", UTIL_PY),
  ];
}

function makeFile(path: string): SignalFile {
  return {
    path,
    bucket: "core_architecture",
    language: "typescript",
    score: 1,
    fanIn: 1,
    tokenCount: 10,
    truncated: false,
    numberedContent: `1: // ${path}`,
  };
}

function makeBundle(withSkeleton: boolean): SignalBundle {
  const bundle: SignalBundle = {
    profile: {
      source: fixtureDir,
      repoName: "drilldown-repo",
      skillSlug: "drilldown-repo",
      commitSha: null,
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: 3, loc: 100, sharePercent: 100 }],
      totalFilesScanned: 3,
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
    totalTokens: 10,
    files: [makeFile("src/core/engine.ts")],
    commits: [],
  };
  if (withSkeleton) {
    bundle.skeleton = buildRepoSkeleton(fixtureFiles());
  }
  return bundle;
}

function makeHiddenPattern(): CandidatePattern {
  return {
    id: "deep-widget-registry",
    title: "Deep Widget Registry With Positive Weight Guard",
    category: "state_management",
    maturityTag: "production_proven",
    evidenceStatus: "seen_explicit",
    problemStatement: "Widgets with non-positive weights corrupt downstream aggregation totals silently.",
    naiveApproach: "Store whatever weight arrives and clamp during aggregation.",
    repoApproach: "Rejects non-positive weights at registration time so the registry only holds valid entries.",
    tradeOffs: ["Callers must validate before registering"],
    whenToApply: ["Registries feeding weighted aggregation"],
    antiTriggers: ["Weights that may legitimately be zero"],
    citations: [
      { filePath: "src/deep/hidden.ts", startLine: 3, endLine: 6, verbatimSnippet: HIDDEN_SNIPPET },
    ],
    transferableRule: "Validate registry weights at insertion so aggregation never sees invalid entries.",
  };
}

type FakeLlm = typeof import("../../src/core/llm").callStructuredLlm;

function costFor(stage: string) {
  return {
    stage,
    model: "codex:fake",
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 0.001,
    durationMs: 10,
  };
}

describe("buildRepoSkeleton", () => {
  it("extracts signatures with true start lines for TS and Python", () => {
    const skeleton = buildRepoSkeleton(fixtureFiles());
    const hidden = skeleton.files.find((f) => f.path === "src/deep/hidden.ts");
    expect(hidden?.symbols.map((s) => s.name)).toEqual(["registerDeepWidget", "lookupDeepWidget"]);
    expect(hidden?.symbols[0]?.startLine).toBe(3);
    expect(hidden?.symbols[0]?.signature).toContain("registerDeepWidget(id: string, weight: number)");

    const util = skeleton.files.find((f) => f.path === "src/deep/util.py");
    expect(util?.symbols.map((s) => s.name)).toContain("clamp");
    expect(util?.symbols.map((s) => s.name)).toContain("RingBuffer");

    const engine = skeleton.files.find((f) => f.path === "src/core/engine.ts");
    expect(engine?.docLines.length).toBeGreaterThan(0);
    expect(engine?.docLines[0]).toContain("Engine entry points");
  });

  it("is deterministic and renders file paths with line anchors", () => {
    const a = buildRepoSkeleton(fixtureFiles());
    const b = buildRepoSkeleton(fixtureFiles());
    expect(a).toEqual(b);
    const rendered = renderSkeleton(a);
    expect(rendered).toContain("src/deep/hidden.ts");
    expect(rendered).toContain("L3");
  });

  it("enforces per-file line caps and the total token cap", () => {
    const manySymbols = Array.from({ length: 80 }, (_, i) => `export function fn${i}(): void {}`).join("\n");
    const files = [
      discovered("src/big.ts", "typescript", manySymbols),
      discovered("src/core/engine.ts", "typescript", ENGINE_TS),
      discovered("src/deep/hidden.ts", "typescript", HIDDEN_TS),
    ];
    const skeleton = buildRepoSkeleton(files, { maxTokens: 120, maxLinesPerFile: 10 });
    expect(skeleton.totalTokens).toBeLessThanOrEqual(120);
    expect(skeleton.truncatedFiles).toBeGreaterThan(0);
    for (const f of skeleton.files) {
      expect(f.symbols.length).toBeLessThanOrEqual(10);
    }
  });

  it("orders prioritized files first", () => {
    const skeleton = buildRepoSkeleton(fixtureFiles(), {
      priorityScores: new Map([["src/deep/hidden.ts", 99]]),
    });
    expect(skeleton.files[0]?.path).toBe("src/deep/hidden.ts");
  });
});

describe("runDrillDown fetch validation", () => {
  function drillFake(requestsByRound: Array<Array<{ filePath: string; symbol?: string }>>): FakeLlm {
    let round = 0;
    return (async (params: { stage: string }) => {
      if (params.stage !== "miner_drilldown") throw new Error(`unexpected stage ${params.stage}`);
      const requests = requestsByRound[Math.min(round, requestsByRound.length - 1)] ?? [];
      round += 1;
      return { object: { requests }, cost: costFor("miner_drilldown") };
    }) as FakeLlm;
  }

  it("fetches a symbol range with true line numbers", async () => {
    const { section, report } = await runDrillDown({
      bundle: makeBundle(true),
      discoveredFiles: fixtureFiles(),
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: drillFake([[{ filePath: "src/deep/hidden.ts", symbol: "registerDeepWidget" }], []]),
    });
    expect(report.requests).toHaveLength(1);
    expect(report.requests[0]?.status).toBe("fetched");
    expect(section).toContain("registerDeepWidget");
    expect(section).toContain("0003 | export function registerDeepWidget");
    expect(section).not.toContain("lookupDeepWidget(id: string): number {\n  return");
  });

  it("rejects unknown paths, traversal, and unknown symbols", async () => {
    const { report } = await runDrillDown({
      bundle: makeBundle(true),
      discoveredFiles: fixtureFiles(),
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: drillFake([
        [
          { filePath: "src/nope.ts" },
          { filePath: "../outside.ts" },
          { filePath: "src/deep/hidden.ts", symbol: "doesNotExist" },
        ],
        [],
      ]),
    });
    expect(report.requests.map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
  });

  it("rejects files outside the displayed allowlist, even if ingestion knew them", async () => {
    const bundle = makeBundle(true);
    if (bundle.skeleton) bundle.skeleton.files = bundle.skeleton.files.filter((file) => file.path !== "src/deep/hidden.ts");
    const { section, report } = await runDrillDown({
      bundle, discoveredFiles: fixtureFiles(), modelId: "codex:fake", budget: new BudgetLedger(10),
      llmCall: drillFake([[{ filePath: "src/deep/hidden.ts" }], []]),
    });
    expect(section).toBe("");
    expect(report.requests[0]?.status).toBe("rejected");
  });

  it("returns a class body without treating the first nested method as its end", async () => {
    const { section } = await runDrillDown({
      bundle: makeBundle(true), discoveredFiles: fixtureFiles(), modelId: "codex:fake", budget: new BudgetLedger(10),
      llmCall: drillFake([[{ filePath: "src/deep/util.py", symbol: "RingBuffer" }], []]),
    });
    expect(section).toContain("0007 |     def push");
  });

  it("enforces per-fetch and total token budgets", async () => {
    const { report } = await runDrillDown({
      bundle: makeBundle(true),
      discoveredFiles: fixtureFiles(),
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      caps: { perFetchTokens: 56, totalTokens: 58, maxRounds: 2, maxRequestsPerRound: 8 },
      llmCall: drillFake([
        [
          { filePath: "src/deep/hidden.ts" },
          { filePath: "src/core/engine.ts" },
          { filePath: "src/deep/util.py" },
        ],
        [],
      ]),
    });
    const fetched = report.requests.filter((r) => r.status === "fetched");
    expect(fetched.length).toBeGreaterThan(0);
    for (const r of fetched) expect(r.tokens).toBeLessThanOrEqual(56);
    expect(report.requests.some((r) => r.status === "over_budget")).toBe(true);
    const total = report.requests.reduce((sum, r) => sum + r.tokens, 0);
    expect(total).toBeLessThanOrEqual(58);
  });

  it("caps fetch rounds and per-round requests", async () => {
    let calls = 0;
    const fake = (async (params: { stage: string }) => {
      calls += 1;
      return {
        object: {
          requests: Array.from({ length: 12 }, (_, i) => ({ filePath: `src/deep/hidden.ts`, symbol: `s${i}` })),
        },
        cost: costFor("miner_drilldown"),
      };
    }) as FakeLlm;
    const { report } = await runDrillDown({
      bundle: makeBundle(true),
      discoveredFiles: fixtureFiles(),
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fake,
    });
    expect(calls).toBe(2);
    expect(report.rounds).toBe(2);
    expect(report.requests.filter((r) => r.status === "over_budget").length).toBeGreaterThan(0);
  });
});

describe("minePatterns with drill-down", () => {
  it("grounds a citation into fetched content and records the report", async () => {
    const minerPrompts: string[] = [];
    const fake = (async (params: { stage: string; prompt: string }) => {
      if (params.stage === "miner_drilldown") {
        return {
          object: { requests: [{ filePath: "src/deep/hidden.ts", symbol: "registerDeepWidget" }] },
          cost: costFor("miner_drilldown"),
        };
      }
      if (params.stage === "semantic_grounder") {
        return {
          object: { verdict: "implements", justification: "cited code implements the claim" },
          cost: costFor("semantic_grounder"),
        };
      }
      minerPrompts.push(params.prompt);
      return {
        object: {
          repoDomainSummary: "Drilldown fixture repository.",
          operatingConstraints: ["Bounded heap allocation"],
          patterns: [makeHiddenPattern()],
        },
        cost: costFor("miner"),
      };
    }) as FakeLlm;

    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      drillDown: true,
      drillDownFiles: fixtureFiles(),
      llmCall: fake,
    });

    expect(result.groundedPatterns.map((p) => p.id)).toEqual(["deep-widget-registry"]);
    expect(result.drillDown?.requests[0]?.status).toBe("fetched");
    expect(minerPrompts[0]).toContain("Drill-Down Fetches");
    expect(minerPrompts[0]).toContain("0003 | export function registerDeepWidget");
  });

  it("makes no drill-down calls when the flag is off", async () => {
    const stages: string[] = [];
    const fake = (async (params: { stage: string; prompt: string }) => {
      stages.push(params.stage);
      if (params.stage === "semantic_grounder") {
        return {
          object: { verdict: "implements", justification: "ok" },
          cost: costFor("semantic_grounder"),
        };
      }
      return {
        object: {
          repoDomainSummary: "Drilldown fixture repository.",
          operatingConstraints: [],
          patterns: [
            makeHiddenPattern(),
          ].map((p) => ({
            ...p,
            citations: [
              {
                filePath: "src/core/engine.ts",
                startLine: 3,
                endLine: 5,
                verbatimSnippet: "export function startEngine(port: number): void {\n  listen(port);\n}",
              },
            ],
          })),
        },
        cost: costFor("miner"),
      };
    }) as FakeLlm;

    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fake,
    });
    expect(stages).not.toContain("miner_drilldown");
    expect(result.drillDown).toBeUndefined();
  });

  it("accepts drillDown in the report schema and miner_drilldown stage costs", () => {
    const parsed = DistillReportSchema.safeParse({
      version: "1.0",
      profile: makeBundle(false).profile,
      outputPath: "/tmp/out",
      totalCandidatesExtracted: 1,
      groundingFailures: 0,
      patternsKept: 1,
      patternsDropped: [],
      drillDown: {
        rounds: 1,
        requests: [{ filePath: "src/deep/hidden.ts", symbol: "registerDeepWidget", status: "fetched", tokens: 42 }],
      },
      costs: [
        { stage: "miner_drilldown", model: "codex:fake", inputTokens: 10, outputTokens: 5, costUsd: 0.001, durationMs: 5 },
      ],
      totalCostUsd: 0.001,
      skillIndexTokens: 100,
    });
    expect(parsed.success).toBe(true);
  });
});
