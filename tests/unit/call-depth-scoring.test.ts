import { describe, expect, test } from "bun:test";
import type { DiscoveredFile } from "../../src/stages/01-ingest";
import { extractCoreArchitectureFiles } from "../../src/stages/02-signals/ast-graph";
import { SignalFileSchema } from "../../src/schemas/signal-bundle";

function file(relPath: string, language: string, content: string): DiscoveredFile {
  return { relPath, absPath: `/tmp/${relPath}`, language, isTest: false, loc: content.split("\n").length, content };
}

function padToLines(lines: string[], total: number): string {
  const out = [...lines];
  while (out.length < total) out.push("// filler line for fixture sizing");
  return out.join("\n");
}

describe("call-depth core scoring", () => {
  test("a 2-importer deep engine outranks a 200-importer logger", async () => {
    // Engine: 100 LOC, 5 craft-keyword hits (density 5), 2 exported types,
    // and a 6-deep call chain (runEngine -> ... -> flush -> EngineError).
    // Fan-in alone gives the logger 3*log(201) ~= 15.9 vs the engine's
    // 3*log(3) ~= 3.3; craft density alone cannot close that gap.
    const engine = padToLines(
      [
        "class EngineError extends Error {}",
        "const registry = new WeakMap();",
        "const controller = new AbortController();",
        "const watcher = new WeakRef(registry);",
        "const guard = new Proxy({}, {});",
        "interface State { step: number; }",
        "function flush(state: State): void {",
        "  if (state.step < 0) { throw new EngineError('bad step'); }",
        "}",
        "function commitStep(state: State): void { flush(state); }",
        "function execute(state: State): void { commitStep(state); }",
        "function dispatch(state: State): void { execute(state); }",
        "function schedule(state: State): void { dispatch(state); }",
        "export function runEngine(): void { schedule({ step: 1 }); }",
      ],
      100,
    );
    const files: DiscoveredFile[] = [
      file("src/engine.ts", "typescript", engine),
      file("src/logger.ts", "typescript", "export function log(msg: string): void {\n  console.log(msg);\n}"),
      file(
        "src/app.ts",
        "typescript",
        "import { runEngine } from './engine';\nexport function main(): void { runEngine(); }",
      ),
      file(
        "src/cli.ts",
        "typescript",
        "import { runEngine } from './engine';\nexport function cli(): void { runEngine(); }",
      ),
    ];
    for (let i = 0; i < 200; i++) {
      files.push(
        file(`src/mod${i}.ts`, "typescript", `import { log } from './logger';\nexport function run${i}(): void { log('x'); }`),
      );
    }

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 300, tokenBudget: 500_000 });
    const engineFile = res.selected.find((f) => f.path === "src/engine.ts");
    const loggerFile = res.selected.find((f) => f.path === "src/logger.ts");
    expect(engineFile).toBeDefined();
    expect(loggerFile).toBeDefined();
    expect(engineFile!.fanIn).toBe(2);
    expect(loggerFile!.fanIn).toBe(200);
    expect(engineFile!.score).toBeGreaterThan(loggerFile!.score);
    expect(res.selected.indexOf(engineFile!)).toBeLessThan(res.selected.indexOf(loggerFile!));
    expect(engineFile!.scoreBreakdown?.callDepth).toBe(6);
    expect(loggerFile!.scoreBreakdown?.callDepth).toBe(0);
  });

  test("a type-only file is penalized below a logic file with equal fan-in", async () => {
    const types = [
      "export interface Alpha { a: number; }",
      "export interface Beta { b: string; }",
      "export type Gamma = { g: boolean };",
      "export type Delta = Alpha | Beta;",
      "export interface Epsilon { e: number[]; }",
      "export type Zeta = { z: string };",
      "export interface Eta { h: number; }",
      "export type Theta = { t: boolean };",
    ].join("\n");
    const logic = [
      "export interface Job { id: number; }",
      "function finish(job: Job): number { return job.id; }",
      "function step(job: Job): number {",
      "  if (job.id > 0) { return finish(job); }",
      "  return 0;",
      "}",
      "export function runJob(job: Job): number {",
      "  let total = 0;",
      "  for (let i = 0; i < 3; i++) { total += step(job); }",
      "  return total;",
      "}",
    ].join("\n");
    const importer = (name: string) =>
      file(
        `src/${name}.ts`,
        "typescript",
        "import type { Alpha } from './types';\nimport { runJob } from './logic';\nexport const value: Alpha = { a: runJob({ id: 1 }) };",
      );
    const files: DiscoveredFile[] = [
      file("src/types.ts", "typescript", types),
      file("src/logic.ts", "typescript", logic),
      importer("a"),
      importer("b"),
      importer("c"),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    const typesFile = res.selected.find((f) => f.path === "src/types.ts");
    const logicFile = res.selected.find((f) => f.path === "src/logic.ts");
    expect(typesFile).toBeDefined();
    expect(logicFile).toBeDefined();
    expect(typesFile!.fanIn).toBe(3);
    expect(logicFile!.fanIn).toBe(3);
    expect(logicFile!.score).toBeGreaterThan(typesFile!.score);
    expect(typesFile!.scoreBreakdown?.exportedTypes).toBe(8);
    expect(typesFile!.scoreBreakdown?.typePenalty).toBe(3);
    expect(logicFile!.scoreBreakdown?.typePenalty).toBe(0);
  });

  test("craft-dense rankings are preserved", async () => {
    const crafty = padToLines(
      [
        "const a = new WeakMap(); const b = new WeakRef(a);",
        "const c = new AbortController(); const d = new Proxy({}, {});",
        "class Boom extends Error {}",
        "export function hot(): void {",
        "  if (a) { throw new Boom(); }",
        "}",
      ],
      20,
    );
    const plain = padToLines(["export function mild(): number { return 1; }"], 100);
    const files: DiscoveredFile[] = [
      file("src/crafty.ts", "typescript", crafty),
      file("src/plain.ts", "typescript", plain),
      file("src/use-crafty.ts", "typescript", "import { hot } from './crafty';\nhot();"),
    ];
    for (let i = 0; i < 5; i++) {
      files.push(file(`src/use-plain${i}.ts`, "typescript", "import { mild } from './plain';\nmild();"));
    }

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 20, tokenBudget: 50_000 });
    const craftyFile = res.selected.find((f) => f.path === "src/crafty.ts");
    const plainFile = res.selected.find((f) => f.path === "src/plain.ts");
    expect(craftyFile).toBeDefined();
    expect(plainFile).toBeDefined();
    expect(craftyFile!.fanIn).toBe(1);
    expect(plainFile!.fanIn).toBe(5);
    // Craft density dominated this ranking before call-depth scoring and
    // must continue to dominate it.
    expect(craftyFile!.score).toBeGreaterThan(plainFile!.score);
    expect(res.selected.indexOf(craftyFile!)).toBeLessThan(res.selected.indexOf(plainFile!));
  });

  test("score breakdown is recorded per selected core file and schema-valid", async () => {
    const files: DiscoveredFile[] = [
      file(
        "src/engine.ts",
        "typescript",
        [
          "function leaf(): number { return 1; }",
          "function mid(): number { return leaf(); }",
          "export function top(): number { return mid(); }",
        ].join("\n"),
      ),
      file("src/main.ts", "typescript", "import { top } from './engine';\ntop();"),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    const engineFile = res.selected.find((f) => f.path === "src/engine.ts");
    expect(engineFile).toBeDefined();
    expect(engineFile!.scoreBreakdown).toBeDefined();
    expect(engineFile!.scoreBreakdown!.fanIn).toBe(1);
    expect(engineFile!.scoreBreakdown!.callDepth).toBe(2);
    expect(engineFile!.scoreBreakdown!.craftDensity).toBe(0);
    expect(engineFile!.scoreBreakdown!.typePenalty).toBe(0);
    expect(engineFile!.scoreBreakdown!.boilerplatePenalty).toBe(0);

    // The extended schema accepts the breakdown and stays backward
    // compatible with files that omit it (docs/tests buckets).
    expect(SignalFileSchema.parse(engineFile)).toEqual(engineFile!);
    const { scoreBreakdown: _omitted, ...withoutBreakdown } = engineFile!;
    expect(SignalFileSchema.parse(withoutBreakdown)).toEqual(withoutBreakdown);
  });

  test("does not link unrelated repo-wide symbols or ambiguous imports", async () => {
    const files = [
      file("src/first.ts", "typescript", "export function run() { return leaf(); }\nfunction leaf() {}"),
      file("src/second.ts", "typescript", "export function run() { return leaf(); }\nfunction leaf() {}"),
      file("src/unrelated.ts", "typescript", "export function caller() { run(); }"),
      file("src/ambiguous.ts", "typescript", "import './first';\nimport './second';\nexport function caller() { run(); }"),
    ];
    const result = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    for (const path of ["src/unrelated.ts", "src/ambiguous.ts"]) {
      expect(result.selected.find((entry) => entry.path === path)?.scoreBreakdown?.callDepth).toBe(0);
    }
  });

  test("python call chains produce call depth", async () => {
    const engine = [
      "def leaf(x):",
      "    return x + 1",
      "",
      "def mid(x):",
      "    return leaf(x)",
      "",
      "def top(x):",
      "    if x > 0:",
      "        return mid(x)",
      "    return 0",
    ].join("\n");
    const files: DiscoveredFile[] = [
      file("engine.py", "python", engine),
      file("main.py", "python", "from engine import top\n\nprint(top(1))\n"),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 50_000 });
    const engineFile = res.selected.find((f) => f.path === "engine.py");
    expect(engineFile).toBeDefined();
    expect(engineFile!.scoreBreakdown?.callDepth).toBe(2);
  });
});
