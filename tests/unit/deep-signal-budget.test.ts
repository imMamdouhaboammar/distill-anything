import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingestRepository } from "../../src/stages/01-ingest";
import {
  buildSignalBundle,
  resolveSignalBudgets,
  DEFAULT_SIGNAL_BUDGETS,
  DEEP_SIGNAL_BUDGETS,
} from "../../src/stages/02-signals/bundler";
import { parseCliArgs } from "../../src/cli/args";
import { DistillReportSchema } from "../../src/schemas/report";

function bigSourceFile(seed: number, blocks: number): string {
  // Class blocks survive smart truncation (signature + context lines are
  // kept), so each file can actually fill its 4,000-token per-file cap.
  const parts: string[] = [];
  for (let i = 0; i < blocks; i++) {
    parts.push(
      `export class Mod${seed}Handler${i} {`,
      `  run(n: number): number { return n * ${i + 1} + ${seed}; }`,
      `  check(n: number): boolean { return n > ${i} && n < ${seed + 1000}; }`,
      `  label(): string { return "handler-${seed}-${i}"; }`,
      `  reset(): void { this.state = ${i}; }`,
      `  private state = ${seed};`,
      `}`,
    );
  }
  return parts.join("\n");
}

describe("deep signal budgets (issue #178)", () => {
  it("resolves default budgets identical to the historical constants", () => {
    expect(resolveSignalBudgets(false)).toEqual({
      total: 60_000,
      commits: 15_000,
      tests: 10_000,
      docs: 5_000,
    });
    expect(DEFAULT_SIGNAL_BUDGETS).toEqual(resolveSignalBudgets(false));
  });

  it("scales every bucket 4x in deep mode", () => {
    const deep = resolveSignalBudgets(true);
    expect(deep).toEqual(DEEP_SIGNAL_BUDGETS);
    expect(deep.total).toBe(DEFAULT_SIGNAL_BUDGETS.total * 4);
    expect(deep.commits).toBe(DEFAULT_SIGNAL_BUDGETS.commits * 4);
    expect(deep.tests).toBe(DEFAULT_SIGNAL_BUDGETS.tests * 4);
    expect(deep.docs).toBe(DEFAULT_SIGNAL_BUDGETS.docs * 4);
    // Bucket budgets stay inside the total so rollover math is unchanged.
    expect(deep.commits + deep.tests + deep.docs).toBeLessThan(deep.total);
  });

  describe("CLI --deep flag", () => {
    const base = ["bun", "distill", "https://github.com/a/b"];

    function repoOptions(argv: string[]) {
      const parsed = parseCliArgs(argv);
      if (parsed.mode !== "repo") throw new Error(`unexpected mode ${parsed.mode}`);
      return parsed;
    }

    it("defaults to non-deep with maxFiles 40", () => {
      const parsed = repoOptions(base);
      expect(parsed.deep).toBe(false);
      expect(parsed.maxFiles).toBe(40);
    });

    it("deep raises the default maxFiles to 160", () => {
      const parsed = repoOptions([...base, "--deep"]);
      expect(parsed.deep).toBe(true);
      expect(parsed.maxFiles).toBe(160);
    });

    it("explicit --max-files wins over the deep default", () => {
      const parsed = repoOptions([...base, "--deep", "--max-files", "25"]);
      expect(parsed.deep).toBe(true);
      expect(parsed.maxFiles).toBe(25);
    });

    it("deep accepts maxFiles above the historical 100 cap", () => {
      const parsed = repoOptions([...base, "--deep", "--max-files", "200"]);
      expect(parsed.maxFiles).toBe(200);
    });

    it("rejects deep incremental updates and their misleading dry-run previews", () => {
      for (const args of [[...base, "--deep", "--update"], [...base, "--deep", "--update", "--dry-run"]]) {
        expect(() => repoOptions(args)).toThrow(/--deep cannot be combined with --update/);
      }
    });

    it("non-deep maxFiles above 100 is still rejected", () => {
      expect(() => repoOptions([...base, "--max-files", "101"])).toThrow();
    });
  });

  describe("bundle construction under deep budgets", () => {
    let repoDir: string;

    beforeAll(() => {
      repoDir = mkdtempSync(join(tmpdir(), "distill-deep-"));
      mkdirSync(join(repoDir, "src"), { recursive: true });
      mkdirSync(join(repoDir, "tests"), { recursive: true });
      mkdirSync(join(repoDir, "docs"), { recursive: true });

      writeFileSync(
        join(repoDir, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { strict: true } }),
      );
      // 45 core files, each large enough to hit the 4,000-token per-file cap.
      for (let i = 0; i < 45; i++) {
        writeFileSync(join(repoDir, `src/mod${i}.ts`), bigSourceFile(i, 100));
      }
      // Edge-case test files sized to fill the tests bucket.
      for (let i = 0; i < 15; i++) {
        const lines = [
          "import { fn0_0 } from '../src/mod0';",
          ...Array.from(
            { length: 500 },
            (_, j) => `test('race overflow boundary ${i}-${j}', () => { expect(fn0_0(${j})).toBeGreaterThan(0); });`,
          ),
        ];
        writeFileSync(join(repoDir, `tests/mod${i}.test.ts`), lines.join("\n"));
      }
      // Architecture docs sized to fill the docs bucket.
      for (let i = 0; i < 10; i++) {
        const lines = Array.from(
          { length: 400 },
          (_, j) => `Architecture decision ${i}-${j}: the module boundary keeps timeout handling explicit.`,
        );
        writeFileSync(join(repoDir, `docs/architecture-${i}.md`), lines.join("\n"));
      }
      writeFileSync(join(repoDir, "README.md"), "# Deep Fixture\n\n## Architecture\nModules.\n");
    });

    afterAll(() => {
      rmSync(repoDir, { recursive: true, force: true });
    });

    async function bundleWith(budgets?: typeof DEFAULT_SIGNAL_BUDGETS) {
      const ingest = await ingestRepository({
        source: repoDir,
        subpath: ".",
        gitDepth: 50,
        noGit: true,
      });
      try {
        return await buildSignalBundle({
          ingest,
          maxFiles: 160,
          maxCommits: 0,
          gitDepth: 50,
          ...(budgets ? { budgets } : {}),
        });
      } finally {
        ingest.cleanup();
      }
    }

    function bucketTokens(bundle: Awaited<ReturnType<typeof bundleWith>>, bucket: string): number {
      return bundle.files
        .filter((f) => f.bucket === bucket)
        .reduce((sum, f) => sum + f.tokenCount, 0);
    }

    it("default path is unchanged when budgets are omitted", async () => {
      const implicit = await bundleWith();
      const explicit = await bundleWith(DEFAULT_SIGNAL_BUDGETS);
      expect(implicit.totalTokens).toBeLessThanOrEqual(60_000);
      expect(explicit.totalTokens).toBe(implicit.totalTokens);
      expect(explicit.files.map((f) => [f.path, f.tokenCount])).toEqual(
        implicit.files.map((f) => [f.path, f.tokenCount]),
      );
      expect(explicit.commits).toEqual(implicit.commits);
    });

    it("deep budgets admit more core tokens and roll unused buckets into core", async () => {
      const standard = await bundleWith(DEFAULT_SIGNAL_BUDGETS);
      const deep = await bundleWith(DEEP_SIGNAL_BUDGETS);

      expect(standard.totalTokens).toBeLessThanOrEqual(60_000);
      expect(deep.totalTokens).toBeLessThanOrEqual(240_000);
      expect(bucketTokens(deep, "core_architecture")).toBeGreaterThan(
        bucketTokens(standard, "core_architecture"),
      );
      // Rollover: with no commits mined, core must exceed the preliminary
      // core budget (240K total - 60K commits - 40K tests - docs used).
      const prelimCoreBudget =
        DEEP_SIGNAL_BUDGETS.total -
        DEEP_SIGNAL_BUDGETS.commits -
        DEEP_SIGNAL_BUDGETS.tests -
        bucketTokens(deep, "architecture_doc");
      expect(bucketTokens(deep, "core_architecture")).toBeGreaterThan(prelimCoreBudget);
    });

    it("deep bucket quotas admit more test and doc tokens", async () => {
      const standard = await bundleWith(DEFAULT_SIGNAL_BUDGETS);
      const deep = await bundleWith(DEEP_SIGNAL_BUDGETS);

      expect(bucketTokens(standard, "edge_case_test")).toBeLessThanOrEqual(10_000);
      expect(bucketTokens(deep, "edge_case_test")).toBeGreaterThan(
        bucketTokens(standard, "edge_case_test"),
      );
      expect(bucketTokens(deep, "edge_case_test")).toBeLessThanOrEqual(40_000);

      expect(bucketTokens(standard, "architecture_doc")).toBeLessThanOrEqual(5_000);
      expect(bucketTokens(deep, "architecture_doc")).toBeGreaterThan(
        bucketTokens(standard, "architecture_doc"),
      );
      expect(bucketTokens(deep, "architecture_doc")).toBeLessThanOrEqual(20_000);
    });
  });

  describe("report signalBudgets field", () => {
    const baseReport = {
      version: "1.0" as const,
      profile: {
        source: "https://github.com/a/b",
        repoName: "b",
        skillSlug: "b",
        commitSha: null,
        worktreeStatus: "clean" as const,
        worktreeDirty: false,
        dirtyFiles: [],
        subpath: ".",
        analyzedAt: "2026-12-12T00:00:00.000Z",
        primaryLanguage: "typescript",
        languages: [{ language: "typescript", fileCount: 1, loc: 10, sharePercent: 100 }],
        totalFilesScanned: 1,
        skippedOversizedFiles: [],
        maturity: {
          classification: "production" as const,
          hasCiWorkflows: true,
          hasBenchmarks: false,
          hasStrictTyping: true,
          testToSourceRatio: 0.5,
          experimentalMarkersPerKloc: 0,
        },
      },
      outputPath: "/tmp/out/b",
      totalCandidatesExtracted: 0,
      groundingFailures: 0,
      patternsKept: 0,
      patternsDropped: [],
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 0,
    };

    it("accepts reports without signalBudgets (additive field)", () => {
      expect(DistillReportSchema.safeParse(baseReport).success).toBe(true);
    });

    it("round-trips effective signal budgets", () => {
      const parsed = DistillReportSchema.parse({
        ...baseReport,
        signalBudgets: { total: 240_000, commits: 60_000, tests: 40_000, docs: 20_000, maxFiles: 160 },
      });
      expect(parsed.signalBudgets).toEqual({
        total: 240_000,
        commits: 60_000,
        tests: 40_000,
        docs: 20_000,
        maxFiles: 160,
      });
    });

    it("rejects malformed signal budgets", () => {
      const bad = DistillReportSchema.safeParse({
        ...baseReport,
        signalBudgets: { total: -1, commits: 0, tests: 0, docs: 0, maxFiles: 160 },
      });
      expect(bad.success).toBe(false);
    });
  });
});
