import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import type { callStructuredLlm } from "../../src/core/llm";
import { loadPromptTemplate, renderTemplate } from "../../src/core/prompts";
import { parseCliArgs } from "../../src/cli/args";
import { DistillReportSchema } from "../../src/schemas/report";
import type { CandidatePattern } from "../../src/schemas/pattern";
import {
  generateGuards,
  guardInputFromPattern,
  toGuardsReport,
  writeGuards,
  type GuardPatternInput,
  type GuardSourceFile,
  type ShippedGuard,
} from "../../src/stages/05-compiler/guards";

let skillDir: string;

beforeAll(() => {
  skillDir = mkdtempSync(join(tmpdir(), "distill-guards-"));
});

afterAll(() => {
  rmSync(skillDir, { recursive: true, force: true });
});

const MUTEX_QUERY = `(new_expression constructor: (identifier) @name (#eq? @name "Mutex")) @violation`;

function makeInput(overrides: Partial<GuardPatternInput> = {}): GuardPatternInput {
  return {
    id: "lock-free-hot-path",
    title: "Lock-Free Hot Path",
    transferableRule: "Never construct a blocking Mutex on the hot path; use partitioned atomic slots.",
    antiTriggers: ["Low contention paths where a simple mutex is clearer"],
    citations: [
      {
        filePath: "src/ring.ts",
        verbatimSnippet: "export class RingBuffer { push(item: number): boolean { return true; } }",
      },
    ],
    language: "typescript",
    ...overrides,
  };
}

const CLEAN_SOURCES: GuardSourceFile[] = [
  {
    relPath: "src/ring.ts",
    language: "typescript",
    content: "export class RingBuffer {\n  push(item: number): boolean { return item > 0; }\n}\n",
  },
  {
    relPath: "src/queue.ts",
    language: "typescript",
    content: "export const q = new Queue();\n",
  },
];

type GuardGenObject = {
  expressible: boolean;
  query?: string;
  violationMessage?: string;
  syntheticViolation?: string;
};

function fakeGuardCall(
  byPatternId: Record<string, GuardGenObject>,
  capture?: { prompts: string[]; stages: string[]; bounds: number[] },
) {
  return (async (params: Parameters<typeof callStructuredLlm>[0]) => {
    capture?.prompts.push(params.prompt);
    capture?.stages.push(params.stage);
    capture?.bounds.push(params.maxOutputTokens);
    const id = Object.keys(byPatternId).find((k) => params.prompt.includes(`Pattern ID: ${k}`));
    const object = id ? byPatternId[id] : { expressible: false };
    return {
      object,
      cost: {
        stage: "guard_gen",
        model: "codex:fake",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.001,
        durationMs: 10,
      },
    };
  }) as typeof callStructuredLlm;
}

const CLEAN_GUARD: GuardGenObject = {
  expressible: true,
  query: MUTEX_QUERY,
  violationMessage: "Blocking Mutex construction on a lock-free hot path.",
  syntheticViolation: "const m = new Mutex();\n",
};

