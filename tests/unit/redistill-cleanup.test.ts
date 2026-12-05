import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePatternFiles } from "../../src/stages/05-compiler/write-patterns";
import type { VerifiedPattern } from "../../src/schemas/novelty";

function makeVerifiedPattern(id: string): VerifiedPattern {
  return {
    groundingVerified: true,
    blindBaselineSummary: "Baseline summary.",
    audit: {
      noveltyScore: 5,
      transferabilityScore: 4,
      antiTriggerQuality: "strict",
      verdict: "keep",
      reasoning: "Distinct mechanism missed by baseline.",
    },
    pattern: {
      id,
      title: `Pattern ${id}`,
      category: "concurrency",
      maturityTag: "production_proven",
      evidenceStatus: "seen_explicit",
      problemStatement: "Shared state contention causes latency spikes.",
      naiveApproach: "One coarse lock around everything.",
      repoApproach: "Partitioned slots with lazy reclamation.",
      tradeOffs: ["More memory per shard"],
      whenToApply: ["When lock contention dominates profiling"],
      antiTriggers: ["When concurrency is negligible"],
      citations: [
        {
          filePath: "src/core/example.ts",
          startLine: 1,
          endLine: 3,
          verbatimSnippet: "export const x = 1;\nexport const y = 2;\nexport const z = 3;",
        },
      ],
      transferableRule: "Partition hot state by shard key.",
    },
  };
}

const tempDirs: string[] = [];
function makePatternsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "distill-redistill-"));
  tempDirs.push(dir);
  return join(dir, "references", "patterns");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("re-distillation pattern directory cleanup", () => {
  it("removes stale generated pattern files when a rerun keeps different pattern IDs", () => {
    const patternsDir = makePatternsDir();

    // First run: two patterns written.
    writePatternFiles({
      patternsDir,
      patterns: [makeVerifiedPattern("old"), makeVerifiedPattern("other")],
      primaryLanguage: "typescript",
    });
    expect(readdirSync(patternsDir).sort()).toEqual(["01-old.md", "02-other.md"]);

    // Second run into the same directory: one kept pattern with a new ID.
    const written = writePatternFiles({
      patternsDir,
      patterns: [makeVerifiedPattern("new")],
      primaryLanguage: "typescript",
    });

    expect(written).toEqual(["01-new.md"]);
    expect(readdirSync(patternsDir).sort()).toEqual(["01-new.md"]);
    expect(existsSync(join(patternsDir, "01-old.md"))).toBe(false);
    expect(existsSync(join(patternsDir, "02-other.md"))).toBe(false);
  });

  it("removes every generated pattern file when the new set is empty", () => {
    const patternsDir = makePatternsDir();
    writePatternFiles({
      patternsDir,
      patterns: [makeVerifiedPattern("old")],
      primaryLanguage: "typescript",
    });

    writePatternFiles({ patternsDir, patterns: [], primaryLanguage: "typescript" });

    expect(readdirSync(patternsDir)).toEqual([]);
  });

  it("preserves files that do not follow the generated NN-<id>.md naming", () => {
    const patternsDir = makePatternsDir();
    writePatternFiles({
      patternsDir,
      patterns: [makeVerifiedPattern("old")],
      primaryLanguage: "typescript",
    });
    writeFileSync(join(patternsDir, "my-notes.md"), "user-owned notes\n");
    writeFileSync(join(patternsDir, "scratch.txt"), "user-owned scratch\n");

    writePatternFiles({
      patternsDir,
      patterns: [makeVerifiedPattern("new")],
      primaryLanguage: "typescript",
    });

    expect(readdirSync(patternsDir).sort()).toEqual(["01-new.md", "my-notes.md", "scratch.txt"]);
  });
});
