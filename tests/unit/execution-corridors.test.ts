import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import { DistillReportSchema } from "../../src/schemas/report";
import { SignalBundleSchema, type SignalBundle } from "../../src/schemas/signal-bundle";
import { ingestRepository, type DiscoveredFile } from "../../src/stages/01-ingest";
import { extractCoreArchitectureFiles } from "../../src/stages/02-signals/ast-graph";
import { buildSignalBundle } from "../../src/stages/02-signals/bundler";
import { minePatterns } from "../../src/stages/03-miner/extract";

function file(relPath: string, language: string, content: string, isTest = false): DiscoveredFile {
  return { relPath, absPath: `/tmp/${relPath}`, language, isTest, loc: content.split("\n").length, content };
}

const ENGINE = [
  "interface State { step: number; }",
  "function flush(state: State): void {",
  "  if (state.step < 0) { throw new Error('bad step'); }",
  "}",
  "function commitStep(state: State): void { flush(state); }",
  "function execute(state: State): void { commitStep(state); }",
  "function dispatch(state: State): void { execute(state); }",
  "function schedule(state: State): void { dispatch(state); }",
  "export function runEngine(): void { schedule({ step: 1 }); }",
].join("\n");

const QUEUE = [
  "function persist(job: string): void {",
  "  if (!job) { throw new Error('empty job'); }",
  "}",
  "export function enqueue(job: string): void { persist(job); }",
].join("\n");

