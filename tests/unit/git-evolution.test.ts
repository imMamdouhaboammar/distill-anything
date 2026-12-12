import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import type { PatternEvolution } from "../../src/schemas/git-evolution";
import type { NoveltyJudgeOutput } from "../../src/schemas/novelty";
import type { CandidatePattern } from "../../src/schemas/pattern";
import { collectPatternEvolutionEntries, DistillReportSchema, type StageCost } from "../../src/schemas/report";
import { collectFileEvolution, collectPatternEvolution as collectEvolutionMap } from "../../src/stages/02-signals/git-evolution";
import { runNoveltyGate } from "../../src/stages/04-novelty/judge";

// Issue #184: cited-file git evolution (bounded commit history + fix-subject
// summary) is attached to grounded patterns as novelty evidence, shown to
// the judge, and recorded in the report.

function runGit(args: string[], cwd: string, env: Record<string, string> = {}): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return proc.stdout.toString();
}

let commitSeq = 0;
function commit(repoDir: string, subject: string): void {
  commitSeq += 1;
  const date = `2026-01-${String(commitSeq).padStart(2, "0")}T10:00:00`;
  runGit(["commit", "-q", "-m", subject], repoDir, {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
}

function makeRepo(): string {
  const repoDir = mkdtempSync(join(tmpdir(), "distill-git-evolution-"));
  runGit(["init", "-q"], repoDir);
  runGit(["config", "user.email", "dev@example.com"], repoDir);
  runGit(["config", "user.name", "Dev"], repoDir);
  return repoDir;
}

function writeAndCommit(repoDir: string, relPath: string, content: string, subject: string): void {
  const abs = join(repoDir, relPath);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
  runGit(["add", relPath], repoDir);
  commit(repoDir, subject);
}

const pattern: CandidatePattern = {
  id: "bounded-queue-backpressure",
  title: "Explicit Backpressure on Bounded Queue",
  category: "concurrency",
  maturityTag: "production_proven",
  evidenceStatus: "seen_explicit",
  problemStatement: "Unbounded in-memory queues cause OOM crashes under slow consumers.",
  naiveApproach: "Push items into an unbounded array and hope consumers catch up.",
  repoApproach: "Checks length against maxSize on enqueue and returns false to signal backpressure.",
  tradeOffs: ["Callers must handle rejected writes", "Fixed memory footprint"],
  whenToApply: ["Producer/consumer pipelines with bursty traffic"],
  antiTriggers: ["When every event must be buffered regardless of memory", "Single-item state"],
  citations: [
    {
      filePath: "src/queue.ts",
      startLine: 2,
      endLine: 4,
      verbatimSnippet: "  enqueue(item: T): boolean {\n    return this.items.length < this.maxSize;\n  }",
    },
  ],
  transferableRule: "Return a boolean backpressure signal from enqueue when capacity is reached.",
};

const fakeEvolution: PatternEvolution = {
  files: [
    {
      filePath: "src/queue.ts",
      commits: [
        { sha: "a1b2c3d4", date: "2026-01-09", insertions: 12, deletions: 4 },
        { sha: "e5f6a7b8", date: "2026-01-05", insertions: 80, deletions: 0 },
      ],
      fixSubjectCount: 1,
      summary: "src/queue.ts: 2 touches, 1 fix-subject commit (latest 2026-01-09)",
    },
  ],
  summary: "src/queue.ts: 2 touches, 1 fix-subject commit (latest 2026-01-09)",
};

describe("collectFileEvolution (issue #184)", () => {
  it("returns at most 8 commits, newest first, with only safe metadata and diff stats", () => {
    const repoDir = makeRepo();
    try {
      for (let i = 1; i <= 12; i++) {
        writeAndCommit(repoDir, "src/core.ts", `export const v = ${i};\n`, `change ${i}`);
      }
      const evolution = collectFileEvolution({ repoRoot: repoDir, filePath: "src/core.ts" });
      expect(evolution.filePath).toBe("src/core.ts");
      expect(evolution.commits).toHaveLength(8);
      expect(JSON.stringify(evolution)).not.toContain("change 12");
      const newest = evolution.commits[0]!;
      expect(newest.sha).toMatch(/^[0-9a-f]{7,}$/);
      expect(newest.date).toBe("2026-01-12");
      expect(newest.insertions).toBe(1);
      expect(newest.deletions).toBe(1);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("counts fix-subject commits in the summary", () => {
    const repoDir = makeRepo();
    try {
      writeAndCommit(repoDir, "src/core.ts", "a\n", "add core module");
      writeAndCommit(repoDir, "src/core.ts", "b\n", "fix race in refresh path");
      writeAndCommit(repoDir, "src/core.ts", "c\n", "docs: clarify usage");
      writeAndCommit(repoDir, "src/core.ts", "d\n", "perf: cache parsed config");
      writeAndCommit(repoDir, "src/core.ts", "e\n", "fix deadlock on shutdown");
      const evolution = collectFileEvolution({ repoRoot: repoDir, filePath: "src/core.ts" });
      expect(evolution.commits).toHaveLength(5);
      expect(evolution.fixSubjectCount).toBe(3);
      expect(evolution.summary).toContain("3 fix-subject commits in last 5 touches");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("uses a pinned snapshot and does not export private subject text", () => {
    const repoDir = makeRepo();
    try {
      writeAndCommit(repoDir, "src/core.ts", "a\n", "fix private text marker");
      const snapshot = runGit(["rev-parse", "HEAD"], repoDir).trim();
      writeAndCommit(repoDir, "src/core.ts", "b\n", "later edit");
      const evolution = collectFileEvolution({ repoRoot: repoDir, filePath: "src/core.ts", snapshot });
      expect(evolution.commits.map((commit) => commit.sha)).toEqual([snapshot]);
      expect(evolution.fixSubjectCount).toBe(1);
      expect(JSON.stringify(evolution)).not.toContain("private text marker");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("follows renames so pre-rename history is included", () => {
    const repoDir = makeRepo();
    try {
      writeAndCommit(repoDir, "src/old.ts", "export const x = 1;\n", "add old module");
      runGit(["mv", "src/old.ts", "src/new.ts"], repoDir);
      commit(repoDir, "rename old to new");
      writeAndCommit(repoDir, "src/new.ts", "export const x = 2;\n", "fix leak in new module");
      const evolution = collectFileEvolution({ repoRoot: repoDir, filePath: "src/new.ts" });
      expect(evolution.commits).toHaveLength(3);
      expect(evolution.fixSubjectCount).toBe(1);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("yields empty history outside a git repo without throwing", () => {
    const plainDir = mkdtempSync(join(tmpdir(), "distill-no-git-"));
    try {
      const evolution = collectFileEvolution({ repoRoot: plainDir, filePath: "src/core.ts" });
      expect(evolution.commits).toEqual([]);
      expect(evolution.fixSubjectCount).toBe(0);
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  });
});

describe("collectPatternEvolution (issue #184)", () => {
  it("scopes cited files to the analysis subpath and excludes outside commits", () => {
    const repoDir = makeRepo();
    try {
      writeAndCommit(repoDir, "packages/core/a.ts", "export const a = 1;\n", "add core a");
      writeAndCommit(repoDir, "other/b.ts", "export const b = 1;\n", "add other b");
      // Mixed commit: touches the cited file (2 lines) and an outside file (1 line).
      writeFileSync(join(repoDir, "packages/core/a.ts"), "export const a = 1;\nexport const a2 = 2;\n");
      writeFileSync(join(repoDir, "other/b.ts"), "export const b = 2;\n");
      runGit(["add", "."], repoDir);
      commit(repoDir, "fix invariant in core a");

      const cited: CandidatePattern = {
        ...pattern,
        citations: [{ ...pattern.citations[0]!, filePath: "a.ts" }],
      };
      const map = collectEvolutionMap({
        patterns: [cited],
        repoRoot: repoDir,
        analysisRoot: join(repoDir, "packages/core"),
      });
      const evolution = map.get(pattern.id);
      expect(evolution).toBeDefined();
      expect(evolution!.files).toHaveLength(1);
      const file = evolution!.files[0]!;
      expect(file.filePath).toBe("a.ts");
      expect(file.commits).toHaveLength(2);
      // Numstat counts only the cited file's lines, not the outside file's.
      expect(file.commits[0]!.insertions).toBe(1);
      expect(file.commits[0]!.deletions).toBe(0);
      expect(file.fixSubjectCount).toBe(1);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("skips citations that escape the analysis root", () => {
    const repoDir = makeRepo();
    try {
      writeAndCommit(repoDir, "src/core.ts", "export const v = 1;\n", "add core");
      const escaping: CandidatePattern = {
        ...pattern,
        id: "escaping-pattern",
        citations: [{ ...pattern.citations[0]!, filePath: "../outside.ts" }],
      };
      const map = collectEvolutionMap({
        patterns: [escaping],
        repoRoot: repoDir,
        analysisRoot: repoDir,
      });
      expect(map.has("escaping-pattern")).toBe(false);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("returns an empty map when the repo has no git history", () => {
    const plainDir = mkdtempSync(join(tmpdir(), "distill-no-git-"));
    try {
      const map = collectEvolutionMap({
        patterns: [pattern],
        repoRoot: plainDir,
        analysisRoot: plainDir,
      });
      expect(map.size).toBe(0);
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  });
});

const fakeCost = (stage: StageCost["stage"]): StageCost => ({
  stage,
  model: "test-model",
  inputTokens: 10,
  outputTokens: 10,
  costUsd: 0,
  durationMs: 1,
});

function judgeSample(noveltyScore: number): NoveltyJudgeOutput {
  return {
    noveltyScore,
    transferabilityScore: 4,
    antiTriggerQuality: "adequate",
    verdict: noveltyScore >= 3 ? "keep" : "drop",
    reasoning: `Sample reasoning for novelty ${noveltyScore} with enough length to pass.`,
  };
}

function makeEvaluate(sample: NoveltyJudgeOutput) {
  const judgePrompts: string[] = [];
  const evaluate = {
    baseline: async () =>
      "Blind baseline: guard shared state with a mutex and retry on contention. ".repeat(6),
    adversary: async () => ({
      object: {
        standardPracticeCase: "Bounded queues with rejection are textbook producer-consumer practice.",
        strength: 2,
      },
      cost: fakeCost("novelty_adversary"),
    }),
    score: async (params: { prompt: string }) => {
      judgePrompts.push(params.prompt);
      return { object: sample, cost: fakeCost("novelty_judge") };
    },
  };
  return { evaluate, judgePrompts };
}

describe("novelty gate git evolution evidence (issue #184)", () => {
  it("standard path: judge prompt carries the evolution block and kept pattern records it", async () => {
    const { evaluate, judgePrompts } = makeEvaluate(judgeSample(4));
    const result = await runNoveltyGate(
      {
        patterns: [pattern],
        primaryLanguage: "typescript",
        judgeModelId: "test-model",
        budget: new BudgetLedger(50),
        minNovelty: 3,
        groundingVerified: true,
        skipBreakageProof: true,
        thorough: false,
        evolutionByPatternId: new Map([[pattern.id, fakeEvolution]]),
      },
      evaluate,
    );
    expect(judgePrompts).toHaveLength(1);
    expect(judgePrompts[0]).toContain("GIT EVOLUTION");
    expect(judgePrompts[0]).toContain("1 fix-subject commit");
    expect(judgePrompts[0]).not.toContain("fix race in queue drain");
    expect(result.kept).toHaveLength(1);
    expect(result.kept[0]!.evolution).toEqual(fakeEvolution);
  });

  it("thorough path: judge prompt carries the evolution block and dropped log records it", async () => {
    const { evaluate, judgePrompts } = makeEvaluate(judgeSample(2));
    const result = await runNoveltyGate(
      {
        patterns: [pattern],
        primaryLanguage: "typescript",
        judgeModelId: "test-model",
        budget: new BudgetLedger(50),
        minNovelty: 3,
        groundingVerified: true,
        skipBreakageProof: true,
        thorough: true,
        evolutionByPatternId: new Map([[pattern.id, fakeEvolution]]),
      },
      evaluate,
    );
    expect(judgePrompts.length).toBeGreaterThan(0);
    expect(judgePrompts[0]).toContain("GIT EVOLUTION");
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]!.evolution).toEqual(fakeEvolution);
  });

  it("without evolution evidence the prompt has no evolution block and nothing is attached", async () => {
    const { evaluate, judgePrompts } = makeEvaluate(judgeSample(4));
    const result = await runNoveltyGate(
      {
        patterns: [pattern],
        primaryLanguage: "typescript",
        judgeModelId: "test-model",
        budget: new BudgetLedger(50),
        minNovelty: 3,
        groundingVerified: true,
        skipBreakageProof: true,
        thorough: false,
      },
      evaluate,
    );
    expect(judgePrompts[0]).not.toContain("GIT EVOLUTION");
    expect(result.kept[0]!.evolution).toBeUndefined();
  });
});

describe("report recording (issue #184)", () => {
  it("collectPatternEvolutionEntries maps kept patterns to report entries", () => {
    const entries = collectPatternEvolutionEntries([
      {
        pattern,
        groundingVerified: true,
        blindBaselineSummary: "baseline",
        audit: { status: "skipped", reasoning: "skipped" },
        evolution: fakeEvolution,
      },
      {
        pattern: { ...pattern, id: "no-evolution-pattern" },
        groundingVerified: true,
        blindBaselineSummary: "baseline",
        audit: { status: "skipped", reasoning: "skipped" },
      },
    ]);
    expect(entries).toEqual([
      { patternId: pattern.id, summary: fakeEvolution.summary, files: fakeEvolution.files },
    ]);
  });

  it("DistillReportSchema accepts patternEvolution and dropped-log evolution", () => {
    const parsed = DistillReportSchema.safeParse({
      version: "1.0",
      profile: {
        source: "fixture",
        repoName: "fixture",
        skillSlug: "fixture",
        commitSha: "abc123",
        worktreeStatus: "clean",
        subpath: "",
        analyzedAt: "2026-01-12T00:00:00.000Z",
        primaryLanguage: "typescript",
        languages: [{ language: "typescript", fileCount: 3, loc: 120, sharePercent: 100 }],
        totalFilesScanned: 3,
        skippedOversizedFiles: [],
        maturity: {
          classification: "production",
          hasCiWorkflows: true,
          hasBenchmarks: false,
          hasStrictTyping: true,
          testToSourceRatio: 0.5,
          experimentalMarkersPerKloc: 0,
        },
      },
      outputPath: "/tmp/fixture",
      totalCandidatesExtracted: 2,
      groundingFailures: 0,
      patternsKept: 1,
      patternsDropped: [
        {
          patternId: pattern.id,
          title: pattern.title,
          stage: "novelty_gate",
          reason: "Baseline already covers the mechanism fully.",
          noveltyScore: 2,
          evolution: fakeEvolution,
        },
      ],
      patternEvolution: [
        { patternId: pattern.id, summary: fakeEvolution.summary, files: fakeEvolution.files },
      ],
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 100,
    });
    expect(parsed.success).toBe(true);
  });
});
