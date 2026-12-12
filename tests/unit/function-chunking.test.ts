import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractCoreArchitectureFiles } from "../../src/stages/02-signals/ast-graph";
import { groundCandidatePatterns } from "../../src/stages/03-miner/grounder";
import { formatNumberedLines } from "../../src/core/tokens";
import type { DiscoveredFile } from "../../src/stages/01-ingest";
import type { CandidatePattern } from "../../src/schemas/pattern";

function routineFn(i: number): string[] {
  return [
    `export function routine${i}(input: number): number {`,
    `  const doubled = input * 2;`,
    `  const shifted = doubled + ${i};`,
    `  return shifted;`,
    `}`,
    ``,
  ];
}

const DEEP_FN = [
  `export function deepEngine(state: EngineState, budget: number): number {`,
  `  let total = 0;`,
  `  for (let i = 0; i < state.items.length; i++) {`,
  `    const item = state.items[i]!;`,
  `    if (item.active && item.weight > 0) {`,
  `      if (item.kind === "hot" || item.pinned) {`,
  `        total += item.weight * 3;`,
  `      } else if (item.kind === "warm") {`,
  `        total += item.weight;`,
  `      }`,
  `    } else if (item.expired && budget > 0) {`,
  `      total -= 1;`,
  `    }`,
  `    while (total > budget && state.drainable) {`,
  `      total -= state.drainStep;`,
  `    }`,
  `  }`,
  `  return total > 0 ? total : 0;`,
  `}`,
];

function buildOversizedContent(): { content: string; deepStartLine: number } {
  const lines: string[] = [
    `// oversized fixture`,
    `export interface EngineState {`,
    `  items: Array<{ active: boolean; weight: number; kind: string; pinned: boolean; expired: boolean }>;`,
    `  drainable: boolean;`,
    `  drainStep: number;`,
    `}`,
    ``,
  ];
  for (let i = 0; i < 40; i++) lines.push(...routineFn(i));
  const deepStartLine = lines.length + 1; // 1-indexed
  lines.push(...DEEP_FN, ``);
  for (let i = 40; i < 80; i++) lines.push(...routineFn(i));
  return { content: lines.join("\n"), deepStartLine };
}

function discovered(relPath: string, content: string, language = "typescript"): DiscoveredFile {
  return {
    relPath,
    absPath: `/fixtures/${relPath}`,
    language,
    isTest: false,
    loc: content.split("\n").length,
    content,
  };
}

describe("function-level chunking of oversized core files", () => {
  it("keeps the highest-complexity function with exact line numbers under a tight cap", async () => {
    const { content, deepStartLine } = buildOversizedContent();
    const { selected } = await extractCoreArchitectureFiles({
      files: [discovered("engine.ts", content)],
      maxFiles: 5,
      tokenBudget: 1200,
    });
    expect(selected).toHaveLength(1);
    const file = selected[0]!;
    expect(file.inclusion).toBe("chunked");
    expect(file.functionsKept).toBeGreaterThanOrEqual(1);
    expect(file.tokenCount).toBeLessThanOrEqual(1200);
    // Deep function present at its true line numbers.
    expect(file.numberedContent).toContain(
      `${String(deepStartLine).padStart(4, "0")} | export function deepEngine`,
    );
    expect(file.numberedContent).toContain("total += item.weight * 3;");
    // Signature context retained.
    expect(file.numberedContent).toContain("export interface EngineState {");
    // Most routine functions elided.
    expect(file.numberedContent).not.toContain("routine79");
    expect(file.numberedContent).toContain("[elided lines");
  });

  it("grounds a citation into a chunked region with the real grounder", async () => {
    const { content, deepStartLine } = buildOversizedContent();
    const dir = mkdtempSync(join(tmpdir(), "distill-chunk-"));
    try {
      writeFileSync(join(dir, "engine.ts"), content);
      const { selected } = await extractCoreArchitectureFiles({
        files: [discovered("engine.ts", content)],
        maxFiles: 5,
        tokenBudget: 1200,
      });
      expect(selected[0]!.inclusion).toBe("chunked");
      const pattern: CandidatePattern = {
        id: "deep-engine",
        title: "Deep Engine",
        category: "memory_performance",
        maturityTag: "production_proven",
        evidenceStatus: "inferred_from_code",
        problemStatement: "Weighted drain under budget pressure.",
        naiveApproach: "Sum all weights unconditionally.",
        repoApproach: "Branch-weighted accumulation with a drain loop bounded by budget.",
        tradeOffs: ["More branches to maintain"],
        whenToApply: ["Budget-bounded scoring loops"],
        antiTriggers: ["Trivial sums"],
        transferableRule: "Bound accumulation loops by an explicit budget with a drain step.",
        citations: [
          {
            filePath: "engine.ts",
            startLine: deepStartLine,
            endLine: deepStartLine + DEEP_FN.length - 1,
            verbatimSnippet: DEEP_FN.join("\n"),
          },
        ],
      };
      const result = groundCandidatePatterns([pattern], dir, { requireSourceCitation: true });
      expect(result.groundingFailures).toBe(0);
      expect(result.groundedPatterns).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves under-cap files byte-identical to whole-file inclusion", async () => {
    const content = ["export function small(x: number): number {", "  return x + 1;", "}", ""].join("\n");
    const { selected } = await extractCoreArchitectureFiles({
      files: [discovered("small.ts", content)],
      maxFiles: 5,
      tokenBudget: 20_000,
    });
    expect(selected).toHaveLength(1);
    expect(selected[0]!.numberedContent).toBe(formatNumberedLines(content));
    expect(selected[0]!.truncated).toBe(false);
    expect(selected[0]!.inclusion).toBe("whole");
  });

  it("falls back to smart truncation when no functions are parseable", async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `key_${i}: value_${i} some padding text here`);
    const content = lines.join("\n");
    const { selected } = await extractCoreArchitectureFiles({
      files: [discovered("data.txt", content, "plaintext")],
      maxFiles: 5,
      tokenBudget: 800,
    });
    expect(selected).toHaveLength(1);
    expect(selected[0]!.inclusion).toBe("signature_truncated");
    expect(selected[0]!.truncated).toBe(true);
    expect(selected[0]!.tokenCount).toBeLessThanOrEqual(800);
  });

  it("prefers the more complex function when only one fits", async () => {
    const lines: string[] = [`// ranking fixture`, ``];
    for (let i = 0; i < 30; i++) lines.push(...routineFn(i));
    lines.push(
      `export function mildlyBranchy(x: number): number {`,
      `  if (x > 10) return 1;`,
      `  return 0;`,
      `}`,
      ``,
    );
    const deepStart = lines.length + 1;
    lines.push(...DEEP_FN, ``);
    for (let i = 30; i < 60; i++) lines.push(...routineFn(i));
    const content = lines.join("\n");
    const { selected } = await extractCoreArchitectureFiles({
      files: [discovered("rank.ts", content)],
      maxFiles: 5,
      tokenBudget: 700,
    });
    const file = selected[0]!;
    expect(file.inclusion).toBe("chunked");
    expect(file.numberedContent).toContain(`${String(deepStart).padStart(4, "0")} | export function deepEngine`);
    expect(file.tokenCount).toBeLessThanOrEqual(700);
  });
});
