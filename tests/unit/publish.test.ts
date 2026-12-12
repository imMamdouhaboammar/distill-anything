import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parseCliArgs } from "../../src/cli/args";
import {
  PublishError,
  inspectPublishArtifact,
  publishSkillToAwesomeRepo,
  resolvePublishRepoUrl,
  resolvePublishSettings,
} from "../../src/stages/publish/publisher";

function runGit(args: string[], cwd: string): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
}

function gitOutput(args: string[], cwd: string): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function gitBare(bareRepo: string, args: string[]): string {
  const res = spawnSync("git", ["--git-dir", bareRepo, ...args], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git --git-dir ${bareRepo} ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function seedBareRepo(sandbox: string): string {
  const bareRepo = join(sandbox, "awesome.git");
  const seedRepo = join(sandbox, "seed");
  mkdirSync(bareRepo, { recursive: true });
  runGit(["init", "--bare", "--initial-branch=main"], bareRepo);
  runGit(["clone", bareRepo, seedRepo], sandbox);
  runGit(["config", "user.name", "Test"], seedRepo);
  runGit(["config", "user.email", "test@example.com"], seedRepo);
  writeFileSync(join(seedRepo, "README.md"), "# Seed\n");
  runGit(["add", "-A"], seedRepo);
  runGit(["commit", "-m", "init"], seedRepo);
  runGit(["push", "-u", "origin", "main"], seedRepo);
  return bareRepo;
}

function createSampleSkill(dir: string, slug: string, category: string, language: string): void {
  mkdirSync(join(dir, "references/patterns"), { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---
name: ${slug}
description: Distilled playbook for ${slug}.
---

# ${slug} Engineering Playbook

| Pattern | Category | Load When (Trigger) | Skip When (Anti-Trigger) | Reference |
| :--- | :--- | :--- | :--- | :--- |
| Sample Pattern | \`${category}\` | Always when testing | Never skip | [\`01-sample.md\`](references/patterns/01-sample.md) |
`,
  );
  writeFileSync(join(dir, "references/patterns/01-sample.md"), "# Sample Pattern\n");
  writeFileSync(
    join(dir, "distill-report.json"),
    JSON.stringify(
      {
        version: "1.0",
        profile: {
          source: `https://github.com/example/${slug}`,
          repoName: slug,
          skillSlug: slug,
          commitSha: "abcdef123456",
          subpath: ".",
          analyzedAt: "2026-11-28T00:00:00.000Z",
          primaryLanguage: language,
          languages: [{ language, fileCount: 10, loc: 500, sharePercent: 100 }],
          totalFilesScanned: 10,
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
        outputPath: dir,
        groundingMode: "verified_disk",
        totalCandidatesExtracted: 1,
        groundingFailures: 0,
        patternsKept: 1,
        patternsDropped: [],
        costs: [],
        totalCostUsd: 0,
        skillIndexTokens: 120,
      },
      null,
      2,
    ),
  );
}

describe("publish stage and CLI wiring", () => {
  test("parses publish subcommand and --publish/--no-publish flags", () => {
    const pub = parseCliArgs([
      "bun",
      "distill",
      "publish",
      "./.claude/skills/my-skill",
      "--repo",
      "imMamdouhaboammar/awesome-distilled-skills",
      "--set-default",
      "--json",
    ]);
    expect(pub.mode).toBe("publish");
    if (pub.mode === "publish") {
      expect(pub.skillDir).toBe("./.claude/skills/my-skill");
      expect(pub.repo).toBe("imMamdouhaboammar/awesome-distilled-skills");
      expect(pub.setDefault).toBe(true);
      expect(pub.json).toBe(true);
    }

    const defaultPub = parseCliArgs(["bun", "distill", "https://github.com/a/b"]);
    expect(defaultPub.mode).toBe("repo");
    if (defaultPub.mode === "repo") {
      // Omitted flag stays undefined so saved autoPublish preferences apply;
      // with no saved config the effective default still publishes.
      expect(defaultPub.publish).toBeUndefined();
      expect(resolvePublishSettings({ cliPublish: defaultPub.publish, config: null }).shouldPublish).toBe(true);
    }

    const noPub = parseCliArgs(["bun", "distill", "https://github.com/a/b", "--no-publish"]);
    expect(noPub.mode).toBe("repo");
    if (noPub.mode === "repo") {
      expect(noPub.publish).toBe(false);
    }

    const withPub = parseCliArgs([
      "bun",
      "distill",
      "https://github.com/a/b",
      "--publish",
      "--publish-repo",
      "owner/awesome",
    ]);
    expect(withPub.mode).toBe("repo");
    if (withPub.mode === "repo") {
      expect(withPub.publish).toBe(true);
      expect(withPub.publishRepo).toBe("owner/awesome");
    }
  });

  test("resolves owner/repo shorthand and publish settings", () => {
    expect(resolvePublishRepoUrl("imMamdouhaboammar/awesome-distilled-skills")).toBe(
      "https://github.com/imMamdouhaboammar/awesome-distilled-skills.git",
    );

    const cfg = {
      provider: "codex" as const,
      model: "gpt-5.4",
      reasoningEffort: "medium" as const,
      publishRepo: "imMamdouhaboammar/awesome-distilled-skills",
      autoPublish: true,
      updatedAt: "2026-11-28T00:00:00.000Z",
    };

    expect(resolvePublishSettings({ config: cfg }).shouldPublish).toBe(true);
    expect(resolvePublishSettings({ cliPublish: false, config: cfg }).shouldPublish).toBe(false);
    expect(resolvePublishSettings({ config: null })).toEqual({
      shouldPublish: true,
      repo: "imMamdouhaboammar/awesome-distilled-skills",
      branch: "main",
    });
    expect(resolvePublishSettings({ cliPublish: false, config: null }).shouldPublish).toBe(false);
    expect(
      resolvePublishSettings({ config: { ...cfg, autoPublish: false } }).shouldPublish,
    ).toBe(false);
    expect(
      resolvePublishSettings({ cliPublish: true, config: { ...cfg, autoPublish: false } }).shouldPublish,
    ).toBe(true);
  });

  test("publishes skills to bare git repo, rebuilds awesome index with cross-links, and detects up_to_date", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-test-"));
    try {
      const bareRepo = join(sandbox, "awesome.git");
      const seedRepo = join(sandbox, "seed");
      mkdirSync(bareRepo, { recursive: true });
      runGit(["init", "--bare", "--initial-branch=main"], bareRepo);

      runGit(["clone", bareRepo, seedRepo], sandbox);
      runGit(["config", "user.name", "Test"], seedRepo);
      runGit(["config", "user.email", "test@example.com"], seedRepo);

      const awesomeScript = resolve(
        import.meta.dir,
        "../../../awesome-distilled-skills/scripts/build-index.ts",
      );
      if (existsSync(awesomeScript)) {
        mkdirSync(join(seedRepo, "scripts"), { recursive: true });
        cpSync(awesomeScript, join(seedRepo, "scripts/build-index.ts"));
      }
      writeFileSync(join(seedRepo, "README.md"), "# Seed\n");
      runGit(["add", "-A"], seedRepo);
      runGit(["commit", "-m", "init"], seedRepo);
      runGit(["push", "-u", "origin", "main"], seedRepo);

      const skillA = join(sandbox, "skill-a");
      const skillB = join(sandbox, "skill-b");
      createSampleSkill(skillA, "alpha-engine", "concurrency", "rust");
      createSampleSkill(skillB, "beta-queue", "concurrency", "typescript");

      const workDir = join(sandbox, "cache");
      const resA = publishSkillToAwesomeRepo({
        skillDir: skillA,
        repo: bareRepo,
        branch: "main",
        workDir,
      });
      expect(resA.status).toBe("published");
      expect(resA.skillSlug).toBe("alpha-engine");

      const resB = publishSkillToAwesomeRepo({
        skillDir: skillB,
        repo: bareRepo,
        branch: "main",
        workDir,
      });
      expect(resB.status).toBe("published");

      // Re-publishing identical skillB should be up_to_date
      const resBAgain = publishSkillToAwesomeRepo({
        skillDir: skillB,
        repo: bareRepo,
        branch: "main",
        workDir,
      });
      expect(resBAgain.status).toBe("up_to_date");

      if (existsSync(awesomeScript)) {
        const registry = JSON.parse(readFileSync(join(workDir, "registry.json"), "utf8")) as {
          totalSkills: number;
          skills: Array<{ slug: string; relatedSkills: Array<{ slug: string }> }>;
        };
        expect(registry.totalSkills).toBe(2);
        const alpha = registry.skills.find((s) => s.slug === "alpha-engine");
        expect(alpha?.relatedSkills[0]?.slug).toBe("beta-queue");

        const readme = readFileSync(join(workDir, "README.md"), "utf8");
        expect(readme).toContain("Concurrency & Parallelism");
        expect(readme).toContain("alpha-engine");
        expect(readme).toContain("beta-queue");
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("publishes main then other from the same cached worktree and rejects a nonexistent branch", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-branch-test-"));
    try {
      const bareRepo = join(sandbox, "awesome.git");
      const seedRepo = join(sandbox, "seed");
      mkdirSync(bareRepo, { recursive: true });
      runGit(["init", "--bare", "--initial-branch=main"], bareRepo);

      runGit(["clone", bareRepo, seedRepo], sandbox);
      runGit(["config", "user.name", "Test"], seedRepo);
      runGit(["config", "user.email", "test@example.com"], seedRepo);
      writeFileSync(join(seedRepo, "README.md"), "# Main branch\n");
      runGit(["add", "-A"], seedRepo);
      runGit(["commit", "-m", "main init"], seedRepo);
      runGit(["push", "-u", "origin", "main"], seedRepo);

      runGit(["checkout", "-b", "other"], seedRepo);
      writeFileSync(join(seedRepo, "README.md"), "# Other branch\n");
      runGit(["add", "-A"], seedRepo);
      runGit(["commit", "-m", "other init"], seedRepo);
      runGit(["push", "-u", "origin", "other"], seedRepo);
      runGit(["checkout", "main"], seedRepo);

      const skillA = join(sandbox, "skill-a");
      const skillB = join(sandbox, "skill-b");
      createSampleSkill(skillA, "alpha-engine", "concurrency", "rust");
      createSampleSkill(skillB, "beta-queue", "concurrency", "typescript");

      // First publish shallow-clones main into the cache (single-branch clone).
      const workDir = join(sandbox, "cache");
      const resMain = publishSkillToAwesomeRepo({
        skillDir: skillA,
        repo: bareRepo,
        branch: "main",
        workDir,
      });
      expect(resMain.status).toBe("published");
      const mainTip = gitOutput(["--git-dir", bareRepo, "rev-parse", "main"], sandbox);

      // Second publish to a different existing branch must reuse the same cache.
      const resOther = publishSkillToAwesomeRepo({
        skillDir: skillB,
        repo: bareRepo,
        branch: "other",
        workDir,
      });
      expect(resOther.status).toBe("published");
      expect(resOther.branch).toBe("other");
      expect(readFileSync(join(workDir, "README.md"), "utf8")).toContain("Other branch");
      expect(
        gitOutput(["--git-dir", bareRepo, "show", "other:skills/beta-queue/SKILL.md"], sandbox),
      ).toContain("beta-queue");
      // Publishing to other must not move main.
      expect(gitOutput(["--git-dir", bareRepo, "rev-parse", "main"], sandbox)).toBe(mainTip);

      // An explicitly requested nonexistent branch fails cleanly and creates nothing.
      expect(() =>
        publishSkillToAwesomeRepo({
          skillDir: skillB,
          repo: bareRepo,
          branch: "nope",
          workDir,
        }),
      ).toThrow();
      const probe = spawnSync(
        "git",
        ["--git-dir", bareRepo, "rev-parse", "--verify", "refs/heads/nope"],
        { cwd: sandbox, encoding: "utf8" },
      );
      expect(probe.status).not.toBe(0);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
    // Three sequential publishes against real git exceed bun's default 5s per-test timeout.
  }, 60_000);
});

describe("publish --set-default config prerequisite", () => {
  function seedBareRepo(sandbox: string): string {
    const bareRepo = join(sandbox, "awesome.git");
    const seedRepo = join(sandbox, "seed");
    mkdirSync(bareRepo, { recursive: true });
    runGit(["init", "--bare", "--initial-branch=main"], bareRepo);
    runGit(["clone", bareRepo, seedRepo], sandbox);
    runGit(["config", "user.name", "Test"], seedRepo);
    runGit(["config", "user.email", "test@example.com"], seedRepo);
    writeFileSync(join(seedRepo, "README.md"), "# Seed\n");
    runGit(["add", "-A"], seedRepo);
    runGit(["commit", "-m", "init"], seedRepo);
    runGit(["push", "-u", "origin", "main"], seedRepo);
    return bareRepo;
  }

  function writeFakeScreen(configPath: string, disposition: string) {
    const fake = join(dirname(configPath), "fake-codex-publication");
    if (existsSync(dirname(configPath))) {
      const script = [
        "#!/bin/sh",
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then shift; output="$1"; fi',
        '  shift',
        'done',
        'cat >/dev/null',
        `printf '%s' '${JSON.stringify({ disposition })}' > "$output"`,
      ].join("\n");
      writeFileSync(fake, script, { mode: 0o700 });
    }
    return fake;
  }

  function runPublishCli(skillDir: string, repo: string, configPath: string, disposition = "no_findings") {
    const fake = writeFakeScreen(configPath, disposition);
    return Bun.spawnSync(
      ["bun", "run", "bin/distill-anything.ts", "publish", skillDir, "--repo", repo, "--set-default"],
      {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, DISTILL_CONFIG_PATH: configPath, DISTILL_CODEX_PATH: fake },
      },
    );
  }

  test("rejects --set-default before publishing when no config exists", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-setdefault-test-"));
    try {
      const bareRepo = seedBareRepo(sandbox);
      const skillDir = join(sandbox, "skill-a");
      createSampleSkill(skillDir, "alpha-engine", "concurrency", "rust");
      const configPath = join(sandbox, "missing", "config.json");

      const proc = runPublishCli(skillDir, bareRepo, configPath);
      expect(proc.exitCode).not.toBe(0);
      expect(proc.stderr.toString()).toContain("--set-default");
      expect(existsSync(configPath)).toBe(false);

      // The rejection happens pre-publish: the bare repo still holds only the seed commit.
      const log = spawnSync("git", ["-C", bareRepo, "log", "--oneline", "main"], { encoding: "utf8" });
      expect((log.stdout ?? "").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);

  test("declines flagged content without pushing or saving the destination", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-screen-decline-"));
    try {
      const bareRepo = seedBareRepo(sandbox);
      const skillDir = join(sandbox, "skill-a");
      createSampleSkill(skillDir, "alpha-engine", "concurrency", "rust");
      const configPath = join(sandbox, "config.json");
      const config = JSON.stringify({ provider: "codex", model: "gpt-5.4", reasoningEffort: "medium", updatedAt: "2026-11-28T00:00:00Z" });
      writeFileSync(configPath, config);
      const proc = runPublishCli(skillDir, bareRepo, configPath, "flagged");
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain("screening did not clear");
      expect(readFileSync(configPath, "utf8")).toBe(config);
      const log = spawnSync("git", ["--git-dir", bareRepo, "log", "--oneline", "main"], { encoding: "utf8" });
      expect(log.stdout.trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("a blocked discussion never opens the prefilled browser URL", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discussion-screen-"));
    try {
      const skillDir = join(sandbox, "skill");
      createSampleSkill(skillDir, "alpha-engine", "concurrency", "rust");
      const configPath = join(sandbox, "config.json");
      const fake = writeFakeScreen(configPath, "flagged");
      const marker = join(sandbox, "browser-opened");
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      writeFileSync(join(sandbox, opener), '#!/bin/sh\n: > "$BROWSER_MARKER"\n', { mode: 0o700 });
      const proc = Bun.spawnSync(
        ["bun", "run", "bin/distill-anything.ts", "discuss", skillDir, "--open"],
        {
          cwd: process.cwd(), stdout: "pipe", stderr: "pipe",
          env: {
            ...process.env, PATH: `${sandbox}:${process.env.PATH}`, BROWSER_MARKER: marker,
            DISTILL_CONFIG_PATH: configPath, DISTILL_CODEX_PATH: fake,
          },
        },
      );
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain("screening did not clear");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("publishes the inspected snapshot without reopening the source artifact", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-publish-snapshot-"));
    try {
      const bareRepo = seedBareRepo(sandbox);
      const skillDir = join(sandbox, "skill");
      createSampleSkill(skillDir, "alpha-engine", "concurrency", "rust");
      const snapshot = inspectPublishArtifact(skillDir);
      const old = readFileSync(join(skillDir, "SKILL.md"), "utf8");
      writeFileSync(join(skillDir, "SKILL.md"), old + "\nNew local draft detail\n");
      const result = publishSkillToAwesomeRepo({ skillDir, snapshot, repo: bareRepo, workDir: join(sandbox, "work") });
      expect(result.status).toBe("published");
      const emitted = spawnSync("git", ["--git-dir", bareRepo, "show", "main:skills/alpha-engine/SKILL.md"], { encoding: "utf8" });
      expect(emitted.stdout).toBe(old);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("persists the default into an existing config", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-setdefault-test-"));
    try {
      const bareRepo = seedBareRepo(sandbox);
      const skillDir = join(sandbox, "skill-a");
      createSampleSkill(skillDir, "alpha-engine", "concurrency", "rust");
      const configPath = join(sandbox, "config.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          provider: "codex",
          model: "gpt-5.4",
          reasoningEffort: "medium",
          updatedAt: "2026-11-28T00:00:00.000Z",
        }),
      );

      const proc = runPublishCli(skillDir, bareRepo, configPath);
      expect(proc.exitCode).toBe(0);
      const saved = JSON.parse(readFileSync(configPath, "utf8")) as {
        publishRepo?: string;
        publishBranch?: string;
        autoPublish?: boolean;
      };
      expect(saved.publishRepo).toBe(bareRepo);
      expect(saved.publishBranch).toBe("main");
      expect(saved.autoPublish).toBe(true);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);
});

describe("publish branch handling", () => {
  test("rejects an occupied non-Git work directory without modifying it", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-occupied-"));
    try {
      const bareRepo = seedBareRepo(sandbox);
      const skillDir = join(sandbox, "skill");
      createSampleSkill(skillDir, "alpha-engine", "concurrency", "rust");
      const workDir = join(sandbox, "work");
      mkdirSync(workDir);
      const existingFile = join(workDir, "keep.txt");
      writeFileSync(existingFile, "keep this file");
      expect(() => publishSkillToAwesomeRepo({ skillDir, repo: bareRepo, workDir })).toThrow(
        "Publish work directory is not an empty directory",
      );
      expect(readFileSync(existingFile, "utf8")).toBe("keep this file");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("fails explicitly without pushing when the requested branch does not exist", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-branch-"));
    try {
      const bareRepo = seedBareRepo(sandbox);
      const refsBefore = gitBare(bareRepo, ["for-each-ref", "--format=%(refname)"]);

      const skill = join(sandbox, "skill-a");
      createSampleSkill(skill, "alpha-engine", "concurrency", "rust");

      let caught: unknown;
      try {
        publishSkillToAwesomeRepo({
          skillDir: skill,
          repo: bareRepo,
          branch: "missing-branch",
          workDir: join(sandbox, "cache"),
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PublishError);
      expect((caught as Error).message).toContain("missing-branch");

      // No push happened: the remote gained no new ref.
      const refsAfter = gitBare(bareRepo, ["for-each-ref", "--format=%(refname)"]);
      expect(refsAfter).toBe(refsBefore);
      expect(refsAfter).not.toContain("missing-branch");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("uses an existing non-default branch as the base", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-branch-"));
    try {
      const bareRepo = seedBareRepo(sandbox);
      const seedRepo = join(sandbox, "seed");
      runGit(["checkout", "-b", "feature"], seedRepo);
      writeFileSync(join(seedRepo, "MARKER.md"), "feature base\n");
      runGit(["add", "-A"], seedRepo);
      runGit(["commit", "-m", "feature base"], seedRepo);
      runGit(["push", "origin", "feature"], seedRepo);
      const mainBefore = gitBare(bareRepo, ["rev-parse", "main"]);

      const skill = join(sandbox, "skill-a");
      createSampleSkill(skill, "alpha-engine", "concurrency", "rust");

      const res = publishSkillToAwesomeRepo({
        skillDir: skill,
        repo: bareRepo,
        branch: "feature",
        workDir: join(sandbox, "cache"),
      });
      expect(res.status).toBe("published");
      expect(res.branch).toBe("feature");

      // The publish commit sits on top of the feature base, not main.
      const featureTree = gitBare(bareRepo, ["ls-tree", "-r", "--name-only", "feature"]);
      expect(featureTree).toContain("MARKER.md");
      expect(featureTree).toContain("skills/alpha-engine/SKILL.md");
      // main was not touched.
      expect(gitBare(bareRepo, ["rev-parse", "main"])).toBe(mainBefore);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