describe("execution corridors: entrypoint detection", () => {
  it("traces a corridor from a re-exported entrypoint through the call chain", async () => {
    const files: DiscoveredFile[] = [
      file("src/engine.ts", "typescript", ENGINE),
      file("src/index.ts", "typescript", "export { runEngine } from './engine';"),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    expect(res.corridors.length).toBeGreaterThan(0);
    const corridor = res.corridors.find((c) => c.entrypoint.symbol === "runEngine");
    expect(corridor).toBeDefined();
    expect(corridor!.entrypoint.via).toBe("entry_file");
    expect(corridor!.entrypoint.file).toBe("src/engine.ts");
    expect(corridor!.entrypoint.line).toBe(9);
    expect(corridor!.hops.map((h) => h.symbol)).toEqual([
      "runEngine",
      "schedule",
      "dispatch",
      "execute",
      "commitStep",
      "flush",
    ]);
    expect(corridor!.hops.map((h) => `${h.file}:${h.line}`)).toEqual([
      "src/engine.ts:9",
      "src/engine.ts:8",
      "src/engine.ts:7",
      "src/engine.ts:6",
      "src/engine.ts:5",
      "src/engine.ts:2",
    ]);
    expect(corridor!.hops[0]!.signature).toContain("export function runEngine");
    expect(corridor!.filesTouched).toEqual(["src/engine.ts"]);
    expect(corridor!.complexity).toBeGreaterThan(0);
    expect(corridor!.tokenCount).toBeGreaterThan(0);
  });

  it("detects package.json exports entrypoints", async () => {
    const root = mkdtempSync(join(tmpdir(), "distill-corridor-pkg-"));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo", exports: "./src/api.ts" }));
      const api = [
        "function store(job: string): void {",
        "  if (!job) { throw new Error('empty'); }",
        "}",
        "function process(job: string): void { store(job); }",
        "export function handleJob(job: string): void { process(job); }",
      ].join("\n");
      const files: DiscoveredFile[] = [file("src/api.ts", "typescript", api)];

      const res = await extractCoreArchitectureFiles({
        files,
        maxFiles: 10,
        tokenBudget: 50_000,
        analysisRoot: root,
      });
      const corridor = res.corridors.find((c) => c.entrypoint.symbol === "handleJob");
      expect(corridor).toBeDefined();
      expect(corridor!.entrypoint.via).toBe("package_export");
      expect(corridor!.hops.map((h) => h.symbol)).toEqual(["handleJob", "process", "store"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects CLI bin entrypoints", async () => {
    const root = mkdtempSync(join(tmpdir(), "distill-corridor-cli-"));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo", bin: { demo: "./src/cli.ts" } }));
      const cli = [
        "function work(): void {",
        "  if (process.argv.length < 3) { throw new Error('usage'); }",
        "}",
        "function run(): void { work(); }",
        "export function main(): void { run(); }",
      ].join("\n");
      const files: DiscoveredFile[] = [file("src/cli.ts", "typescript", cli)];

      const res = await extractCoreArchitectureFiles({
        files,
        maxFiles: 10,
        tokenBudget: 50_000,
        analysisRoot: root,
      });
      const corridor = res.corridors.find((c) => c.entrypoint.symbol === "main");
      expect(corridor).toBeDefined();
      expect(corridor!.entrypoint.via).toBe("cli");
      expect(corridor!.hops.map((h) => h.symbol)).toEqual(["main", "run", "work"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects HTTP route handlers and ignores non-route member calls", async () => {
    const server = [
      "function queryDb(): string[] { return []; }",
      "function loadJobs(): string[] { return queryDb(); }",
      "export function handleJobs(): string[] { return loadJobs(); }",
      "function cached(): string { return 'x'; }",
      "export function readCache(): string { return cached(); }",
      "declare const app: { get: (p: string, h: () => string[]) => void };",
      "declare const cache: { get: (k: string) => string };",
      "app.get('/jobs', handleJobs);",
      "cache.get('jobs');",
    ].join("\n");
    const files: DiscoveredFile[] = [file("src/server.ts", "typescript", server)];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    const corridor = res.corridors.find((c) => c.entrypoint.symbol === "handleJobs");
    expect(corridor).toBeDefined();
    expect(corridor!.entrypoint.via).toBe("http_route");
    expect(corridor!.hops.map((h) => h.symbol)).toEqual(["handleJobs", "loadJobs", "queryDb"]);
    // cache.get('jobs') is not a route registration: no corridor may start
    // at readCache or cached via http_route.
    expect(res.corridors.some((c) => c.entrypoint.symbol === "readCache")).toBe(false);
    expect(res.corridors.some((c) => c.entrypoint.symbol === "cached")).toBe(false);
  });

  it("detects symbols exercised by integration tests, not plain unit tests", async () => {
    const util = [
      "function deepUtil(): number { return 1; }",
      "export function helperOnly(): number { return deepUtil(); }",
    ].join("\n");
    const files: DiscoveredFile[] = [
      file("src/engine.ts", "typescript", ENGINE),
      file("src/queue.ts", "typescript", QUEUE),
      file("src/util.ts", "typescript", util),
      file(
        "tests/flow.integration.test.ts",
        "typescript",
        [
          "import { runEngine } from '../src/engine';",
          "import { enqueue } from '../src/queue';",
          "test('end to end', () => { runEngine(); enqueue('job'); });",
        ].join("\n"),
        true,
      ),
      file(
        "tests/util.test.ts",
        "typescript",
        ["import { helperOnly } from '../src/util';", "test('unit', () => { helperOnly(); });"].join("\n"),
        true,
      ),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    const engineCorridor = res.corridors.find((c) => c.entrypoint.symbol === "runEngine");
    expect(engineCorridor).toBeDefined();
    expect(engineCorridor!.entrypoint.via).toBe("integration_test");
    const queueCorridor = res.corridors.find((c) => c.entrypoint.symbol === "enqueue");
    expect(queueCorridor).toBeDefined();
    expect(queueCorridor!.entrypoint.via).toBe("integration_test");
    expect(queueCorridor!.hops.map((h) => h.symbol)).toEqual(["enqueue", "persist"]);
    // helperOnly is exercised by a single-module unit test only.
    expect(res.corridors.some((c) => c.entrypoint.symbol === "helperOnly")).toBe(false);
  });
});

describe("execution corridors: tracing bounds and ranking", () => {
  it("bounds depth and terminates on cycles", async () => {
    const chain: string[] = [];
    for (let i = 9; i >= 0; i--) {
      chain.push(i === 9 ? `function f${i}(): void {}` : `function f${i}(): void { f${i + 1}(); }`);
    }
    chain.push("export function start(): void { f0(); }");
    const cycle = [
      "function ping(): void { pong(); }",
      "function pong(): void { ping(); }",
      "export function begin(): void { ping(); }",
    ].join("\n");
    const files: DiscoveredFile[] = [
      file("src/chain.ts", "typescript", chain.join("\n")),
      file("src/cycle.ts", "typescript", cycle),
      file("src/index.ts", "typescript", "export { start } from './chain';\nexport { begin } from './cycle';"),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    const deep = res.corridors.find((c) => c.entrypoint.symbol === "start");
    expect(deep).toBeDefined();
    // Depth cap is 6 edges: entrypoint + 6 hops max.
    expect(deep!.hops.length).toBeLessThanOrEqual(7);
    expect(deep!.hops.map((h) => h.symbol)).toEqual(["start", "f0", "f1", "f2", "f3", "f4", "f5"]);

    const cyclic = res.corridors.find((c) => c.entrypoint.symbol === "begin");
    expect(cyclic).toBeDefined();
    expect(cyclic!.hops.map((h) => h.symbol)).toEqual(["begin", "ping", "pong"]);
    const seen = new Set(cyclic!.hops.map((h) => `${h.file}|${h.symbol}`));
    expect(seen.size).toBe(cyclic!.hops.length);
  });

  it("ranks by hop complexity and caps corridor count and tokens", async () => {
    const files: DiscoveredFile[] = [];
    const exportsList: string[] = [];
    for (let i = 0; i < 80; i++) {
      const ifs = Array.from({ length: (i % 7) + 1 }, (_, k) => `  if (n > ${k}) { n += ${k}; }`).join("\n");
      const longParams = Array.from({ length: 12 }, (_, k) => `arg${k}: string`).join(", ");
      files.push(
        file(
          `src/mod${i}.ts`,
          "typescript",
          [
            `function leaf${i}(n: number): number {`,
            ifs,
            "  return n;",
            "}",
            `function mid${i}(n: number): number { return leaf${i}(n); }`,
            `export function entry${i}(${longParams}): number { return mid${i}(1); }`,
          ].join("\n"),
        ),
      );
      exportsList.push(`export { entry${i} } from './mod${i}';`);
    }
    files.push(file("src/index.ts", "typescript", exportsList.join("\n")));

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 200, tokenBudget: 500_000 });
    expect(res.corridors.length).toBeGreaterThan(0);
    expect(res.corridors.length).toBeLessThanOrEqual(12);
    const totalTokens = res.corridors.reduce((sum, c) => sum + c.tokenCount, 0);
    expect(totalTokens).toBeLessThanOrEqual(8000);
    const complexities = res.corridors.map((c) => c.complexity);
    const sorted = [...complexities].sort((a, b) => b - a);
    expect(complexities).toEqual(sorted);
    // The most complex fixture leaves have 7 branches; one must lead.
    expect(res.corridors[0]!.complexity).toBeGreaterThanOrEqual(7);
  });

  it("stays bounded on dense call graphs", async () => {
    // entry -> 15 mids -> 15 leaves each -> shared sink: 225 maximal
    // paths before capping; tracing must terminate quickly with caps held.
    const lines: string[] = ["function sink(): void {}"];
    for (let m = 0; m < 15; m++) {
      for (let l = 0; l < 15; l++) {
        lines.push(`function leaf${m}_${l}(): void { sink(); }`);
      }
      const calls = Array.from({ length: 15 }, (_, l) => `leaf${m}_${l}();`).join(" ");
      lines.push(`function mid${m}(): void { ${calls} }`);
    }
    const entryCalls = Array.from({ length: 15 }, (_, m) => `mid${m}();`).join(" ");
    lines.push(`export function denseEntry(): void { ${entryCalls} }`);
    const files: DiscoveredFile[] = [
      file("src/dense.ts", "typescript", lines.join("\n")),
      file("src/index.ts", "typescript", "export { denseEntry } from './dense';"),
    ];

    const started = Date.now();
    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.corridors.length).toBeGreaterThan(0);
    expect(res.corridors.length).toBeLessThanOrEqual(12);
    for (const corridor of res.corridors) {
      expect(corridor.hops.length).toBeLessThanOrEqual(7);
      expect(corridor.hops[0]!.symbol).toBe("denseEntry");
      expect(corridor.hops[corridor.hops.length - 1]!.symbol).toBe("sink");
    }
  });

  it("returns no corridors when no entrypoints exist", async () => {
    const files: DiscoveredFile[] = [
      file(
        "src/alpha.ts",
        "typescript",
        ["function inner(): number { return 1; }", "export function alpha(): number { return inner(); }"].join("\n"),
      ),
      file(
        "src/beta.ts",
        "typescript",
        ["import { alpha } from './alpha';", "export function beta(): number { return alpha(); }"].join("\n"),
      ),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    expect(res.corridors).toEqual([]);
    expect(res.selected.length).toBeGreaterThan(0);
  });
});

describe("execution corridors: bundle, prompt, and report wiring", () => {
  const repoDir = mkdtempSync(join(tmpdir(), "distill-corridor-bundle-"));
  afterAll(() => rmSync(repoDir, { recursive: true, force: true }));

  it("attaches corridors to the bundle within the total token budget", async () => {
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src/engine.ts"), ENGINE);
    writeFileSync(join(repoDir, "src/index.ts"), "export { runEngine } from './engine';");

    const ingest = await ingestRepository({ source: repoDir, subpath: ".", gitDepth: 50, noGit: true });
    try {
      const bundle = await buildSignalBundle({ ingest, maxFiles: 10, maxCommits: 5, gitDepth: 50, includeCorridors: true });
      expect(bundle.corridors).toBeDefined();
      expect(bundle.corridors!.length).toBeGreaterThan(0);
      expect(bundle.totalTokens).toBeLessThanOrEqual(60_000);
      const corridorTokens = bundle.corridors!.reduce((sum, c) => sum + c.tokenCount, 0);
      const fileTokens = bundle.files.reduce((sum, f) => sum + f.tokenCount, 0);
      const commitTokens = bundle.commits.reduce((sum, c) => sum + c.tokenCount, 0);
      expect(bundle.totalTokens).toBe(fileTokens + commitTokens + corridorTokens);
      expect(SignalBundleSchema.parse(bundle)).toEqual(bundle);
    } finally {
      ingest.cleanup();
    }
  });

  it("omits corridors from the bundle when none are found", async () => {
    const plainDir = mkdtempSync(join(tmpdir(), "distill-corridor-plain-"));
    try {
      mkdirSync(join(plainDir, "src"), { recursive: true });
      writeFileSync(
        join(plainDir, "src/alpha.ts"),
        ["function inner(): number { return 1; }", "export function alpha(): number { return inner(); }"].join("\n"),
      );
      const ingest = await ingestRepository({ source: plainDir, subpath: ".", gitDepth: 50, noGit: true });
      try {
        const bundle = await buildSignalBundle({ ingest, maxFiles: 10, maxCommits: 5, gitDepth: 50 });
        expect(bundle.corridors).toBeUndefined();
        expect(SignalBundleSchema.parse(bundle)).toEqual(bundle);
      } finally {
        ingest.cleanup();
      }
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  });

  it("miner prompt includes corridor traces and the result carries summaries", async () => {
    const analysisRoot = mkdtempSync(join(tmpdir(), "distill-corridor-mine-"));
    try {
      mkdirSync(join(analysisRoot, "src"), { recursive: true });
      writeFileSync(join(analysisRoot, "src/engine.ts"), ENGINE);

      const bundle: SignalBundle = {
        profile: {
          source: analysisRoot,
          repoName: "engine-repo",
          skillSlug: "engine-repo",
          commitSha: null,
          subpath: ".",
          analyzedAt: new Date().toISOString(),
          primaryLanguage: "typescript",
          languages: [{ language: "typescript", fileCount: 1, loc: 9, sharePercent: 100 }],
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
        totalTokens: 500,
        files: [
          {
            path: "src/engine.ts",
            bucket: "core_architecture",
            language: "typescript",
            score: 10,
            fanIn: 1,
            tokenCount: 200,
            truncated: false,
            numberedContent: ENGINE.split("\n")
              .map((line, i) => `${String(i + 1).padStart(4, "0")} | ${line}`)
              .join("\n"),
          },
        ],
        commits: [],
        corridors: [
          {
            entrypoint: {
              file: "src/engine.ts",
              line: 9,
              symbol: "runEngine",
              kind: "fn",
              signature: "export function runEngine(): void",
              via: "entry_file",
            },
            hops: [
              { file: "src/engine.ts", line: 9, symbol: "runEngine", kind: "fn", signature: "export function runEngine(): void" },
              { file: "src/engine.ts", line: 8, symbol: "schedule", kind: "fn", signature: "function schedule(state: State): void" },
              { file: "src/engine.ts", line: 2, symbol: "flush", kind: "fn", signature: "function flush(state: State): void" },
            ],
            filesTouched: ["src/engine.ts"],
            complexity: 1,
            tokenCount: 60,
          },
        ],
      };

      let capturedPrompt = "";
      const result = await minePatterns({
        bundle,
        analysisRoot,
        modelId: "anthropic:claude-sonnet-4-5",
        budget: new BudgetLedger(2.0),
        skipSemanticGrounding: true,
        llmCall: (async (params) => {
          capturedPrompt = params.prompt;
          return {
            object: {
              repoDomainSummary: "Step engine with guarded flush.",
              operatingConstraints: ["Steps must be non-negative"],
              patterns: [
                {
                  id: "guarded-flush",
                  title: "Guarded Flush Before Commit",
                  category: "error_resilience",
                  maturityTag: "production_proven",
                  evidenceStatus: "seen_explicit",
                  problemStatement: "Invalid engine steps reach persistence and corrupt committed state.",
                  naiveApproach: "Persist steps directly and rely on callers to validate inputs first.",
                  repoApproach: "flush validates the step at the commit boundary and throws before commitStep persists anything.",
                  tradeOffs: ["Validation runs on every commit", "Callers must handle flush errors"],
                  whenToApply: ["Pipelines persisting externally supplied steps"],
                  antiTriggers: ["Steps already validated upstream", "Hot paths with trusted internal steps"],
                  transferableRule: "Validate state at the flush boundary before persisting it.",
                  citations: [
                    {
                      filePath: "src/engine.ts",
                      startLine: 2,
                      endLine: 4,
                      verbatimSnippet: [
                        "function flush(state: State): void {",
                        "  if (state.step < 0) { throw new Error('bad step'); }",
                        "}",
                      ].join("\n"),
                    },
                  ],
                },
              ],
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
        }) as typeof import("../../src/core/llm").callStructuredLlm,
      });

      expect(capturedPrompt).toContain("Execution Corridors");
      expect(capturedPrompt).toContain("src/engine.ts:9");
      expect(capturedPrompt).toContain("runEngine");
      expect(capturedPrompt).toContain("flush");
      expect(result.groundedPatterns).toHaveLength(1);
      expect(result.corridors).toEqual([
        { entrypoint: "src/engine.ts:9 runEngine", via: "entry_file", hops: 3, filesTouched: ["src/engine.ts"] },
      ]);
    } finally {
      rmSync(analysisRoot, { recursive: true, force: true });
    }
  });

  it("miner prompt omits the corridors section when the bundle has none", async () => {
    const analysisRoot = mkdtempSync(join(tmpdir(), "distill-corridor-mine-plain-"));
    try {
      mkdirSync(join(analysisRoot, "src"), { recursive: true });
      writeFileSync(join(analysisRoot, "src/engine.ts"), ENGINE);

      const bundle: SignalBundle = {
        profile: {
          source: analysisRoot,
          repoName: "engine-repo",
          skillSlug: "engine-repo",
          commitSha: null,
          subpath: ".",
          analyzedAt: new Date().toISOString(),
          primaryLanguage: "typescript",
          languages: [{ language: "typescript", fileCount: 1, loc: 9, sharePercent: 100 }],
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
        totalTokens: 200,
        files: [
          {
            path: "src/engine.ts",
            bucket: "core_architecture",
            language: "typescript",
            score: 10,
            fanIn: 1,
            tokenCount: 200,
            truncated: false,
            numberedContent: ENGINE.split("\n")
              .map((line, i) => `${String(i + 1).padStart(4, "0")} | ${line}`)
              .join("\n"),
          },
        ],
        commits: [],
      };

      let capturedPrompt = "";
      const result = await minePatterns({
        bundle,
        analysisRoot,
        modelId: "anthropic:claude-sonnet-4-5",
        budget: new BudgetLedger(2.0),
        skipSemanticGrounding: true,
        llmCall: (async (params) => {
          capturedPrompt = params.prompt;
          return {
            object: {
              repoDomainSummary: "Step engine with guarded flush.",
              operatingConstraints: ["Steps must be non-negative"],
              patterns: [
                {
                  id: "guarded-flush",
                  title: "Guarded Flush Before Commit",
                  category: "error_resilience",
                  maturityTag: "production_proven",
                  evidenceStatus: "seen_explicit",
                  problemStatement: "Invalid engine steps reach persistence and corrupt committed state.",
                  naiveApproach: "Persist steps directly and rely on callers to validate inputs first.",
                  repoApproach: "flush validates the step at the commit boundary and throws before commitStep persists anything.",
                  tradeOffs: ["Validation runs on every commit", "Callers must handle flush errors"],
                  whenToApply: ["Pipelines persisting externally supplied steps"],
                  antiTriggers: ["Steps already validated upstream", "Hot paths with trusted internal steps"],
                  transferableRule: "Validate state at the flush boundary before persisting it.",
                  citations: [
                    {
                      filePath: "src/engine.ts",
                      startLine: 2,
                      endLine: 4,
                      verbatimSnippet: [
                        "function flush(state: State): void {",
                        "  if (state.step < 0) { throw new Error('bad step'); }",
                        "}",
                      ].join("\n"),
                    },
                  ],
                },
              ],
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
        }) as typeof import("../../src/core/llm").callStructuredLlm,
      });

      expect(capturedPrompt).not.toContain("Execution Corridors");
      expect(result.corridors).toBeUndefined();
    } finally {
      rmSync(analysisRoot, { recursive: true, force: true });
    }
  });

  it("report schema accepts corridor summaries and stays back-compatible", () => {
    const report = {
      version: "1.0" as const,
      profile: {
        source: "/tmp/engine-repo",
        repoName: "engine-repo",
        skillSlug: "engine-repo",
        commitSha: null,
        subpath: ".",
        analyzedAt: new Date().toISOString(),
        primaryLanguage: "typescript",
        languages: [{ language: "typescript", fileCount: 1, loc: 9, sharePercent: 100 }],
        totalFilesScanned: 1,
        skippedOversizedFiles: [],
        maturity: {
          classification: "production" as const,
          hasCiWorkflows: false,
          hasBenchmarks: false,
          hasStrictTyping: true,
          testToSourceRatio: 0,
          experimentalMarkersPerKloc: 0,
        },
      },
      outputPath: "/tmp/engine-repo/out",
      totalCandidatesExtracted: 1,
      groundingFailures: 0,
      patternsKept: 1,
      patternsDropped: [],
      corridors: [
        { entrypoint: "src/engine.ts:9 runEngine", via: "entry_file" as const, hops: 6, filesTouched: ["src/engine.ts"] },
      ],
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 100,
    };
    expect(DistillReportSchema.parse(report)).toEqual(report);
    const { corridors: _omitted, ...withoutCorridors } = report;
    expect(DistillReportSchema.parse(withoutCorridors)).toEqual(withoutCorridors);
  });
});
