import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignalBundleSchema } from "../../src/schemas/signal-bundle";
import { DistillReportSchema } from "../../src/schemas/report";
import { deepenGitHistory, ingestRepository } from "../../src/stages/01-ingest";
import { mineGitHistory } from "../../src/stages/02-signals/git-miner";

function git(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function initRepo(dir: string): void {
  git(["init", "-q"], dir);
  git(["config", "user.email", "dev@example.com"], dir);
  git(["config", "user.name", "Dev"], dir);
}

function commitFile(dir: string, relPath: string, content: string, subject: string): void {
  const abs = join(dir, relPath);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
  git(["add", relPath], dir);
  git(["commit", "-q", "-m", subject], dir);
}

/**
 * History where src/engine.ts accumulates 12 fix commits whose subjects use
 * no Stage-2 signal keywords ("overflow" is not one), followed by one recent
 * keyword-rich commit on a trivial file.
 */
function makeHotspotRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "distill-hotspot-"));
  initRepo(dir);
  commitFile(dir, "src/engine.ts", "export const v = 0;\n", "initial engine");
  for (let i = 1; i <= 12; i++) {
    commitFile(dir, "src/engine.ts", `export const v = ${i};\n`, `fix overflow in ring buffer step ${i}`);
  }
  commitFile(dir, "src/util.ts", "export const u = 0;\n", "add util");
  commitFile(dir, "src/util.ts", "export const u = 1;\n", "perf: tune cache");
  return dir;
}

