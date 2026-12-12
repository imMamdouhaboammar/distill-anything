import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import { Reporter } from "../../src/cli/reporter";
import { VerifiedPatternSchema, type VerifiedPattern } from "../../src/schemas/novelty";
import type { CandidatePattern } from "../../src/schemas/pattern";
import type { DistillReport } from "../../src/schemas/report";
import { renderPatternFile } from "../../src/stages/05-compiler/render-pattern";
import { loadDistilledSkills } from "../../src/stages/06-merge/synthesize";
import { applyIncrementalDecisions } from "../../src/stages/update/incremental";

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


const SKIPPED_AUDIT_LINE = "- **Novelty Audit**: `not evaluated` (novelty gate skipped via --skip-novelty)";
const SCORED_AUDIT_LINE = "- **Novelty Audit**: `4/5` (Transferability: `4/5`)";

function makeCandidate(id: string): CandidatePattern {
  return {
    id,
    title: `Guarded Cache Pattern ${id}`,
    category: "memory_performance",
    maturityTag: "production_proven",
    evidenceStatus: "seen_explicit",
    problemStatement: "Repeated uncached lookups waste CPU on hot read paths in the service.",
    naiveApproach: "Recompute the value on every request, which breaks down once traffic grows.",
    repoApproach:
      "Cache entries in a bounded map keyed by request id, validating keys before lookup so stale or empty keys never poison the cache.",
    tradeOffs: ["Uses additional memory for cached entries.", "Requires explicit invalidation on writes."],
    whenToApply: ["Hot read paths with repeated identical lookups."],
    antiTriggers: ["Write-once data that is never re-read.", "One-off scripts with no repeated lookups."],
    citations: [
      {
        filePath: "src/guarded.ts",
        startLine: 1,
        endLine: 3,
        verbatimSnippet:
          "export function getGuarded(k: string): string | undefined {\n  if (!k) throw new Error(\"empty key\");\n  return undefined;\n}",
      },
    ],
    transferableRule: "Validate cache keys before lookup and bound the cache size on hot paths.",
  };
}

function makeVerifiedPattern(audit: VerifiedPattern["audit"]): VerifiedPattern {
  return {
    pattern: makeCandidate("guarded-cache"),
    groundingVerified: true,
    blindBaselineSummary: "Baseline recomputes on every call.",
    audit,
  };
}

