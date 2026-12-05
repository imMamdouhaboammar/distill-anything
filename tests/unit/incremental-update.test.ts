import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import { parseCliArgs } from "../../src/cli/args";
import { countTokens } from "../../src/core/tokens";
import {
  applyIncrementalDecisions,
  computeGitDelta,
  runIncrementalUpdate,
} from "../../src/stages/update/incremental";
import type { DistillReport } from "../../src/schemas/report";

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function setupSkillOutput(outDir: string, slug: string, commitSha: string): DistillReport {
  const skillDir = join(outDir, slug);
  const patternsDir = join(skillDir, "references", "patterns");
  mkdirSync(patternsDir, { recursive: true });

  const report: DistillReport = {
    version: "1.0",
    tool: "distill-anything",
    provider: "codex",
    profile: {
      source: "local",
      repoName: slug,
      skillSlug: slug,
      commitSha,
      subpath: ".",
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
