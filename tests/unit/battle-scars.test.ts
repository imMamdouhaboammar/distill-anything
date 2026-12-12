import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mineBattleScars } from "../../src/stages/02-signals/graveyard";
import { renderSkillIndex } from "../../src/stages/05-compiler/render-skill";
import { SignalBundleSchema, type BattleScar } from "../../src/schemas/signal-bundle";
import { DistillReportSchema } from "../../src/schemas/report";
import type { RepoProfile } from "../../src/schemas/repo-profile";
import type { VerifiedPattern } from "../../src/schemas/novelty";

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function commit(repoDir: string, files: Record<string, string>, subject: string, body?: string): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repoDir, path, ".."), { recursive: true });
    writeFileSync(join(repoDir, path), content);
  }
  runGit(["add", "."], repoDir);
  const args = ["commit", "-q", "-m", subject];
  if (body) args.push("-m", body);
  runGit(args, repoDir);
  return runGit(["rev-parse", "HEAD"], repoDir);
}

function makeRepo(): string {
  const repoDir = mkdtempSync(join(tmpdir(), "distill-graveyard-"));
  runGit(["init", "-q"], repoDir);
  runGit(["config", "user.email", "dev@example.com"], repoDir);
  runGit(["config", "user.name", "Dev"], repoDir);
  return repoDir;
}

const CORE = new Set(["src/queue.ts"]);