function makeReport(skillDir: string, slug: string): DistillReport {
  return {
    version: "1.0",
    tool: "distill-anything",
    provider: "codex",
    profile: {
      source: "local",
      repoName: slug,
      skillSlug: slug,
      commitSha: "aaaa1111",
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
    totalCandidatesExtracted: 1,
    groundingFailures: 0,
    patternsKept: 1,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0.01,
    skillIndexTokens: 200,
  };
}

function patternMarkdown(title: string, auditLine: string, maturity = "production_proven"): string {
  return `# ${title}

- **Category**: \`memory_performance\`
- **Maturity**: \`${maturity}\`
- **Evidence**: \`seen_explicit\`
${auditLine}

## Problem
Repeated lookups are slow.

## Default Approach (And Why It Breaks)
Recompute every time.

## Repository Pattern
Cache entries in a bounded map after validating keys.

## Verified Source Evidence
**\`src/guarded.ts\` (Lines 1–3)** · Commit \`aaaa1111\`
\`\`\`ts
export function getGuarded(k: string): string | undefined {
  if (!k) throw new Error("empty key");
  return undefined;
}
\`\`\`

## Trade-Offs
* Uses memory for cached entries.

## When to Apply
* Hot read paths.

## Anti-Triggers (Do NOT Apply When)
* Write-once paths.
`;
}

function setupSkillDir(base: string, slug: string, files: Record<string, string>): { skillDir: string; report: DistillReport } {
  const skillDir = join(base, slug);
  const patternsDir = join(skillDir, "references", "patterns");
  mkdirSync(patternsDir, { recursive: true });
  const report = makeReport(skillDir, slug);
  writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${slug}\ndescription: test\n---\n# ${slug}\n`);
  for (const [name, md] of Object.entries(files)) {
    writeFileSync(join(patternsDir, name), md);
  }
  return { skillDir, report };
}

const GUARDED_SOURCE = `export function getGuarded(k: string): string | undefined {
  if (!k) throw new Error("empty key");
  return undefined;
}
`;

describe("skipped novelty audits are explicit, never fabricated scores", () => {
  test("renderPatternFile renders 'not evaluated' for a skipped audit and keeps numeric scores for a judged one", () => {
    const skipped = makeVerifiedPattern({
      status: "skipped",
      reasoning: "Novelty gate bypassed via --skip-novelty.",
    });
    const { markdown: skippedMd } = renderPatternFile(skipped, "typescript");
    expect(skippedMd).toContain("**Novelty Audit**: `not evaluated`");
    expect(skippedMd).not.toMatch(/\*\*Novelty Audit\*\*:[^\n]*`\d+\/5`/);
    expect(skippedMd).not.toContain("Transferability:");

    const judged = makeVerifiedPattern({
      status: "evaluated",
      noveltyScore: 5,
      transferabilityScore: 4,
      antiTriggerQuality: "strict",
      verdict: "keep",
      reasoning: "Distinct mechanism the baseline missed entirely.",
    });
    const { markdown: judgedMd } = renderPatternFile(judged, "typescript");
    expect(judgedMd).toContain("**Novelty Audit**: `5/5` (Transferability: `4/5`)");

    const parsed = VerifiedPatternSchema.parse(skipped);
    expect(parsed.audit.status).toBe("skipped");
    expect("noveltyScore" in parsed.audit).toBe(false);
  });

  test("incremental additions under --skip-novelty render 'not evaluated' and the report records the skip", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-skip-add-"));
    try {
      const repoDir = join(base, "repo");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "src/guarded.ts"), GUARDED_SOURCE);

      const { skillDir, report } = setupSkillDir(base, "my-skill", {
        "01-existing.md": patternMarkdown("Existing Pattern", SCORED_AUDIT_LINE),
      });

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: skillDir,
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: { promotions: [], deprecations: [], additions: [makeCandidate("guarded-cache")] },
        judgeModelId: "codex:default",
        budget: new BudgetLedger(1.0),
        minNovelty: 4,
        skipNovelty: true,
      });

      expect(applied.added).toBe(1);
      const addedMd = readFileSync(join(skillDir, "references/patterns/02-guarded-cache.md"), "utf8");
      expect(addedMd).toContain("**Novelty Audit**: `not evaluated`");
      expect(addedMd).not.toMatch(/\*\*Novelty Audit\*\*:[^\n]*`\d+\/5`/);
      expect(applied.report.noveltyGateSkipped).toBe(true);

      const savedReport = JSON.parse(readFileSync(join(skillDir, "distill-report.json"), "utf8")) as DistillReport;
      expect(savedReport.noveltyGateSkipped).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("incremental promotion preserves a skipped audit state instead of inventing scores", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-skip-promo-"));
    try {
      const repoDir = join(base, "repo");
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "src/guarded.ts"), GUARDED_SOURCE);

      const { skillDir, report } = setupSkillDir(base, "my-skill", {
        "01-guarded-cache.md": patternMarkdown("Guarded Cache Pattern guarded-cache", SKIPPED_AUDIT_LINE, "experimental_technique"),
      });

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: skillDir,
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: repoDir,
        decisions: {
          promotions: [
            {
              patternId: "guarded-cache",
              reason: "Now guarded and covered by tests.",
              updatedCitation: {
                filePath: "src/guarded.ts",
                startLine: 1,
                endLine: 3,
                verbatimSnippet:
                  "export function getGuarded(k: string): string | undefined {\n  if (!k) throw new Error(\"empty key\");\n  return undefined;\n}",
              },
            },
          ],
          deprecations: [],
          additions: [],
        },
        judgeModelId: "codex:default",
        budget: new BudgetLedger(1.0),
        minNovelty: 4,
        skipNovelty: false,
      });

      expect(applied.promoted).toBe(1);
      const promotedMd = readFileSync(join(skillDir, "references/patterns/01-guarded-cache.md"), "utf8");
      expect(promotedMd).toContain("**Novelty Audit**: `not evaluated`");
      expect(promotedMd).not.toMatch(/\*\*Novelty Audit\*\*:[^\n]*`\d+\/5`/);
      expect(applied.report.noveltyGateSkipped).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("merge loading distinguishes skipped patterns (null scores) from judged patterns", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-skip-merge-"));
    try {
      const { skillDir } = setupSkillDir(base, "engine", {
        "01-judged.md": patternMarkdown("Judged Pattern", SCORED_AUDIT_LINE),
        "02-skipped.md": patternMarkdown("Skipped Pattern", SKIPPED_AUDIT_LINE),
      });
      const { skillDir: skillDir2 } = setupSkillDir(base, "engine-two", {
        "01-judged.md": patternMarkdown("Judged Pattern", SCORED_AUDIT_LINE),
      });
      // An old skip run wrote a fabricated numeric score and only labeled the index.
      writeFileSync(join(skillDir2, "SKILL.md"), "# Legacy (Unverified — Novelty Gate Skipped)\n");

      // Merge profiles need a remote source URL for provenance.
      for (const dir of [skillDir, skillDir2]) {
        const reportPath = join(dir, "distill-report.json");
        const report = JSON.parse(readFileSync(reportPath, "utf8")) as DistillReport;
        report.profile.source = "https://github.com/org/engine";
        writeFileSync(reportPath, JSON.stringify(report, null, 2));
      }

      const loaded = loadDistilledSkills([base]);
      const engine = loaded.find((s) => s.skillDir === skillDir);
      const judged = engine?.patterns.find((p) => p.patternId === "judged");
      const skipped = engine?.patterns.find((p) => p.patternId === "skipped");
      expect(judged?.noveltyAuditStatus).toBe("evaluated");
      expect(judged?.noveltyScore).toBe(4);
      expect(judged?.transferabilityScore).toBe(4);
      expect(skipped?.noveltyAuditStatus).toBe("skipped");
      expect(skipped?.noveltyScore).toBeNull();
      expect(skipped?.transferabilityScore).toBeNull();
      expect(loaded.find((s) => s.skillDir === skillDir2)?.patterns[0]?.noveltyScore).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("reporter does not call skipped-audit patterns 'verified'", () => {
    const logs: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      const reporter = new Reporter(false);
      const skippedReport: DistillReport = { ...makeReport("/tmp/skill", "s"), noveltyGateSkipped: true };
      reporter.printReport(skippedReport);
      const skippedOut = logs.join("\n");
      expect(skippedOut).toContain("not evaluated");
      expect(skippedOut).not.toContain("verified patterns");

      logs.length = 0;
      reporter.printReport(makeReport("/tmp/skill", "s"));
      expect(logs.join("\n")).toContain("verified patterns");
    } finally {
      spy.mockRestore();
    }
  });
});


test("an incremental rebuild removes ambiguous numeric scores from an old skip-run artifact", async () => {
  const base = mkdtempSync(join(tmpdir(), "distill-legacy-novelty-"));
  try {
    const { skillDir, report } = setupSkillDir(base, "legacy", {
      "01-old.md": patternMarkdown("Old Pattern", SCORED_AUDIT_LINE),
    });
    writeFileSync(join(skillDir, "SKILL.md"), "# Legacy (Unverified — Novelty Gate Skipped)\n");
    const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
      outSkillDir: skillDir,
      report,
      fromSha: "aaaa1111",
      toSha: "bbbb2222",
      analysisRoot: base,
      decisions: { promotions: [], deprecations: [], additions: [] },
      judgeModelId: "unused",
      budget: new BudgetLedger(0),
      minNovelty: 4,
      skipNovelty: false,
    });
    expect(applied.report.noveltyGateSkipped).toBe(true);
    const pattern = readFileSync(join(skillDir, "references", "patterns", "01-old.md"), "utf8");
    expect(pattern).not.toContain(SCORED_AUDIT_LINE);
    expect(pattern).toContain("not evaluated");
    expect(pattern).toContain("export function getGuarded");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
