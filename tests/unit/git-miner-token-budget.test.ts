import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countTokens } from "../../src/core/tokens";
import type { SignalCommit } from "../../src/schemas/signal-bundle";
import { mineHighSignalCommits } from "../../src/stages/02-signals/git-miner";

function runGit(args: string[], cwd: string): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
}

/** Serializes a commit exactly the way the Stage 3 miner prompt assembles it. */
function serializedCommitBlock(c: SignalCommit): string {
  return `### Commit ${c.sha.slice(0, 8)} (${c.date}): ${c.subject}\n${c.body ? `${c.body}\n` : ""}\`\`\`diff\n${c.diff}\n\`\`\``;
}

const LONG_BODY =
  "Detailed explanation of the change and its rationale for future maintainers reading this history. ".repeat(
    150,
  );

function makeRepo(commitBody: string): string {
  const repoDir = mkdtempSync(join(tmpdir(), "distill-git-budget-"));
  runGit(["init", "-q"], repoDir);
  runGit(["config", "user.email", "dev@example.com"], repoDir);
  runGit(["config", "user.name", "Dev"], repoDir);

  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src/core.ts"), "export const v = 0;\n");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-q", "-m", "initial setup"], repoDir);

  writeFileSync(join(repoDir, "src/core.ts"), "export const v = 1;\n");
  runGit(["add", "src/core.ts"], repoDir);
  runGit(
    ["commit", "-q", "-m", "perf: reduce cache latency in worker queue", "-m", commitBody],
    repoDir,
  );
  return repoDir;
}

describe("git-miner commit token budget (issue #47)", () => {
  it("counts the commit subject and body in the reported tokenCount", () => {
    const repoDir = makeRepo(LONG_BODY);
    try {
      const commits = mineHighSignalCommits({
        repoRoot: repoDir,
        gitDepth: 50,
        maxCommits: 10,
        tokenBudget: 15_000,
        coreFilePaths: new Set(["src/core.ts"]),
      });

      expect(commits).toHaveLength(1);
      const commit = commits[0];
      if (!commit) throw new Error("expected one selected commit");

      // The reported count must cover the full serialized prompt block,
      // not just the diff.
      expect(commit.tokenCount).toBe(countTokens(serializedCommitBlock(commit)));
      expect(commit.tokenCount).toBeGreaterThan(countTokens(commit.diff) + 500);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("never lets a long commit body push the bucket over its token cap", () => {
    const repoDir = makeRepo(LONG_BODY);
    try {
      const tokenBudget = 1_000;
      const commits = mineHighSignalCommits({
        repoRoot: repoDir,
        gitDepth: 50,
        maxCommits: 10,
        tokenBudget,
        coreFilePaths: new Set(["src/core.ts"]),
      });

      const reportedTotal = commits.reduce((sum, c) => sum + c.tokenCount, 0);
      const serializedTotal = commits.reduce(
        (sum, c) => sum + countTokens(serializedCommitBlock(c)),
        0,
      );
      expect(reportedTotal).toBeLessThanOrEqual(tokenBudget);
      expect(serializedTotal).toBeLessThanOrEqual(tokenBudget);
      for (const commit of commits) {
        expect(commit.tokenCount).toBe(countTokens(serializedCommitBlock(commit)));
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("keeps short commits fully informative", () => {
    const repoDir = makeRepo("Short rationale for the change.");
    try {
      const commits = mineHighSignalCommits({
        repoRoot: repoDir,
        gitDepth: 50,
        maxCommits: 10,
        tokenBudget: 15_000,
        coreFilePaths: new Set(["src/core.ts"]),
      });

      expect(commits).toHaveLength(1);
      const commit = commits[0];
      if (!commit) throw new Error("expected one selected commit");
      expect(commit.body).toBe("Short rationale for the change.");
      expect(commit.diff).toContain("export const v = 1;");
      expect(commit.tokenCount).toBe(countTokens(serializedCommitBlock(commit)));
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