describe("graveyard miner (issue #198)", () => {
  it("links an explicit revert triple: tried -> revert -> replacement", () => {
    const repoDir = makeRepo();
    try {
      commit(repoDir, { "src/queue.ts": "export const q = [];\n" }, "initial queue");
      const triedSha = commit(
        repoDir,
        { "src/queue.ts": "export const q = []; // lock-free ring\n" },
        "feat: add lock-free ring buffer",
      );
      const revertSha = commit(
        repoDir,
        { "src/queue.ts": "export const q = [];\n" },
        'Revert "feat: add lock-free ring buffer"',
        `This reverts commit ${triedSha}.\n\nDeadlocked under contention in production.`,
      );
      const replacementSha = commit(
        repoDir,
        { "src/queue.ts": "export const q = []; // mutex-guarded\n" },
        "feat: mutex-guarded queue with bounded wait",
      );

      const { scars, scannedDepth } = mineBattleScars({
        repoRoot: repoDir,
        gitDepth: 50,
        coreFilePaths: CORE,
      });

      expect(scannedDepth).toBe(4);
      expect(scars).toHaveLength(1);
      const scar = scars[0];
      if (!scar) throw new Error("expected one scar");
      expect(scar.kind).toBe("revert");
      expect(scar.triedSha).toBe(triedSha);
      expect(scar.triedSubject).toBe("feat: add lock-free ring buffer");
      expect(scar.revertSha).toBe(revertSha);
      expect(scar.replacementSha).toBe(replacementSha);
      expect(scar.replacementSubject).toBe("feat: mutex-guarded queue with bounded wait");
      expect(scar.failureContext).toContain("Deadlocked under contention");
      expect(scar.files).toContain("src/queue.ts");
      // Every cited SHA must be verifiable in the clone.
      for (const sha of [scar.triedSha, scar.revertSha, scar.replacementSha]) {
        expect(() => runGit(["cat-file", "-e", `${sha}^{commit}`], repoDir)).not.toThrow();
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("records a revert with no replacement as removed", () => {
    const repoDir = makeRepo();
    try {
      commit(repoDir, { "src/queue.ts": "export const q = [];\n" }, "initial queue");
      const triedSha = commit(
        repoDir,
        { "src/queue.ts": "export const q = [1];\n" },
        "feat: speculative prefetch",
      );
      commit(
        repoDir,
        { "src/queue.ts": "export const q = [];\n" },
        'Revert "feat: speculative prefetch"',
        `This reverts commit ${triedSha}.\n\nPrefetch thrashed the cache.`,
      );

      const { scars } = mineBattleScars({ repoRoot: repoDir, gitDepth: 50, coreFilePaths: CORE });
      expect(scars).toHaveLength(1);
      expect(scars[0]?.replacementSha).toBeUndefined();
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("bounds the replacement search window over path-touching commits", () => {
    const repoDir = makeRepo();
    try {
      commit(repoDir, { "src/queue.ts": "export const q = [];\n" }, "initial queue");
      const triedSha = commit(repoDir, { "src/queue.ts": "export const q = [1];\n" }, "feat: risky change");
      commit(
        repoDir,
        { "src/queue.ts": "export const q = [];\n" },
        'Revert "feat: risky change"',
        `This reverts commit ${triedSha}.\n\nBroke ordering guarantees.`,
      );
      // Two further reverts touching the same file, then the real replacement.
      commit(repoDir, { "src/queue.ts": "export const q = [2];\n" }, 'Revert "feat: other experiment"');
      commit(repoDir, { "src/queue.ts": "export const q = [3];\n" }, 'Revert "feat: third experiment"');
      const replacementSha = commit(
        repoDir,
        { "src/queue.ts": "export const q = [4];\n" },
        "feat: safe replacement",
      );

      const narrow = mineBattleScars({
        repoRoot: repoDir,
        gitDepth: 50,
        coreFilePaths: CORE,
        replacementWindow: 2,
      });
      const narrowScar = narrow.scars.find((s) => s.triedSha === triedSha);
      expect(narrowScar?.replacementSha).toBeUndefined();

      const wide = mineBattleScars({
        repoRoot: repoDir,
        gitDepth: 50,
        coreFilePaths: CORE,
        replacementWindow: 3,
      });
      const wideScar = wide.scars.find((s) => s.triedSha === triedSha);
      expect(wideScar?.replacementSha).toBe(replacementSha);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("detects hotfix subjects as scars", () => {
    const repoDir = makeRepo();
    try {
      commit(repoDir, { "src/queue.ts": "export const q = [];\n" }, "initial queue");
      const hotfixSha = commit(
        repoDir,
        { "src/queue.ts": "export const q = []; // dedupe retries\n" },
        "hotfix: stop double-charge on retry",
        "Retry path charged twice when the first attempt timed out.",
      );

      const { scars } = mineBattleScars({ repoRoot: repoDir, gitDepth: 50, coreFilePaths: CORE });
      expect(scars).toHaveLength(1);
      expect(scars[0]?.kind).toBe("hotfix");
      expect(scars[0]?.triedSha).toBe(hotfixSha);
      expect(scars[0]?.failureContext).toContain("charged twice");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("detects large deletions in core files as replacement scars", () => {
    const repoDir = makeRepo();
    try {
      const bigFile = Array.from({ length: 200 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n";
      commit(repoDir, { "src/queue.ts": bigFile }, "initial queue");
      const removalSha = commit(
        repoDir,
        { "src/queue.ts": "export const q = [];\n" },
        "refactor: replace hand-rolled scheduler with stdlib",
      );

      const { scars } = mineBattleScars({ repoRoot: repoDir, gitDepth: 50, coreFilePaths: CORE });
      expect(scars).toHaveLength(1);
      expect(scars[0]?.kind).toBe("replacement");
      expect(scars[0]?.triedSha).toBe(removalSha);
      expect(scars[0]?.failureContext).toContain("removed");
      expect(scars[0]?.files).toContain("src/queue.ts");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("returns no scars for a clean history and reports scanned depth", () => {
    const repoDir = makeRepo();
    try {
      commit(repoDir, { "src/queue.ts": "export const q = [];\n" }, "initial queue");
      commit(repoDir, { "src/queue.ts": "export const q = [1];\n" }, "feat: add enqueue");
      commit(repoDir, { "src/queue.ts": "export const q = [1, 2];\n" }, "feat: add dequeue");

      const { scars, scannedDepth } = mineBattleScars({
        repoRoot: repoDir,
        gitDepth: 50,
        coreFilePaths: CORE,
      });
      expect(scars).toEqual([]);
      expect(scannedDepth).toBe(3);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("caps scars at 8 with explicit reverts carrying bodies ranked first", () => {
    const repoDir = makeRepo();
    try {
      commit(repoDir, { "src/queue.ts": "export const q = [];\n" }, "initial queue");
      for (let i = 0; i < 6; i++) {
        commit(repoDir, { "src/queue.ts": `export const q = [${i}];\n` }, `hotfix: emergency patch ${i}`);
      }
      for (let i = 0; i < 6; i++) {
        const triedSha = commit(repoDir, { "src/queue.ts": `export const q = [${100 + i}];\n` }, `feat: experiment ${i}`);
        commit(
          repoDir,
          { "src/queue.ts": "export const q = [];\n" },
          `Revert "feat: experiment ${i}"`,
          `This reverts commit ${triedSha}.\n\nExperiment ${i} failed under load.`,
        );
      }

      const { scars } = mineBattleScars({ repoRoot: repoDir, gitDepth: 100, coreFilePaths: CORE });
      expect(scars).toHaveLength(8);
      expect(scars.slice(0, 6).every((s) => s.kind === "revert")).toBe(true);
      expect(scars.slice(6).every((s) => s.kind === "hotfix")).toBe(true);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("respects subpath scoping and emits analysis-relative files", () => {
    const repoDir = makeRepo();
    try {
      commit(
        repoDir,
        { "packages/core/src/queue.ts": "export const q = [];\n", "other/app.ts": "export const a = 1;\n" },
        "initial",
      );
      const outsideSha = commit(repoDir, { "other/app.ts": "export const a = 2;\n" }, "feat: outside change");
      commit(
        repoDir,
        { "other/app.ts": "export const a = 1;\n" },
        'Revert "feat: outside change"',
        `This reverts commit ${outsideSha}.\n\nOutside failure.`,
      );
      const insideSha = commit(
        repoDir,
        { "packages/core/src/queue.ts": "export const q = [1];\n" },
        "feat: inside change",
      );
      commit(
        repoDir,
        { "packages/core/src/queue.ts": "export const q = [];\n" },
        'Revert "feat: inside change"',
        `This reverts commit ${insideSha}.\n\nInside failure.`,
      );

      const { scars } = mineBattleScars({
        repoRoot: repoDir,
        gitDepth: 50,
        coreFilePaths: new Set(["src/queue.ts"]),
        subpath: "packages/core",
      });
      expect(scars).toHaveLength(1);
      expect(scars[0]?.triedSha).toBe(insideSha);
      expect(scars[0]?.files).toEqual(["src/queue.ts"]);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

const mockProfile: RepoProfile = {
  source: "https://github.com/example/engine",
  repoName: "engine",
  skillSlug: "engine",
  commitSha: "abcdef1234567890",
  subpath: ".",
  analyzedAt: new Date().toISOString(),
  primaryLanguage: "typescript",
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
};

function makeVerifiedPattern(idx: number): VerifiedPattern {
  return {
    groundingVerified: true,
    blindBaselineSummary: "Baseline uses standard async queue.",
    audit: {
      noveltyScore: 5,
      transferabilityScore: 4,
      antiTriggerQuality: "strict",
      verdict: "keep",
      reasoning: "Distinct mechanism missed by baseline.",
    },
    pattern: {
      id: `pattern-${idx}`,
      title: `Engineering Pattern Number ${idx}`,
      category: "concurrency",
      maturityTag: "production_proven",
      evidenceStatus: "seen_explicit",
      problemStatement: "High contention on shared state causes tail-latency spikes under concurrent load.",
      whenToApply: ["When multiple producers contend on a shared queue under sustained load"],
      antiTriggers: ["Single-threaded batch jobs with no contention"],
      transferableRule: "Bound the wait and make contention observable.",
      citations: [
        {
          filePath: "src/queue.ts",
          startLine: 1,
          endLine: 3,
          verbatimSnippet: "export const q = [];",
        },
      ],
    },
  } as VerifiedPattern;
}

const sampleScars: BattleScar[] = [
  {
    kind: "revert",
    triedSubject: "feat: add lock-free ring buffer",
    triedSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
    failureContext: "Deadlocked under contention in production.",
    revertSha: "ffff6666aaaa7777bbbb8888cccc9999dddd0000",
    replacementSha: "1111222233334444555566667777888899990000",
    replacementSubject: "feat: mutex-guarded queue with bounded wait",
    files: ["src/queue.ts"],
  },
  {
    kind: "hotfix",
    triedSubject: "hotfix: stop double-charge on retry",
    triedSha: "2222333344445555666677778888999900001111",
    failureContext: "Retry path charged twice when the first attempt timed out.",
    files: ["src/queue.ts"],
  },
];

describe("Battle Scars rendering (issue #198)", () => {
  it("renders a Battle Scars section with commit citations", () => {
    const { markdown } = renderSkillIndex({
      profile: mockProfile,
      operatingConstraints: ["bounded latency under contention"],
      patterns: [makeVerifiedPattern(1)],
      battleScars: sampleScars,
    });
    expect(markdown).toContain("## Battle Scars");
    expect(markdown).toContain("feat: add lock-free ring buffer");
    expect(markdown).toContain("aaaa1111");
    expect(markdown).toContain("Deadlocked under contention");
    expect(markdown).toContain("feat: mutex-guarded queue with bounded wait");
    expect(markdown).toContain("hotfix: stop double-charge on retry");
  });

  it("omits the section when there are no scars", () => {
    const { markdown } = renderSkillIndex({
      profile: mockProfile,
      operatingConstraints: ["bounded latency under contention"],
      patterns: [makeVerifiedPattern(1)],
    });
    expect(markdown).not.toContain("## Battle Scars");
  });

  it("keeps SKILL.md within the 1,200-token cap with many patterns and scars", () => {
    const patterns = Array.from({ length: 12 }, (_, i) => makeVerifiedPattern(i + 1));
    const manyScars: BattleScar[] = Array.from({ length: 8 }, (_, i) => ({
      kind: "revert" as const,
      triedSubject: `feat: experiment number ${i} with a fairly long descriptive subject line`,
      triedSha: `aaaa1111bbbb2222cccc3333dddd4444eeee555${i}`,
      failureContext: "Failed under sustained production load with cascading timeouts across downstream services.",
      revertSha: `ffff6666aaaa7777bbbb8888cccc9999dddd000${i}`,
      files: ["src/queue.ts"],
    }));
    const { tokenCount } = renderSkillIndex({
      profile: mockProfile,
      operatingConstraints: ["bounded latency under contention"],
      patterns,
      battleScars: manyScars,
    });
    expect(tokenCount).toBeLessThanOrEqual(1200);
  });
});

describe("Battle Scars schemas (issue #198)", () => {
  it("accepts bundles and reports carrying battle scars, and old shapes without them", () => {
    const bundle = {
      profile: mockProfile,
      totalTokens: 100,
      files: [],
      commits: [],
      battleScars: sampleScars,
      graveyardScannedDepth: 42,
    };
    expect(SignalBundleSchema.safeParse(bundle).success).toBe(true);
    const { battleScars: _s, graveyardScannedDepth: _d, ...legacyBundle } = bundle;
    expect(SignalBundleSchema.safeParse(legacyBundle).success).toBe(true);

    const report = {
      version: "1.0",
      profile: mockProfile,
      outputPath: "/tmp/skill",
      totalCandidatesExtracted: 1,
      groundingFailures: 0,
      patternsKept: 1,
      patternsDropped: [],
      battleScars: sampleScars,
      graveyardScannedDepth: 42,
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 100,
    };
    expect(DistillReportSchema.safeParse(report).success).toBe(true);
    const { battleScars: _rs, graveyardScannedDepth: _rd, ...legacyReport } = report;
    expect(DistillReportSchema.safeParse(legacyReport).success).toBe(true);
  });
});