describe("generateGuards verification", () => {
  it("ships a guard that matches its synthetic violation and no source file", async () => {
    const capture = { prompts: [] as string[], stages: [] as string[], bounds: [] as number[] };
    const result = await generateGuards({
      patterns: [makeInput()],
      sourceFiles: CLEAN_SOURCES,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({ "lock-free-hot-path": CLEAN_GUARD }, capture),
    });
    expect(result.generated).toBe(1);
    expect(result.dropped).toEqual([]);
    expect(result.shipped).toHaveLength(1);
    expect(result.shipped[0]?.patternId).toBe("lock-free-hot-path");
    expect(result.shipped[0]?.queryFile).toBe("lock-free-hot-path.scm");
    expect(result.shipped[0]?.query).toBe(MUTEX_QUERY);
    expect(capture.stages).toEqual(["guard_gen"]);
    expect(capture.bounds).toEqual([800]);
    expect(capture.prompts[0]).toContain("Never construct a blocking Mutex");
  });

  it("drops a guard that fires on the source repo's own code", async () => {
    const result = await generateGuards({
      patterns: [makeInput()],
      sourceFiles: [
        ...CLEAN_SOURCES,
        { relPath: "src/legacy.ts", language: "typescript", content: "export const m = new Mutex();\n" },
      ],
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({ "lock-free-hot-path": CLEAN_GUARD }),
    });
    expect(result.shipped).toEqual([]);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.reason).toContain("src/legacy.ts");
  });

  it("drops a guard that misses its synthetic violation", async () => {
    const result = await generateGuards({
      patterns: [makeInput()],
      sourceFiles: CLEAN_SOURCES,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({
        "lock-free-hot-path": { ...CLEAN_GUARD, syntheticViolation: "const q = new Queue();\n" },
      }),
    });
    expect(result.shipped).toEqual([]);
    expect(result.dropped[0]?.reason).toContain("synthetic violation");
  });

  it("drops an invalid query", async () => {
    const result = await generateGuards({
      patterns: [makeInput()],
      sourceFiles: CLEAN_SOURCES,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({
        "lock-free-hot-path": { ...CLEAN_GUARD, query: "(bogus_node) @violation" },
      }),
    });
    expect(result.shipped).toEqual([]);
    expect(result.dropped[0]?.reason).toContain("invalid query");
  });

  it("records not-expressible patterns without generating a guard", async () => {
    const result = await generateGuards({
      patterns: [makeInput()],
      sourceFiles: CLEAN_SOURCES,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({ "lock-free-hot-path": { expressible: false } }),
    });
    expect(result.generated).toBe(0);
    expect(result.shipped).toEqual([]);
    expect(result.dropped[0]?.reason).toContain("not-expressible");
  });

  it("drops incomplete guard output", async () => {
    const result = await generateGuards({
      patterns: [makeInput()],
      sourceFiles: CLEAN_SOURCES,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({ "lock-free-hot-path": { expressible: true } }),
    });
    expect(result.shipped).toEqual([]);
    expect(result.dropped[0]?.reason).toContain("incomplete");
  });

  it("makes no LLM call when no source files are available for verification", async () => {
    const capture = { prompts: [] as string[], stages: [] as string[], bounds: [] as number[] };
    const result = await generateGuards({
      patterns: [makeInput()],
      sourceFiles: [],
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({ "lock-free-hot-path": CLEAN_GUARD }, capture),
    });
    expect(capture.prompts).toEqual([]);
    expect(result.shipped).toEqual([]);
    expect(result.dropped[0]?.reason).toContain("no source files");
  });

  it("drops guards for languages without a tree-sitter grammar", async () => {
    const result = await generateGuards({
      patterns: [makeInput({ language: "cobol" })],
      sourceFiles: CLEAN_SOURCES,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({ "lock-free-hot-path": CLEAN_GUARD }),
    });
    expect(result.shipped).toEqual([]);
    expect(result.dropped[0]?.reason).toContain("grammar");
  });

  it("only scans source files in the guard's language", async () => {
    const result = await generateGuards({
      patterns: [makeInput()],
      sourceFiles: [
        ...CLEAN_SOURCES,
        { relPath: "src/legacy.py", language: "python", content: "m = Mutex()\n" },
      ],
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fakeGuardCall({ "lock-free-hot-path": CLEAN_GUARD }),
    });
    expect(result.shipped).toHaveLength(1);
  });
});

describe("writeGuards", () => {
  const shipped: ShippedGuard[] = [
    {
      patternId: "lock-free-hot-path",
      queryFile: "lock-free-hot-path.scm",
      language: "typescript",
      violationMessage: "Blocking Mutex construction on a lock-free hot path.",
      query: MUTEX_QUERY,
    },
  ];

  it("emits query files, a manifest, and a README under hooks/", () => {
    writeGuards(skillDir, shipped);
    const hooksDir = join(skillDir, "hooks");
    expect(readFileSync(join(hooksDir, "lock-free-hot-path.scm"), "utf8")).toBe(`${MUTEX_QUERY}\n`);
    const manifest: unknown = JSON.parse(readFileSync(join(hooksDir, "guards.json"), "utf8"));
    expect(manifest).toEqual([
      {
        patternId: "lock-free-hot-path",
        queryFile: "lock-free-hot-path.scm",
        language: "typescript",
        violationMessage: "Blocking Mutex construction on a lock-free hot path.",
      },
    ]);
    expect(readFileSync(join(hooksDir, "README.md"), "utf8")).toContain("PostToolUse");
  });

  it("removes stale guards and the hooks dir when nothing ships", () => {
    writeGuards(skillDir, shipped);
    writeGuards(skillDir, []);
    expect(existsSync(join(skillDir, "hooks"))).toBe(false);
  });

  it("replaces a prior guard set without leaving stale query files", () => {
    writeGuards(skillDir, shipped);
    writeGuards(skillDir, [
      { ...shipped[0]!, patternId: "other-pattern", queryFile: "other-pattern.scm" },
    ]);
    expect(existsSync(join(skillDir, "hooks", "lock-free-hot-path.scm"))).toBe(false);
    expect(existsSync(join(skillDir, "hooks", "other-pattern.scm"))).toBe(true);
  });
});

