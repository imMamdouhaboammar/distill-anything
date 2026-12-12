import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetExceededError, BudgetLedger } from "../../src/core/budget";
import { parseCliArgs } from "../../src/cli/args";
import { countTokens } from "../../src/core/tokens";
import {
  applyIncrementalDecisions,
  computeGitDelta,
  isNonSourceDeltaFile,
  runIncrementalUpdate,
  type IncrementalUpdateOutput,
} from "../../src/stages/update/incremental";
import type { DistillReport } from "../../src/schemas/report";
import type { CandidatePattern } from "../../src/schemas/pattern";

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


function makeCandidate(
  id: string,
  citation: { filePath: string; startLine: number; endLine: number; verbatimSnippet: string },
): CandidatePattern {
  return {
    id,
    title: `Candidate pattern ${id}`,
    category: "architecture",
    maturityTag: "experimental_technique",
    evidenceStatus: "seen_explicit",
    problemStatement: "A concrete problem statement that is long enough to be realistic.",
    naiveApproach: "The naive approach that breaks under real workloads and load.",
    repoApproach:
      "The repository approach that solves the problem with a specific mechanism and a clear invariant.",
    tradeOffs: ["Adds memory overhead in exchange for speed", "Requires invalidation discipline"],
    whenToApply: ["When the hot path has been measured"],
    antiTriggers: ["When the data is write-once only", "When memory is tightly bounded"],
    citations: [citation],
    transferableRule: "Prefer the measured repository mechanism over the naive default approach.",
  };
}

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

const fixtureSource = "https://github.com/example/distill-fixture";

function setupSkillOutput(
  outDir: string, slug: string, commitSha: string, identity?: { source?: string; subpath?: string },
): DistillReport {
  const skillDir = join(outDir, slug);
  const patternsDir = join(skillDir, "references", "patterns");
  mkdirSync(patternsDir, { recursive: true });

  const report: DistillReport = {
    version: "1.0",
    tool: "distill-anything",
    provider: "codex",
    profile: {
      source: identity?.source ?? fixtureSource,
      repoName: slug,
      skillSlug: slug,
      commitSha,
      subpath: identity?.subpath ?? ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: 2, loc: 50, sharePercent: 100 }],
      totalFilesScanned: 2,
      skippedOversizedFiles: [],
      maturity: {
        classification: "hybrid",
        hasCiWorkflows: false,
        hasBenchmarks: false,
        hasStrictTyping: true,
        testToSourceRatio: 0.5,
        experimentalMarkersPerKloc: 0,
      },
    },
    outputPath: skillDir,
    groundingMode: "verified_disk",
    minNovelty: 4,
    totalCandidatesExtracted: 2,
    groundingFailures: 0,
    patternsKept: 2,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0.02,
    skillIndexTokens: 250,
  };

  writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${slug}\ndescription: test\n---\n# ${slug}\n`);

  writeFileSync(
    join(patternsDir, "01-experimental-cache.md"),
    `# Experimental Cache

- **Category**: \`memory_performance\`
- **Maturity**: \`experimental_technique\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Repeated lookups are slow.

## Default Approach (And Why It Breaks)
Recompute every time.

## Repository Pattern
Cache entries in bounded LRU map.

## Verified Source Evidence
**\`src/cache.ts\` (Lines 1–3)** · Commit \`${commitSha}\`
\`\`\`ts
export function getCached(k: string): string | undefined { return undefined; }
\`\`\`

## Trade-Offs
* Uses memory.

## When to Apply
* Hot read paths.

## Anti-Triggers (Do NOT Apply When)
* Write-once paths.
`,
  );

  writeFileSync(
    join(patternsDir, "02-legacy-helper.md"),
    `# Legacy Helper

- **Category**: \`architecture\`
- **Maturity**: \`production_proven\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Legacy helper needed.

## Default Approach (And Why It Breaks)
Inline logic.

## Repository Pattern
Use legacy helper.

## Verified Source Evidence
**\`src/legacy.ts\` (Lines 1–2)** · Commit \`${commitSha}\`
\`\`\`ts
export function legacyHelper(): number { return 42; }
\`\`\`

## Trade-Offs
* Legacy coupling.

## When to Apply
* Legacy callers.

## Anti-Triggers (Do NOT Apply When)
* New modules.
`,
  );

  return report;
}

// The CLI resolves its execution config (including Codex discovery) before it
// reaches the incremental update, and exits 2 when no codex binary exists.
// Give spawned CLIs a fake codex plus a guaranteed-absent saved config so the
// tests are hermetic on machines without a real Codex install (e.g. CI).
function cliTestEnv(base: string): Record<string, string | undefined> {
  const fakeCodex = join(base, "fake-codex");
  writeFileSync(
    fakeCodex,
    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"codex-cli 0.166.0\"; exit 0; fi\nexit 1\n",
    { mode: 0o755 },
  );
  return {
    ...process.env,
    DISTILL_CODEX_PATH: fakeCodex,
    DISTILL_CONFIG_PATH: join(base, "no-saved-config.json"),
  };
}


