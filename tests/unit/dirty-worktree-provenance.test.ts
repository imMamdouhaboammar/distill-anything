import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import { listWorktreeChanges } from "../../src/core/git-worktree";
import { formatSourceAttribution } from "../../src/core/attribution";
import type { DistillReport } from "../../src/schemas/report";
import { ingestRepository } from "../../src/stages/01-ingest";
import { computeGitDelta, runIncrementalUpdate } from "../../src/stages/update/incremental";

// Hermetic G2 injection-scan fake: the scan is fail-closed in production, so
// tests inject a clean verdict instead of spawning a real Codex call.
const fakeInjectionScanLlm = (async () => ({
  object: { manipulative: false, findings: [] },
  cost: {
    stage: "injection_scan",
    model: "codex:fake",
    inputTokens: 1,
    outputTokens: 1,
    costUsd: 0,
    durationMs: 1,
  },
})) as never;


function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function makeRepo(base: string): string {
  const repoDir = join(base, "repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  runGit(["init"], repoDir);
  runGit(["config", "user.email", "test@example.com"], repoDir);
  runGit(["config", "user.name", "Test"], repoDir);
  return repoDir;
}

function commitFile(repoDir: string, relPath: string, content: string, message: string): string {
  writeFileSync(join(repoDir, relPath), content);
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", message], repoDir);
  return runGit(["rev-parse", "HEAD"], repoDir);
}

describe("dirty worktree provenance (issue #63)", () => {
  test("clean checkout ingest records commit-identical evidence", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-dirty-clean-"));
    try {
      const repoDir = makeRepo(base);
      const headSha = commitFile(repoDir, "src/app.ts", "export const v = 1;\n", "init");

      const ingest = await ingestRepository({ source: repoDir, subpath: ".", gitDepth: 50, noGit: false });
      try {
        expect(ingest.profile.commitSha).toBe(headSha);
        expect(ingest.profile.worktreeDirty).toBe(false);
        expect(ingest.profile.dirtyFiles).toEqual([]);
      } finally {
        ingest.cleanup();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("dirty ingest marks modified tracked and untracked evidence files", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-dirty-mod-"));
    try {
      const repoDir = makeRepo(base);
      commitFile(repoDir, "src/app.ts", "export const v = 1;\n", "init");

      // Uncommitted modification of a tracked file + a brand-new untracked file.
      writeFileSync(join(repoDir, "src/app.ts"), "export const v = 2; // uncommitted\n");
      writeFileSync(join(repoDir, "src/extra.ts"), "export const extra = true;\n");

      const ingest = await ingestRepository({ source: repoDir, subpath: ".", gitDepth: 50, noGit: false });
      try {
        // The evidence really is the live worktree content, not HEAD.
        const app = ingest.files.find((f) => f.relPath === "src/app.ts");
        expect(app?.content).toContain("uncommitted");
        // ...so provenance must say so instead of claiming the commit.
        expect(ingest.profile.worktreeDirty).toBe(true);
        expect(ingest.profile.dirtyFiles).toContain("src/app.ts");
        expect(ingest.profile.dirtyFiles).toContain("src/extra.ts");
      } finally {
        ingest.cleanup();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("source attribution discloses uncommitted changes instead of implying commit identity", () => {
    const sha = "1234567890abcdef1234567890abcdef12345678";
    expect(formatSourceAttribution("/tmp/repo", sha)).not.toContain("uncommitted");
    expect(formatSourceAttribution("/tmp/repo", sha, true)).toContain("uncommitted");
    expect(formatSourceAttribution("https://github.com/acme/widgets", sha, true)).toContain("uncommitted");
  });

  test("computeGitDelta marks current-source excerpts read from a dirty worktree", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-dirty-delta-"));
    try {
      const repoDir = makeRepo(base);
      const firstSha = commitFile(repoDir, "src/app.ts", "export const v = 1;\n", "init");
      const secondSha = commitFile(repoDir, "src/app.ts", "export const v = 2;\n", "bump v");

      const cleanDelta = computeGitDelta(repoDir, firstSha, secondSha);
      expect(cleanDelta.worktreeDirtyFiles).toEqual([]);
      expect(cleanDelta.boundedDelta).not.toContain("uncommitted");

      // Uncommitted edit on top of HEAD: the live excerpt no longer matches secondSha.
      writeFileSync(join(repoDir, "src/app.ts"), "export const v = 3; // uncommitted\n");
      const dirtyDelta = computeGitDelta(repoDir, firstSha, secondSha);
      expect(dirtyDelta.worktreeDirtyFiles).toContain("src/app.ts");
      expect(dirtyDelta.boundedDelta).toContain("uncommitted");
      expect(dirtyDelta.boundedDelta).toContain("v = 3");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("incremental docs-only update leaves the baseline unchanged if live source is dirty", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-dirty-inc-"));
    try {
      const repoDir = makeRepo(base);
      const outDir = join(base, "out");
      const firstSha = commitFile(repoDir, "src/app.ts", "export const v = 1;\n", "init");
      const secondSha = commitFile(repoDir, "README.md", "# Docs\n", "docs: readme");

      const skillDir = join(outDir, "my-skill");
      mkdirSync(join(skillDir, "references", "patterns"), { recursive: true });
      const report: DistillReport = {
        version: "1.0",
        tool: "distill-anything",
        provider: "codex",
        profile: {
          source: repoDir,
          repoName: "my-skill",
          skillSlug: "my-skill",
          commitSha: firstSha,
          subpath: ".",
          analyzedAt: new Date().toISOString(),
          primaryLanguage: "typescript",
          languages: [{ language: "typescript", fileCount: 1, loc: 1, sharePercent: 100 }],
          totalFilesScanned: 1,
          skippedOversizedFiles: [],
          maturity: {
            classification: "hybrid",
            hasCiWorkflows: false,
            hasBenchmarks: false,
            hasStrictTyping: true,
            testToSourceRatio: 0,
            experimentalMarkersPerKloc: 0,
          },
        },
        outputPath: skillDir,
        groundingMode: "verified_disk",
        minNovelty: 4,
        totalCandidatesExtracted: 0,
        groundingFailures: 0,
        patternsKept: 0,
        patternsDropped: [],
        costs: [],
        totalCostUsd: 0,
        skillIndexTokens: 0,
      };
      writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));

      // Dirty the worktree after the second commit.
      writeFileSync(join(repoDir, "src/app.ts"), "export const v = 99; // uncommitted\n");

      const outcome = await runIncrementalUpdate({
        scanLlmCall: fakeInjectionScanLlm,
        repoRoot: repoDir,
        analysisRoot: repoDir,
        outDir,
        skillSlug: "my-skill",
        headSha: secondSha,
        source: repoDir,
        modelId: "codex:default",
        judgeModelId: "codex:default",
        budget: new BudgetLedger(1.0),
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(outcome.status).toBe("unsafe_worktree");
      const updated = JSON.parse(readFileSync(join(skillDir, "distill-report.json"), "utf8")) as DistillReport;
      expect(updated.profile).toEqual(report.profile);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

test("worktree state stays unknown outside Git and scoped changes are relative to the analysis root", async () => {
  const base = mkdtempSync(join(tmpdir(), "distill-dirty-scope-"));
  try {
    expect(listWorktreeChanges(base)).toBeUndefined();
    const repoDir = makeRepo(base);
    const pkg = join(repoDir, "packages", "widget");
    mkdirSync(pkg, { recursive: true });
    const baseline = commitFile(repoDir, "packages/widget/api.ts", "export const x = 1;\n", "initial widget");
    const scoped = commitFile(repoDir, "packages/widget/api.ts", "export const x = 2;\n", "widget change");
    const latest = commitFile(repoDir, "src/outside.ts", "export const outside = 1;\n", "outside change");
    writeFileSync(join(repoDir, "src/outside.ts"), "export const outside = 2;\n");
    expect(listWorktreeChanges(repoDir, pkg)).toEqual([]);
    writeFileSync(join(pkg, "api.ts"), "export const x = 3;\n");
    expect(listWorktreeChanges(repoDir, pkg)).toEqual(["api.ts"]);
    const delta = computeGitDelta(repoDir, baseline, latest, pkg);
    expect(delta.changedSourceFiles).toEqual(["api.ts"]);
    expect(delta.worktreeDirtyFiles).toEqual(["api.ts"]);
    expect(delta.boundedDelta).not.toContain("outside.ts");
    expect(scoped).not.toBe(latest);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
