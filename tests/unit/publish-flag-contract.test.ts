import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parseCliArgs } from "../../src/cli/args";
import { resolvePublishSettings } from "../../src/stages/publish/publisher";
import type { DistillConfig } from "../../src/core/config";

const savedConfig = (autoPublish: boolean): DistillConfig => ({
  provider: "codex",
  model: "gpt-5.4",
  reasoningEffort: "medium",
  publishRepo: "imMamdouhaboammar/awesome-distilled-skills",
  autoPublish,
  updatedAt: "2026-11-28T00:00:00.000Z",
});

function publishOf(argv: string[]): boolean | undefined {
  const parsed = parseCliArgs(argv);
  if (parsed.mode === "repo" || parsed.mode === "from-findings" || parsed.mode === "merge") {
    return parsed.publish;
  }
  throw new Error(`unexpected mode ${parsed.mode}`);
}

const modeArgv: Record<string, string[]> = {
  repo: ["bun", "distill", "https://github.com/a/b"],
  "from-findings": ["bun", "distill", "from-findings", "findings.md", "--allow-ungrounded"],
  merge: ["bun", "distill", "merge", "skill-a", "skill-b", "--name", "merged-skill"],
};

describe("publish flag contract (issue #59)", () => {
  for (const [mode, base] of Object.entries(modeArgv)) {
    test(`${mode}: explicit --publish parses to true`, () => {
      expect(publishOf([...base, "--publish"])).toBe(true);
    });

    test(`${mode}: --no-publish parses to false`, () => {
      expect(publishOf([...base, "--no-publish"])).toBe(false);
    });

    test(`${mode}: omitted publish flag stays undefined`, () => {
      expect(publishOf([...base])).toBeUndefined();
    });
  }

  test("omitted flag honors saved autoPublish=false", () => {
    const cliPublish = publishOf(modeArgv.repo ?? []);
    expect(resolvePublishSettings({ cliPublish, config: savedConfig(false) }).shouldPublish).toBe(false);
    expect(resolvePublishSettings({ cliPublish, config: savedConfig(true) }).shouldPublish).toBe(true);
    expect(resolvePublishSettings({ cliPublish, config: null }).shouldPublish).toBe(true);
  });

  test("explicit --publish overrides saved autoPublish=false", () => {
    const cliPublish = publishOf([...(modeArgv.repo ?? []), "--publish"]);
    expect(resolvePublishSettings({ cliPublish, config: savedConfig(false) }).shouldPublish).toBe(true);
  });

  test("--no-publish wins over saved autoPublish=true", () => {
    const cliPublish = publishOf([...(modeArgv.repo ?? []), "--no-publish"]);
    expect(resolvePublishSettings({ cliPublish, config: savedConfig(true) }).shouldPublish).toBe(false);
  });

  test(
    "isolated execution: CLI accepts --no-publish on a local repo with no network",
    () => {
      const sandbox = mkdtempSync(join(tmpdir(), "distill-59-exec-"));
      try {
        const repoDir = join(sandbox, "repo");
        mkdirSync(repoDir, { recursive: true });
        writeFileSync(join(repoDir, "index.ts"), "export const answer = 42;\n");
        const git = (args: string[]) => {
          const res = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
          if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
        };
        git(["init", "--initial-branch=main"]);
        git(["config", "user.name", "Test"]);
        git(["config", "user.email", "test@example.com"]);
        git(["add", "-A"]);
        git(["commit", "-m", "init"]);

        const proc = Bun.spawnSync(
          ["bun", "run", "bin/distill-anything.ts", repoDir, "--no-publish", "--dry-run"],
          { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
        );
        expect(proc.exitCode).toBe(0);
      } finally {
        rmSync(sandbox, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