describe("Phase 3: Incremental Repository Updates (--update)", () => {
  test("parses --update flag on repo mode", () => {
    const parsed = parseCliArgs([
      "bun",
      "distill-anything",
      "./my-repo",
      "--out",
      "./skills",
      "--name",
      "my-skill",
      "--update",
    ]);
    expect(parsed.mode).toBe("repo");
    if (parsed.mode === "repo") {
      expect(parsed.update).toBe(true);
      expect(parsed.name).toBe("my-skill");
    }
  });

  test("returns up_to_date with zero LLM calls when HEAD === lastCommitSha", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-noop-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], repoDir);

      setupSkillOutput(outDir, "my-skill", headSha);
      const budget = new BudgetLedger(1.0);

      const outcome = await runIncrementalUpdate({
        scanLlmCall: fakeInjectionScanLlm,
        source: fixtureSource,
        repoRoot: repoDir,
        analysisRoot: repoDir,
        outDir,
        skillSlug: "my-skill",
        headSha,
        modelId: "codex:default",
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(outcome.status).toBe("up_to_date");
      expect(budget.getTotalCostUsd()).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("skips LLM calls and updates lastCommitSha on docs-only delta", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-docs-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const firstSha = runGit(["rev-parse", "HEAD"], repoDir);

      setupSkillOutput(outDir, "my-skill", firstSha);

      // Docs-only commit
      writeFileSync(join(repoDir, "README.md"), "# Updated Docs\n");
      runGit(["add", "README.md"], repoDir);
      runGit(["commit", "-m", "docs: update readme"], repoDir);
      const secondSha = runGit(["rev-parse", "HEAD"], repoDir);

      const delta = computeGitDelta(repoDir, firstSha, secondSha);
      expect(delta.changedSourceFiles.length).toBe(0);

      const budget = new BudgetLedger(1.0);
      const outcome = await runIncrementalUpdate({
        scanLlmCall: fakeInjectionScanLlm,
        source: fixtureSource,
        repoRoot: repoDir,
        analysisRoot: repoDir,
        outDir,
        skillSlug: "my-skill",
        headSha: secondSha,
        modelId: "codex:default",
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(outcome.status).toBe("docs_only");
      expect(budget.getTotalCostUsd()).toBe(0);
      const updatedReport = JSON.parse(readFileSync(join(outDir, "my-skill/distill-report.json"), "utf8")) as DistillReport;
      expect(updatedReport.profile.commitSha).toBe(secondSha);
      expect(updatedReport.updateHistory?.length).toBe(1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("computeGitDelta resolves unicode, space, and newline filenames to real paths", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-nul-"));
    try {
      const repoDir = join(base, "repo");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "src/plain.ts"), "export const plain = 0;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const firstSha = runGit(["rev-parse", "HEAD"], repoDir);

      // Filenames Git C-quotes (non-ASCII) or that break newline splitting/trimming.
      writeFileSync(join(repoDir, "src/café.ts"), "export const cafeMarker = 1;\n");
      writeFileSync(join(repoDir, "src/my file.ts"), "export const spacedMarker = 2;\n");
      writeFileSync(join(repoDir, "src/line\nbreak.ts"), "export const newlineMarker = 3;\n");
      writeFileSync(join(repoDir, "src/plain.ts"), "export const plainMarker = 4;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "add special filenames"], repoDir);
      const secondSha = runGit(["rev-parse", "HEAD"], repoDir);

      const delta = computeGitDelta(repoDir, firstSha, secondSha);
      expect(delta.changedFiles.sort()).toEqual(
        ["src/café.ts", "src/line\nbreak.ts", "src/my file.ts", "src/plain.ts"].sort(),
      );
      expect(delta.changedSourceFiles.sort()).toEqual(delta.changedFiles.sort());
      // The real paths must resolve to actual patches and current source content.
      expect(delta.boundedDelta).toContain("### Diff: src/café.ts");
      expect(delta.boundedDelta).toContain("+export const cafeMarker = 1;");
      expect(delta.boundedDelta).toContain("export const spacedMarker = 2;");
      expect(delta.boundedDelta).toContain("export const newlineMarker = 3;");
      expect(delta.boundedDelta).toContain("export const plainMarker = 4;");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("promotes experimental_technique to production_proven and deprecates deleted code", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-apply-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(
        join(repoDir, "src/cache.ts"),
        `export function getCachedWithGuard(k: string): string | undefined {
  if (!k) throw new Error("empty key");
  return undefined;
}
`,
      );

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const budget = new BudgetLedger(1.0);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [
            {
              patternId: "experimental-cache",
              reason: "Added key validation guard and unit tests.",
              updatedCitation: {
                filePath: "src/cache.ts",
                startLine: 1,
                endLine: 4,
                verbatimSnippet: `export function getCachedWithGuard(k: string): string | undefined {\n  if (!k) throw new Error("empty key");\n  return undefined;\n}`,
              },
            },
          ],
          deprecations: [
            {
              patternId: "legacy-helper",
              reason: "src/legacy.ts was deleted.",
            },
          ],
          additions: [],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.promoted).toBe(1);
      expect(applied.deprecated).toBe(1);
      expect(applied.added).toBe(0);
      expect(applied.report.patternsKept).toBe(1);
      expect(applied.report.updateHistory?.length).toBe(1);
      expect(applied.report.updateHistory?.[0]?.fromSha).toBe("aaaa1111");
      expect(applied.report.updateHistory?.[0]?.toSha).toBe("bbbb2222");

      const promotedMd = readFileSync(join(outDir, "my-skill/references/patterns/01-experimental-cache.md"), "utf8");
      expect(promotedMd).toContain("`production_proven`");
      expect(promotedMd).toContain("getCachedWithGuard");
      expect(existsSync(join(outDir, "my-skill/references/patterns/02-legacy-helper.md"))).toBe(false);

      const skillMd = readFileSync(join(outDir, "my-skill/SKILL.md"), "utf8");
      expect(countTokens(skillMd)).toBeLessThanOrEqual(1200);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("preserves original anti-triggers when re-rendering promoted patterns", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-antitrigger-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");

      // Strip the trailing newline from the second pattern file: the final
      // anti-trigger section must survive with or without it.
      const legacyPath = join(outDir, "my-skill/references/patterns/02-legacy-helper.md");
      writeFileSync(legacyPath, readFileSync(legacyPath, "utf8").replace(/\n$/, ""));

      const budget = new BudgetLedger(1.0);
      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [
            { patternId: "experimental-cache", reason: "Now covered by unit tests." },
            { patternId: "legacy-helper", reason: "Still load-bearing for legacy callers." },
          ],
          deprecations: [],
          additions: [],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.promoted).toBe(2);

      // Promoted patterns are re-rendered from the parsed record, so the
      // original final-section bullets must round-trip instead of the
      // generic "Trivial scripts." fallback.
      const cacheMd = readFileSync(
        join(outDir, "my-skill/references/patterns/01-experimental-cache.md"),
        "utf8",
      );
      expect(cacheMd).toContain("* Write-once paths.");
      expect(cacheMd).not.toContain("Trivial scripts.");

      const legacyMd = readFileSync(
        join(outDir, "my-skill/references/patterns/02-legacy-helper.md"),
        "utf8",
      );
      expect(legacyMd).toContain("* New modules.");
      expect(legacyMd).not.toContain("Trivial scripts.");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("CLI --update --json emits one JSON object for an up-to-date skill", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-json-cli-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], repoDir);

      setupSkillOutput(outDir, "my-skill", headSha, { source: repoDir });

      const proc = Bun.spawnSync(
        ["bun", "run", "bin/distill-anything.ts", repoDir, "--update", "--json", "--out", outDir, "--name", "my-skill"],
        { cwd: process.cwd(), stdout: "pipe", stderr: "pipe", env: cliTestEnv(base) },
      );
      expect(proc.exitCode).toBe(0);
      const stdout = new TextDecoder().decode(proc.stdout).trim();
      expect(stdout.length).toBeGreaterThan(0);
      const parsed: unknown = JSON.parse(stdout);
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error(`Expected a JSON object on stdout, got: ${stdout}`);
      }
      const result = parsed as { status?: string; headSha?: string };
      expect(result.status).toBe("up_to_date");
      expect(result.headSha).toBe(headSha);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  test("CLI --update in human mode still prints the up-to-date message", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-human-cli-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], repoDir);

      setupSkillOutput(outDir, "my-skill", headSha, { source: repoDir });

      const proc = Bun.spawnSync(
        ["bun", "run", "bin/distill-anything.ts", repoDir, "--update", "--out", outDir, "--name", "my-skill"],
        { cwd: process.cwd(), stdout: "pipe", stderr: "pipe", env: cliTestEnv(base) },
      );
      expect(proc.exitCode).toBe(0);
      const stdout = new TextDecoder().decode(proc.stdout);
      expect(stdout).toContain(`No new commits since ${headSha.slice(0, 8)}.`);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  test("does not record docs_only or advance the baseline when the stored baseline is missing (shallow clone)", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-shallow-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const firstSha = runGit(["rev-parse", "HEAD"], repoDir);

      // Real source change in the second commit
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 2;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "feat: change source"], repoDir);
      const secondSha = runGit(["rev-parse", "HEAD"], repoDir);

      // Sanity: the same range computes fine in the full clone
      const okDelta = computeGitDelta(repoDir, firstSha, secondSha);
      expect(okDelta.deltaOk).toBe(true);
      expect(okDelta.changedSourceFiles).toEqual(["src/cache.ts"]);

      // Shallow clone: HEAD is present but the baseline commit object is pruned
      const shallowDir = join(base, "shallow");
      runGit(["clone", "--depth", "1", `file://${repoDir}`, shallowDir], base);
      expect(runGit(["rev-parse", "HEAD"], shallowDir)).toBe(secondSha);
      const probe = Bun.spawnSync(["git", "diff", "--name-only", `${firstSha}..${secondSha}`], {
        cwd: shallowDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(probe.exitCode).not.toBe(0);

      setupSkillOutput(outDir, "my-skill", firstSha);

      const delta = computeGitDelta(shallowDir, firstSha, secondSha);
      expect(delta.deltaOk).toBe(false);

      const budget = new BudgetLedger(1.0);
      const outcome = await runIncrementalUpdate({
        scanLlmCall: fakeInjectionScanLlm,
        source: fixtureSource,
        repoRoot: shallowDir,
        analysisRoot: shallowDir,
        outDir,
        skillSlug: "my-skill",
        headSha: secondSha,
        modelId: "codex:default",
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(outcome.status).toBe("fallback_to_full");
      expect(budget.getTotalCostUsd()).toBe(0);
      const storedReport = JSON.parse(
        readFileSync(join(outDir, "my-skill/distill-report.json"), "utf8"),
      ) as DistillReport;
      expect(storedReport.profile.commitSha).toBe(firstSha);
      expect(storedReport.updateHistory ?? []).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
    // Builds two repos plus a shallow clone; needs more than the default 5s test timeout.
  }, 60_000);

  test("leaves the prior skill untouched when the novelty gate fails after a deprecation decision", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-atomic-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(
        join(repoDir, "src/replacement.ts"),
        [
          "export function replacementHelper(): number {",
          "  const base = 40;",
          "  return base + 2;",
          "}",
        ].join("\n") + "\n",
      );

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const skillDir = join(outDir, "my-skill");
      const patternsDir = join(skillDir, "references", "patterns");
      const watched = [
        join(skillDir, "SKILL.md"),
        join(skillDir, "distill-report.json"),
        join(patternsDir, "01-experimental-cache.md"),
        join(patternsDir, "02-legacy-helper.md"),
      ];
      const before = watched.map((p) => readFileSync(p, "utf8"));

      // Zero budget: the novelty judge call for the grounded replacement
      // rejects with BudgetExceededError after the deprecation decision.
      const budget = new BudgetLedger(0);
      await expect(
        applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
          outSkillDir: skillDir,
          report,
          fromSha: "aaaa1111",
          toSha: "bbbb2222",
          analysisRoot: repoDir,
          decisions: {
            promotions: [],
            deprecations: [
              {
                patternId: "legacy-helper",
                reason: "Replaced by replacement-helper.",
                replacementPattern: {
                  id: "replacement-helper",
                  title: "Replacement Helper",
                  category: "architecture",
                  maturityTag: "production_proven",
                  evidenceStatus: "seen_explicit",
                  problemStatement: "Legacy helper is unmaintainable.",
                  naiveApproach: "Keep patching the legacy helper in place.",
                  repoApproach: "Delegate to the replacement helper module.",
                  tradeOffs: ["One-time migration of existing callers."],
                  whenToApply: ["When replacing a legacy helper with a maintained module."],
                  antiTriggers: ["When the legacy helper is still the only implementation."],
                  transferableRule: "Replace legacy helpers behind a single maintained module.",
                  citations: [
                    {
                      filePath: "src/replacement.ts",
                      startLine: 1,
                      endLine: 4,
                      verbatimSnippet: [
                        "export function replacementHelper(): number {",
                        "  const base = 40;",
                        "  return base + 2;",
                        "}",
                      ].join("\n"),
                    },
                  ],
                },
              },
            ],
            additions: [],
          },
          judgeModelId: "codex:default",
          budget,
          minNovelty: 4,
          skipNovelty: false,
        }),
      ).rejects.toThrow(BudgetExceededError);

      // The failed update must not have mutated the last consistent skill:
      // the deprecated pattern file, its sibling, the index, and the report
      // are all byte-identical to before the attempt.
      watched.forEach((p, i) => {
        expect(existsSync(p)).toBe(true);
        expect(readFileSync(p, "utf8")).toBe(before[i]!);
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("rejects a promotion whose updated citation points to a missing file and keeps the prior pattern", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-promo-missing-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(
        join(repoDir, "src/cache.ts"),
        `export function getCachedWithGuard(k: string): string | undefined {
  if (!k) throw new Error("empty key");
  return undefined;
}
`,
      );

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const budget = new BudgetLedger(1.0);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [
            {
              patternId: "experimental-cache",
              reason: "Claims new guarded implementation.",
              updatedCitation: {
                filePath: "src/nonexistent-cache.ts",
                startLine: 1,
                endLine: 4,
                verbatimSnippet: `export function fabricatedCache(k: string): string {\n  return "invented evidence that is not on disk";\n}`,
              },
            },
          ],
          deprecations: [],
          additions: [],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.promoted).toBe(0);
      expect(applied.report.patternsKept).toBe(2);

      const keptMd = readFileSync(join(outDir, "my-skill/references/patterns/01-experimental-cache.md"), "utf8");
      expect(keptMd).toContain("`experimental_technique`");
      expect(keptMd).toContain("export function getCached(k: string)");
      expect(keptMd).not.toContain("nonexistent-cache");
      expect(keptMd).not.toContain("fabricatedCache");

      const dropped = applied.report.patternsDropped.filter((d) => d.patternId === "experimental-cache");
      expect(dropped.length).toBe(1);
      expect(dropped[0]?.stage).toBe("grounder");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("rejects a promotion whose updated citation snippet does not match disk content", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-promo-mismatch-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(
        join(repoDir, "src/cache.ts"),
        `export function getCachedWithGuard(k: string): string | undefined {
  if (!k) throw new Error("empty key");
  return undefined;
}
`,
      );

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const budget = new BudgetLedger(1.0);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [
            {
              patternId: "experimental-cache",
              reason: "Claims new guarded implementation.",
              updatedCitation: {
                filePath: "src/cache.ts",
                startLine: 1,
                endLine: 4,
                verbatimSnippet: `export function totallyDifferent(k: string): string {\n  const value = computeSomethingUnrelated(k);\n  return value.toUpperCase();\n}`,
              },
            },
          ],
          deprecations: [],
          additions: [],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.promoted).toBe(0);
      const keptMd = readFileSync(join(outDir, "my-skill/references/patterns/01-experimental-cache.md"), "utf8");
      expect(keptMd).toContain("`experimental_technique`");
      expect(keptMd).not.toContain("totallyDifferent");
      expect(
        applied.report.patternsDropped.some((d) => d.patternId === "experimental-cache" && d.stage === "grounder"),
      ).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("records a grounding-rejected addition in the persisted report", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-ground-drop-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const budget = new BudgetLedger(1.0);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [],
          deprecations: [],
          additions: [
            makeCandidate("rejected-addition", {
              filePath: "src/does-not-exist.ts",
              startLine: 1,
              endLine: 2,
              verbatimSnippet: "export function missing(): void { /* never on disk */ }",
            }),
          ],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.added).toBe(0);
      expect(applied.report.totalCandidatesExtracted).toBe(3);
      expect(applied.report.groundingFailures).toBe(1);
      expect(applied.report.patternsDropped.length).toBe(1);
      const drop = applied.report.patternsDropped[0];
      expect(drop?.patternId).toBe("rejected-addition");
      expect(drop?.stage).toBe("grounder");
      expect(drop?.reason).toContain("File not found: src/does-not-exist.ts");

      const persisted = JSON.parse(
        readFileSync(join(outDir, "my-skill/distill-report.json"), "utf8"),
      ) as DistillReport;
      expect(persisted.groundingFailures).toBe(1);
      expect(persisted.totalCandidatesExtracted).toBe(3);
      expect(persisted.patternsDropped.length).toBe(1);
      expect(persisted.patternsDropped[0]?.patternId).toBe("rejected-addition");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("records a grounding-rejected replacement candidate in the report", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-repl-drop-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const budget = new BudgetLedger(1.0);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [],
          deprecations: [
            {
              patternId: "legacy-helper",
              reason: "src/legacy.ts was deleted.",
              replacementPattern: makeCandidate("rejected-replacement", {
                filePath: "src/also-missing.ts",
                startLine: 1,
                endLine: 2,
                verbatimSnippet: "export function gone(): void { /* never on disk */ }",
              }),
            },
          ],
          additions: [],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.deprecated).toBe(1);
      expect(applied.added).toBe(0);
      expect(applied.report.totalCandidatesExtracted).toBe(3);
      expect(applied.report.groundingFailures).toBe(1);
      expect(applied.report.patternsDropped.length).toBe(1);
      expect(applied.report.patternsDropped[0]?.patternId).toBe("rejected-replacement");
      expect(applied.report.patternsDropped[0]?.stage).toBe("grounder");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("accepted addition keeps report totals consistent with no drops", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-accept-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      const cacheSource = `export function getCachedWithGuard(k: string): string | undefined {
  if (!k) throw new Error("empty key");
  return undefined;
}
`;
      writeFileSync(join(repoDir, "src/cache.ts"), cacheSource);

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const budget = new BudgetLedger(1.0);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [],
          deprecations: [],
          additions: [
            makeCandidate("accepted-addition", {
              filePath: "src/cache.ts",
              startLine: 1,
              endLine: 4,
              verbatimSnippet: cacheSource.trimEnd(),
            }),
          ],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.added).toBe(1);
      expect(applied.report.patternsKept).toBe(3);
      expect(applied.report.totalCandidatesExtracted).toBe(3);
      expect(applied.report.groundingFailures).toBe(0);
      expect(applied.report.patternsDropped.length).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("rejects baseline reuse when the analysis subpath changed at the same commit", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-scope-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "packages/a/src"), { recursive: true });
      mkdirSync(join(repoDir, "packages/b/src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "packages/a/src/index.ts"), "export const a = 1;\n");
      writeFileSync(join(repoDir, "packages/b/src/index.ts"), "export const b = 2;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], repoDir);

      // Prior distillation covered packages/a only, at this exact commit.
      setupSkillOutput(outDir, "my-skill", headSha, { source: repoDir, subpath: "packages/a" });
      const budget = new BudgetLedger(1.0);

      const outcome = await runIncrementalUpdate({
        scanLlmCall: fakeInjectionScanLlm,
        repoRoot: repoDir,
        analysisRoot: join(repoDir, "packages/b"),
        outDir,
        skillSlug: "my-skill",
        headSha,
        source: repoDir,
        modelId: "codex:default",
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(outcome.status).toBe("baseline_mismatch");
      expect(budget.getTotalCostUsd()).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("rejects baseline reuse when the source repository identity differs at the same commit", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-source-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], repoDir);

      setupSkillOutput(outDir, "my-skill", headSha, {
        source: "https://example-token@github.com/example/repo-a",
      });
      const reportPath = join(outDir, "my-skill", "distill-report.json");
      const before = readFileSync(reportPath, "utf8");
      const budget = new BudgetLedger(1.0);

      const outcome = await runIncrementalUpdate({
        scanLlmCall: fakeInjectionScanLlm,
        repoRoot: repoDir,
        analysisRoot: repoDir,
        outDir,
        skillSlug: "my-skill",
        headSha,
        source: "https://github.com/example/repo-b",
        modelId: "codex:default",
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(outcome.status).toBe("baseline_mismatch");
      if (outcome.status === "baseline_mismatch") expect(outcome.reason).not.toContain("example-token");
      expect(readFileSync(reportPath, "utf8")).toBe(before);
      expect(budget.getTotalCostUsd()).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("treats equivalent source spellings (.git suffix) as the same identity", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-canon-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      runGit(["init"], repoDir);
      runGit(["config", "user.email", "test@example.com"], repoDir);
      runGit(["config", "user.name", "Test"], repoDir);
      writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "init"], repoDir);
      const headSha = runGit(["rev-parse", "HEAD"], repoDir);

      setupSkillOutput(outDir, "my-skill", headSha, {
        source: "https://github.com/example/repo-a.git",
        subpath: ".",
      });
      const budget = new BudgetLedger(1.0);

      const outcome = await runIncrementalUpdate({
        scanLlmCall: fakeInjectionScanLlm,
        repoRoot: repoDir,
        analysisRoot: repoDir,
        outDir,
        skillSlug: "my-skill",
        headSha,
        source: "https://github.com/example/repo-a",
        modelId: "codex:default",
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(outcome.status).toBe("up_to_date");
      expect(budget.getTotalCostUsd()).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("semantic config and manifests count as source changes", () => {
  test("classifies manifests and compiler configs as source, lockfiles/docs as non-source", () => {
    expect(isNonSourceDeltaFile("package.json")).toBe(false);
    expect(isNonSourceDeltaFile("tsconfig.json")).toBe(false);
    expect(isNonSourceDeltaFile("tsconfig.build.json")).toBe(false);
    expect(isNonSourceDeltaFile("packages/app/tsconfig.json")).toBe(false);
    expect(isNonSourceDeltaFile("package-lock.json")).toBe(true);
    expect(isNonSourceDeltaFile("bun.lock")).toBe(true);
    expect(isNonSourceDeltaFile("README.md")).toBe(true);
  });

  function initRepo(base: string): string {
    const repoDir = join(base, "repo");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    runGit(["init"], repoDir);
    runGit(["config", "user.email", "test@example.com"], repoDir);
    runGit(["config", "user.name", "Test"], repoDir);
    writeFileSync(join(repoDir, "src/cache.ts"), "export const x = 1;\n");
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }, null, 2));
    writeFileSync(join(repoDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }, null, 2));
    runGit(["add", "."], repoDir);
    runGit(["commit", "-m", "init"], repoDir);
    return repoDir;
  }

  function commitChange(repoDir: string, relPath: string, content: string): string {
    writeFileSync(join(repoDir, relPath), content);
    runGit(["add", relPath], repoDir);
    runGit(["commit", "-m", `change ${relPath}`], repoDir);
    return runGit(["rev-parse", "HEAD"], repoDir);
  }

  test("package.json-only change produces a source delta", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-pkg-"));
    try {
      const repoDir = initRepo(base);
      const firstSha = runGit(["rev-parse", "HEAD"], repoDir);
      const secondSha = commitChange(
        repoDir,
        "package.json",
        JSON.stringify({ name: "fixture", version: "1.0.0", dependencies: { zod: "^3.25.0" } }, null, 2),
      );
      const delta = computeGitDelta(repoDir, firstSha, secondSha);
      expect(delta.changedSourceFiles).toEqual(["package.json"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("tsconfig.json-only change produces a source delta", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-tsconfig-"));
    try {
      const repoDir = initRepo(base);
      const firstSha = runGit(["rev-parse", "HEAD"], repoDir);
      const secondSha = commitChange(
        repoDir,
        "tsconfig.json",
        JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true } }, null, 2),
      );
      const delta = computeGitDelta(repoDir, firstSha, secondSha);
      expect(delta.changedSourceFiles).toEqual(["tsconfig.json"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("lockfile-only change still takes the zero-call docs_only fast path", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-lock-"));
    try {
      const repoDir = initRepo(base);
      const outDir = join(base, "out");
      const firstSha = runGit(["rev-parse", "HEAD"], repoDir);
      setupSkillOutput(outDir, "my-skill", firstSha);
      const secondSha = commitChange(repoDir, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }, null, 2));

      const budget = new BudgetLedger(1.0);
      const outcome = await runIncrementalUpdate({
        scanLlmCall: fakeInjectionScanLlm,
        source: fixtureSource,
        repoRoot: repoDir,
        analysisRoot: repoDir,
        outDir,
        skillSlug: "my-skill",
        headSha: secondSha,
        modelId: "codex:default",
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(outcome.status).toBe("docs_only");
      expect(budget.getTotalCostUsd()).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("incremental decision validation (issue #80)", () => {
  function snapshotSkillDir(skillDir: string): Map<string, string> {
    const snap = new Map<string, string>();
    snap.set("SKILL.md", readFileSync(join(skillDir, "SKILL.md"), "utf8"));
    snap.set("distill-report.json", readFileSync(join(skillDir, "distill-report.json"), "utf8"));
    const patternsDir = join(skillDir, "references", "patterns");
    for (const name of readdirSync(patternsDir).sort()) {
      snap.set(`references/patterns/${name}`, readFileSync(join(patternsDir, name), "utf8"));
    }
    return snap;
  }

  function expectSkillDirUnchanged(skillDir: string, snap: Map<string, string>): void {
    const patternsDir = join(skillDir, "references", "patterns");
    const expectedPatternFiles = [...snap.keys()]
      .filter((k) => k.startsWith("references/patterns/"))
      .map((k) => k.slice("references/patterns/".length));
    expect(readdirSync(patternsDir).sort()).toEqual(expectedPatternFiles);
    for (const [rel, content] of snap) {
      expect(readFileSync(join(skillDir, rel), "utf8")).toBe(content);
    }
    const report = JSON.parse(readFileSync(join(skillDir, "distill-report.json"), "utf8")) as DistillReport;
    expect(report.profile.commitSha).toBe("aaaa1111");
    expect(report.updateHistory ?? []).toEqual([]);
  }

  async function expectRejected(decisions: IncrementalUpdateOutput, messagePattern: RegExp): Promise<void> {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-invalid-"));
    try {
      const outDir = join(base, "out");
      const skillDir = join(outDir, "my-skill");
      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const snap = snapshotSkillDir(skillDir);
      const budget = new BudgetLedger(1.0);

      await expect(
        applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
          outSkillDir: skillDir,
          report,
          fromSha: "aaaa1111",
          toSha: "bbbb2222",
          analysisRoot: base,
          decisions,
          judgeModelId: "codex:default",
          budget,
          minNovelty: 4,
          skipNovelty: true,
        }),
      ).rejects.toThrow(messagePattern);

      expectSkillDirUnchanged(skillDir, snap);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  test("rejects a promotion targeting an unknown pattern id", async () => {
    await expectRejected(
      {
        promotions: [{ patternId: "missing", reason: "Model hallucinated this id." }],
        deprecations: [],
        additions: [],
      },
      /unknown pattern "missing"/,
    );
  });

  test("rejects a deprecation targeting an unknown pattern id", async () => {
    await expectRejected(
      {
        promotions: [],
        deprecations: [{ patternId: "missing", reason: "Model hallucinated this id." }],
        additions: [],
      },
      /unknown pattern "missing"/,
    );
  });

  test("rejects duplicated promotion decisions for the same pattern", async () => {
    await expectRejected(
      {
        promotions: [
          { patternId: "experimental-cache", reason: "First decision." },
          { patternId: "experimental-cache", reason: "Duplicate decision." },
        ],
        deprecations: [],
        additions: [],
      },
      /duplicate promotion decision for pattern "experimental-cache"/,
    );
  });

  test("rejects duplicated deprecation decisions for the same pattern", async () => {
    await expectRejected(
      {
        promotions: [],
        deprecations: [
          { patternId: "legacy-helper", reason: "First decision." },
          { patternId: "legacy-helper", reason: "Duplicate decision." },
        ],
        additions: [],
      },
      /duplicate deprecation decision for pattern "legacy-helper"/,
    );
  });

  test("rejects a pattern that is both promoted and deprecated", async () => {
    await expectRejected(
      {
        promotions: [{ patternId: "experimental-cache", reason: "Promote it." }],
        deprecations: [{ patternId: "experimental-cache", reason: "Deprecate it." }],
        additions: [],
      },
      /both promoted and deprecated/,
    );
  });
});

describe("corrupted prior report recovery", () => {
  function baseParams(base: string, outDir: string, headSha: string) {
    return {
      repoRoot: base,
      analysisRoot: base,
      outDir,
      skillSlug: "my-skill",
      headSha,
      source: fixtureSource,
      modelId: "codex:default",
      judgeModelId: "codex:default",
      budget: new BudgetLedger(1.0),
      minNovelty: 4,
      skipNovelty: true,
    };
  }

  test("truncated report JSON falls back to full instead of throwing", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-corrupt-"));
    try {
      const outDir = join(base, "out");
      const skillDir = join(outDir, "my-skill");
      mkdirSync(skillDir, { recursive: true });
      // Interrupted write: only an opening brace survived.
      writeFileSync(join(skillDir, "distill-report.json"), "{");

      const outcome = await runIncrementalUpdate(baseParams(base, outDir, "abc123"));

      expect(outcome.status).toBe("fallback_to_full");
      if (outcome.status === "fallback_to_full") {
        expect(outcome.reason).toContain("JSON");
      }
      // No output mutation before the recovery decision.
      expect(readFileSync(join(skillDir, "distill-report.json"), "utf8")).toBe("{");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("report read failures are not classified as malformed JSON", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-io-"));
    try {
      const outDir = join(base, "out");
      const reportPath = join(outDir, "my-skill", "distill-report.json");
      mkdirSync(reportPath, { recursive: true });
      await expect(runIncrementalUpdate(baseParams(base, outDir, "abc123"))).rejects.toThrow();
      expect(existsSync(reportPath)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("schema-invalid report JSON follows the same fallback path", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-invalid-"));
    try {
      const outDir = join(base, "out");
      const skillDir = join(outDir, "my-skill");
      mkdirSync(skillDir, { recursive: true });
      // Parseable JSON, but not a valid DistillReport.
      writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify({ version: 42 }));

      const outcome = await runIncrementalUpdate(baseParams(base, outDir, "abc123"));

      expect(outcome.status).toBe("fallback_to_full");
      expect(readFileSync(join(skillDir, "distill-report.json"), "utf8")).toBe(
        JSON.stringify({ version: 42 }),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("valid report control fixture is unaffected", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-valid-"));
    try {
      const outDir = join(base, "out");
      const repoDir = join(base, "repo");
      mkdirSync(repoDir);
      runGit(["init"], repoDir);
      runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init"], repoDir);
      const head = runGit(["rev-parse", "HEAD"], repoDir);
      setupSkillOutput(outDir, "my-skill", head);

      const outcome = await runIncrementalUpdate(baseParams(repoDir, outDir, head));

      expect(outcome.status).toBe("up_to_date");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});


describe("incremental parser rejects malformed existing pattern evidence", () => {
  const MALFORMED_VARIANTS: Array<{ name: string; markdown: string }> = [
    {
      name: "missing evidence section",
      markdown: `# Experimental Cache

- **Category**: \`memory_performance\`
- **Maturity**: \`experimental_technique\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Repeated lookups are slow.

## Default Approach (And Why It Breaks)
Recompute every time.

## Repository Pattern
Cache entries in bounded LRU map.

## Trade-Offs
* Uses memory.

## When to Apply
* Hot read paths.

## Anti-Triggers (Do NOT Apply When)
* Write-once paths.
`,
    },
    {
      name: "malformed citation snippet",
      markdown: `# Experimental Cache

- **Category**: \`memory_performance\`
- **Maturity**: \`experimental_technique\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Repeated lookups are slow.

## Default Approach (And Why It Breaks)
Recompute every time.

## Repository Pattern
Cache entries in bounded LRU map.

## Verified Source Evidence
**\`src/cache.ts\` (Lines 1–3)**
\`\`\`ts
x
\`\`\`

## Trade-Offs
* Uses memory.

## When to Apply
* Hot read paths.

## Anti-Triggers (Do NOT Apply When)
* Write-once paths.
`,
    },
  ];

  for (const variant of MALFORMED_VARIANTS) {
    test(`rejects ${variant.name} with diagnostics and writes nothing`, async () => {
      const base = mkdtempSync(join(tmpdir(), "distill-inc-malformed-"));
      try {
        const outDir = join(base, "out");
        const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
        const skillDir = join(outDir, "my-skill");
        const patternsDir = join(skillDir, "references", "patterns");
        writeFileSync(join(patternsDir, "01-experimental-cache.md"), variant.markdown);

        const before = {
          broken: readFileSync(join(patternsDir, "01-experimental-cache.md"), "utf8"),
          legacy: readFileSync(join(patternsDir, "02-legacy-helper.md"), "utf8"),
          skill: readFileSync(join(skillDir, "SKILL.md"), "utf8"),
          report: readFileSync(join(skillDir, "distill-report.json"), "utf8"),
        };

        let caught: Error | null = null;
        try {
          await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
            outSkillDir: skillDir,
            report,
            fromSha: "aaaa1111",
            toSha: "bbbb2222",
            analysisRoot: base,
            decisions: { promotions: [], deprecations: [], additions: [] },
            judgeModelId: "codex:default",
            budget: new BudgetLedger(1.0),
            minNovelty: 4,
            skipNovelty: true,
          });
        } catch (err) {
          caught = err instanceof Error ? err : new Error(String(err));
        }

        expect(caught).not.toBeNull();
        expect(caught!.message).toContain("01-experimental-cache.md");
        // No writes on failure: every pre-existing artifact is byte-identical.
        expect(readFileSync(join(patternsDir, "01-experimental-cache.md"), "utf8")).toBe(before.broken);
        expect(readFileSync(join(patternsDir, "02-legacy-helper.md"), "utf8")).toBe(before.legacy);
        expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe(before.skill);
        expect(readFileSync(join(skillDir, "distill-report.json"), "utf8")).toBe(before.report);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  }

  test("valid legacy evidence retains its real citation and no placeholder is synthesized", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-legacy-"));
    try {
      const outDir = join(base, "out");
      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      const skillDir = join(outDir, "my-skill");
      const patternsDir = join(skillDir, "references", "patterns");

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: skillDir,
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: base,
        decisions: { promotions: [], deprecations: [], additions: [] },
        judgeModelId: "codex:default",
        budget: new BudgetLedger(1.0),
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.report.patternsKept).toBe(2);
      const cacheMd = readFileSync(join(patternsDir, "01-experimental-cache.md"), "utf8");
      const legacyMd = readFileSync(join(patternsDir, "02-legacy-helper.md"), "utf8");
      expect(cacheMd).toContain("`src/cache.ts`");
      expect(legacyMd).toContain("`src/legacy.ts`");
      expect(cacheMd).not.toContain("src/index.ts");
      expect(legacyMd).not.toContain("src/index.ts");
      expect(cacheMd).not.toContain("placeholder");
      expect(legacyMd).not.toContain("placeholder");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});


const PRIOR_OPERATING_CONTEXT =
  "Must fit into 32 MB of memory; Prefer deterministic allocation behavior";
const PRIOR_CACHE_RULE = "Bound every cache by total bytes, never by entry count alone.";
const PRIOR_LEGACY_RULE = "Route all legacy access through the single audited helper entry point.";

/** Overwrites the minimal SKILL.md fixture with a realistic rendered index carrying verified metadata. */
function writePriorSkillIndex(skillDir: string, slug: string): void {
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---
name: ${slug}
description: Engineering playbook distilled from ${slug} (typescript, hybrid). Use when designing or reviewing architecture, memory_performance where Must fit into 32 MB of memory.
---

# ${slug} Engineering Playbook

- **Source**: local repository
- **Maturity**: \`hybrid\`
- **Operating Context**: ${PRIOR_OPERATING_CONTEXT}

## Pattern Decision Table
Load a pattern file from \`references/patterns/\` ONLY when the trigger condition matches your current task AND no anti-trigger applies.

| Pattern | Category | Load When (Trigger) | Skip When (Anti-Trigger) | Reference |
| :--- | :--- | :--- | :--- | :--- |
| Experimental Cache | \`memory_performance\` | Hot read paths. | Write-once paths. | [\`01-experimental-cache.md\`](references/patterns/01-experimental-cache.md) |
| Legacy Helper | \`architecture\` | Legacy callers. | New modules. | [\`02-legacy-helper.md\`](references/patterns/02-legacy-helper.md) |

## Quick Transferable Rules
- **Experimental Cache**: ${PRIOR_CACHE_RULE}
- **Legacy Helper**: ${PRIOR_LEGACY_RULE}
`,
  );
}

const RETRY_SOURCE = `export async function retryWithBackoff<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
`;

describe("incremental rebuild preserves verified metadata (issue #71)", () => {
  test("unrelated addition leaves operating context and transferable rules byte-equivalent", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-preserve-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "src/retry.ts"), RETRY_SOURCE);

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      writePriorSkillIndex(join(outDir, "my-skill"), "my-skill");
      const budget = new BudgetLedger(1.0);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [],
          deprecations: [],
          additions: [
            {
              id: "retry-with-backoff",
              title: "Retry With Backoff",
              category: "error_resilience",
              maturityTag: "production_proven",
              evidenceStatus: "seen_explicit",
              problemStatement:
                "Transient downstream failures abort operations that would succeed on a subsequent attempt.",
              naiveApproach:
                "Call the downstream once and let any failure propagate to the caller immediately without retrying.",
              repoApproach:
                "Wrap the call in a bounded retry loop that captures the last error, retries up to a fixed attempt budget, and only throws after every attempt has failed.",
              tradeOffs: ["Adds latency on the failure path.", "Can amplify load on a struggling downstream."],
              whenToApply: ["Calling flaky network downstreams."],
              antiTriggers: ["Non-idempotent operations without keys.", "Interactive latency-sensitive paths."],
              transferableRule: "Retry only idempotent calls, with a bounded attempt budget and backoff.",
              citations: [
                {
                  filePath: "src/retry.ts",
                  startLine: 1,
                  endLine: 4,
                  verbatimSnippet:
                    "export async function retryWithBackoff<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {\n  let lastError: unknown;\n  for (let i = 0; i < attempts; i++) {\n    try {",
                },
              ],
            },
          ],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.added).toBe(1);
      expect(applied.report.patternsKept).toBe(3);

      const skillMd = readFileSync(join(outDir, "my-skill/SKILL.md"), "utf8");
      // Verified operating constraints survive verbatim; provenance stays in the report history.
      expect(skillMd).toContain(`- **Operating Context**: ${PRIOR_OPERATING_CONTEXT}`);
      expect(skillMd).not.toContain("Incremental update aaaa1111..bbbb2222");
      // Original transferable rules survive verbatim instead of being reconstructed from the approach prose.
      expect(skillMd).toContain(`- **Experimental Cache**: ${PRIOR_CACHE_RULE}`);
      expect(skillMd).toContain(`- **Legacy Helper**: ${PRIOR_LEGACY_RULE}`);
      expect(skillMd).not.toContain("- **Experimental Cache**: Cache entries in bounded LRU map.");
      // Report stays consistent with the written index, and the token cap still holds.
      expect(applied.report.skillIndexTokens).toBe(countTokens(skillMd));
      expect(countTokens(skillMd)).toBeLessThanOrEqual(1200);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("an explicitly superseding replacement rule is updated while context is preserved", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-supersede-"));
    try {
      const repoDir = join(base, "repo");
      const outDir = join(base, "out");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "src/legacy.ts"), "export function legacyHelper(): number { return 42; }\n");

      const report = setupSkillOutput(outDir, "my-skill", "aaaa1111");
      writePriorSkillIndex(join(outDir, "my-skill"), "my-skill");
      const budget = new BudgetLedger(1.0);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: join(outDir, "my-skill"),
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [],
          deprecations: [
            {
              patternId: "legacy-helper",
              reason: "Replaced by the audited adapter.",
              replacementPattern: {
                id: "audited-legacy-adapter",
                title: "Audited Legacy Adapter",
                category: "architecture",
                maturityTag: "production_proven",
                evidenceStatus: "seen_explicit",
                problemStatement:
                  "Direct legacy helper calls bypass auditing and make behavior impossible to trace centrally.",
                naiveApproach:
                  "Import the legacy helper directly at every call site and rely on reviewers to catch misuse patterns.",
                repoApproach:
                  "Route every legacy call through a single audited adapter that delegates to the legacy helper, so all access is logged and can be tightened in one place.",
                tradeOffs: ["Adds one indirection layer per call.", "Adapter becomes a central change point."],
                whenToApply: ["Calling audited legacy modules."],
                antiTriggers: ["Brand-new modules with no legacy.", "Hot paths allergic to indirection."],
                transferableRule: "Wrap every legacy call in the audited adapter before use.",
                citations: [
                  {
                    filePath: "src/legacy.ts",
                    startLine: 1,
                    endLine: 1,
                    verbatimSnippet: "export function legacyHelper(): number { return 42; }",
                  },
                ],
              },
            },
          ],
          additions: [],
        },
        judgeModelId: "codex:default",
        budget,
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.deprecated).toBe(1);
      expect(applied.added).toBe(1);

      const skillMd = readFileSync(join(outDir, "my-skill/SKILL.md"), "utf8");
      expect(skillMd).toContain("- **Audited Legacy Adapter**: Wrap every legacy call in the audited adapter before use.");
      expect(skillMd).not.toContain(PRIOR_LEGACY_RULE);
      expect(skillMd).toContain(`- **Operating Context**: ${PRIOR_OPERATING_CONTEXT}`);
      expect(skillMd).toContain(`- **Experimental Cache**: ${PRIOR_CACHE_RULE}`);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

test("uses report rules by ID even when the old decision index omitted quick rules", async () => {
  const base = mkdtempSync(join(tmpdir(), "distill-inc-report-metadata-"));
  try {
    const report = setupSkillOutput(base, "my-skill", "aaaa1111");
    report.operatingConstraints = ["Keep ordering; consume one message at a time"];
    report.transferableRules = [{ patternId: "experimental-cache", rule: PRIOR_CACHE_RULE }];
    const skillDir = join(base, "my-skill");
    const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
      outSkillDir: skillDir,
      report,
      fromSha: "aaaa1111",
      toSha: "bbbb2222",
      analysisRoot: base,
      decisions: { promotions: [], deprecations: [], additions: [] },
      judgeModelId: "unused",
      budget: new BudgetLedger(1),
      minNovelty: 4,
      skipNovelty: true,
    });
    const index = readFileSync(join(skillDir, "SKILL.md"), "utf8");
    expect(index).toContain(PRIOR_CACHE_RULE);
    expect(applied.report.operatingConstraints).toEqual(report.operatingConstraints);
    expect(applied.report.transferableRules).toContainEqual(report.transferableRules[0]!);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