describe("git hotspot mining (issue #193)", () => {
  let repoDir: string;

  beforeAll(() => {
    repoDir = makeHotspotRepo();
  }, 60_000);

  afterAll(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  it("selects an old fix-heavy complex-file commit that keyword scoring alone misses", () => {
    const { commits, history } = mineGitHistory({
      repoRoot: repoDir,
      gitDepth: 100,
      maxCommits: 10,
      tokenBudget: 60_000,
      coreFilePaths: new Set(["src/engine.ts", "src/util.ts"]),
      fileComplexity: new Map([
        ["src/engine.ts", 10],
        ["src/util.ts", 0],
      ]),
    });

    const subjects = commits.map((c) => c.subject);
    expect(subjects.some((s) => s.startsWith("fix overflow"))).toBe(true);
    expect(history.depth).toBe(15);
    expect(history.hotspotFiles[0]?.path).toBe("src/engine.ts");
    expect(history.hotspotFiles[0]?.churn).toBe(12);
    expect(history.hotspotFiles[0]?.complexity).toBe(10);
  });

  it("ranks the hotspot commit above a recent keyword commit on a trivial file", () => {
    const { commits } = mineGitHistory({
      repoRoot: repoDir,
      gitDepth: 100,
      maxCommits: 20,
      tokenBudget: 60_000,
      coreFilePaths: new Set(["src/engine.ts", "src/util.ts"]),
      fileComplexity: new Map([
        ["src/engine.ts", 10],
        ["src/util.ts", 0],
      ]),
    });

    expect(commits.length).toBeGreaterThanOrEqual(2);
    expect(commits[0]?.subject.startsWith("fix overflow")).toBe(true);
    const perfIndex = commits.findIndex((c) => c.subject === "perf: tune cache");
    expect(perfIndex).toBeGreaterThan(0);
  });

  it("without complexity weighting the recent keyword commit ranks first", () => {
    const { commits } = mineGitHistory({
      repoRoot: repoDir,
      gitDepth: 100,
      maxCommits: 10,
      tokenBudget: 60_000,
      coreFilePaths: new Set(["src/engine.ts", "src/util.ts"]),
      fileComplexity: new Map(),
    });

    expect(commits[0]?.subject).toBe("perf: tune cache");
  });

  it("scopes hotspots to the analysis subpath", () => {
    const dir = mkdtempSync(join(tmpdir(), "distill-hotspot-sub-"));
    try {
      initRepo(dir);
      commitFile(dir, "packages/core/src/engine.ts", "export const v = 0;\n", "initial");
      for (let i = 1; i <= 5; i++) {
        commitFile(dir, "packages/core/src/engine.ts", `export const v = ${i};\n`, `fix overflow step ${i}`);
      }
      for (let i = 1; i <= 8; i++) {
        commitFile(dir, "other/noise.ts", `export const n = ${i};\n`, `fix overflow noise ${i}`);
      }

      const { commits, history } = mineGitHistory({
        repoRoot: dir,
        gitDepth: 100,
        maxCommits: 10,
        tokenBudget: 60_000,
        coreFilePaths: new Set(["src/engine.ts"]),
        fileComplexity: new Map([["src/engine.ts", 10]]),
        subpath: "packages/core",
      });

      expect(history.hotspotFiles.map((f) => f.path)).toEqual(["src/engine.ts"]);
      expect(commits.every((c) => !c.subject.includes("noise"))).toBe(true);
      expect(commits.some((c) => c.subject.startsWith("fix overflow step"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("records gitHistory in bundle and report schemas", () => {
    const gitHistory = {
      depth: 5000,
      hotspotFiles: [{ path: "src/engine.ts", churn: 12, complexity: 10 }],
    };
    const bundle = SignalBundleSchema.parse({
      profile: {
        source: "fixture",
        repoName: "fixture",
        skillSlug: "fixture",
        commitSha: null,
        worktreeStatus: "clean",
        subpath: ".",
        analyzedAt: new Date().toISOString(),
        primaryLanguage: "typescript",
        languages: [{ language: "typescript", fileCount: 1, loc: 10, sharePercent: 100 }],
        totalFilesScanned: 0,
        skippedOversizedFiles: [],
        maturity: {
          classification: "hybrid",
          hasCiWorkflows: false,
          hasBenchmarks: false,
          hasStrictTyping: false,
          testToSourceRatio: 0,
          experimentalMarkersPerKloc: 0,
        },
      },
      totalTokens: 0,
      files: [],
      commits: [],
      gitHistory,
    });
    expect(bundle.gitHistory?.hotspotFiles[0]?.churn).toBe(12);

    const report = DistillReportSchema.parse({
      version: "1.0",
      profile: bundle.profile,
      outputPath: "/tmp/out",
      totalCandidatesExtracted: 0,
      groundingFailures: 0,
      patternsKept: 0,
      patternsDropped: [],
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 0,
      gitHistory,
    });
    expect(report.gitHistory?.depth).toBe(5000);
  });
});

describe("metadata history deepening (issue #193)", () => {
  it("deepens a shallow clone to the bound while staying shallow, then to full history", async () => {
    const origin = mkdtempSync(join(tmpdir(), "distill-deepen-origin-"));
    const cloneParent = mkdtempSync(join(tmpdir(), "distill-deepen-clone-"));
    try {
      initRepo(origin);
      for (let i = 0; i < 40; i++) {
        commitFile(origin, "f.ts", `export const v = ${i};\n`, `commit ${i}`);
      }
      const cloneDir = join(cloneParent, "clone");
      git(["clone", "-q", "--depth", "5", "--filter=blob:none", "--no-tags", `file://${origin}`, cloneDir], cloneParent);
      expect(git(["rev-list", "--count", "HEAD"], cloneDir)).toBe("5");

      const bounded = await deepenGitHistory(cloneDir, 25);
      expect(bounded).toEqual({ depth: 25, deepened: true });
      expect(git(["rev-list", "--count", "HEAD"], cloneDir)).toBe("25");
      expect(git(["rev-parse", "--is-shallow-repository"], cloneDir)).toBe("true");

      const full = await deepenGitHistory(cloneDir, 5000);
      expect(full.depth).toBe(40);
      expect(git(["rev-parse", "--is-shallow-repository"], cloneDir)).toBe("false");

      const again = await deepenGitHistory(cloneDir, 5000);
      expect(again).toEqual({ depth: 40, deepened: false });
    } finally {
      rmSync(origin, { recursive: true, force: true });
      rmSync(cloneParent, { recursive: true, force: true });
    }
  }, 60_000);

  it("leaves local-path sources untouched (no deepening, no gitHistoryDepth)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "distill-local-ingest-"));
    try {
      initRepo(dir);
      commitFile(dir, "src/core.ts", "export const v = 0;\n", "initial");
      const ingest = await ingestRepository({ source: dir, subpath: ".", gitDepth: 5, noGit: false });
      try {
        expect(ingest.isGitRepo).toBe(true);
        expect(ingest.gitHistoryDepth).toBeUndefined();
      } finally {
        ingest.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