describe("guard wiring", () => {
  it("derives pattern language from the first citation path", () => {
    const pattern: CandidatePattern = {
      id: "lock-free-hot-path",
      title: "Lock-Free Hot Path",
      category: "concurrency",
      maturityTag: "production_proven",
      evidenceStatus: "seen_explicit",
      problemStatement: "Blocking locks on the hot path serialize concurrent callers and spike tail latency.",
      naiveApproach: "Wrap shared state in a mutex, which serializes every caller under contention.",
      repoApproach: "Partitioned atomic slots with epoch reclamation avoid lock contention on hot paths.",
      tradeOffs: ["More complex debugging", "Higher memory footprint"],
      whenToApply: ["Profiling shows lock wait dominating CPU"],
      antiTriggers: ["Low contention paths"],
      citations: [
        {
          filePath: "crates/core/src/ring.rs",
          startLine: 1,
          endLine: 3,
          verbatimSnippet: "pub struct Ring { head: AtomicUsize, tail: AtomicUsize }",
        },
      ],
      transferableRule: "Never construct a blocking Mutex on the hot path; use partitioned atomic slots.",
    };
    expect(guardInputFromPattern(pattern, "typescript").language).toBe("rust");
  });

  it("parses --no-guards on repo and merge modes, defaulting to guards on", () => {
    const repo = parseCliArgs(["bun", "distill-anything", "https://github.com/example/engine", "--no-guards"]);
    if (repo.mode !== "repo") throw new Error("expected repo mode");
    expect(repo.noGuards).toBe(true);
    const repoDefault = parseCliArgs(["bun", "distill-anything", "https://github.com/example/engine"]);
    if (repoDefault.mode !== "repo") throw new Error("expected repo mode");
    expect(repoDefault.noGuards).toBe(false);
    const merge = parseCliArgs(["bun", "distill-anything", "merge", "a", "b", "--name", "unified", "--no-guards"]);
    if (merge.mode !== "merge") throw new Error("expected merge mode");
    expect(merge.noGuards).toBe(true);
  });

  it("records guards in the distill report and accepts guard_gen costs", () => {
    const report = {
      version: "1.0",
      profile: {
        source: "https://github.com/example/engine",
        repoName: "engine",
        skillSlug: "engine",
        commitSha: "abcdef1234567890",
        subpath: ".",
        analyzedAt: new Date().toISOString(),
        primaryLanguage: "typescript",
        languages: [{ language: "typescript", fileCount: 1, loc: 10, sharePercent: 100 }],
        totalFilesScanned: 1,
        skippedOversizedFiles: [],
        maturity: {
          classification: "production",
          hasCiWorkflows: true,
          hasBenchmarks: true,
          hasStrictTyping: true,
          testToSourceRatio: 0.5,
          experimentalMarkersPerKloc: 1.0,
        },
      },
      outputPath: "/tmp/engine",
      totalCandidatesExtracted: 1,
      groundingFailures: 0,
      patternsKept: 1,
      patternsDropped: [],
      guards: toGuardsReport({
        generated: 1,
        shipped: [
          {
            patternId: "lock-free-hot-path",
            queryFile: "lock-free-hot-path.scm",
            language: "typescript",
            violationMessage: "Blocking Mutex construction on a lock-free hot path.",
            query: MUTEX_QUERY,
          },
        ],
        dropped: [],
      }),
      costs: [
        { stage: "guard_gen", model: "codex:fake", inputTokens: 10, outputTokens: 5, costUsd: 0.001, durationMs: 1 },
      ],
      totalCostUsd: 0.001,
      skillIndexTokens: 100,
    };
    const parsed = DistillReportSchema.parse(report);
    expect(parsed.guards).toEqual({ generated: 1, shipped: 1, dropped: [] });
  });

  it("loads and renders the guard-gen prompt templates", () => {
    const system = loadPromptTemplate("guard-gen-system.md");
    expect(system).toContain("tree-sitter");
    const rendered = renderTemplate(loadPromptTemplate("guard-gen-user.md"), {
      patternId: "lock-free-hot-path",
      title: "Lock-Free Hot Path",
      language: "typescript",
      transferableRule: "Never construct a blocking Mutex on the hot path.",
      antiTriggers: "Low contention paths",
      citationsSection: "### src/ring.ts\n```\nexport class RingBuffer {}\n```",
    });
    expect(rendered).toContain("Pattern ID: lock-free-hot-path");
    expect(rendered).toContain("Never construct a blocking Mutex");
  });
});
