import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import { applyIncrementalDecisions } from "../../src/stages/update/incremental";
import type { DistillReport } from "../../src/schemas/report";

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


function patternMarkdown(title: string, marker: string): string {
  return `# ${title}

- **Category**: \`architecture\`
- **Maturity**: \`production_proven\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Problem for ${marker}.

## Default Approach (And Why It Breaks)
Naive approach for ${marker}.

## Repository Pattern
Repository pattern ${marker}.

## Verified Source Evidence
**\`src/${marker}.ts\` (Lines 1–2)** · Commit \`aaaa1111\`
\`\`\`ts
export const ${marker} = true;
\`\`\`

## Trade-Offs
* Trade-off for ${marker}.

## When to Apply
* When ${marker} applies.

## Anti-Triggers (Do NOT Apply When)
* When ${marker} does not apply.
`;
}

function setupThreePatterns(outDir: string, slug: string): { report: DistillReport; originals: Map<string, string> } {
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
      commitSha: "aaaa1111",
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: 3, loc: 60, sharePercent: 100 }],
      totalFilesScanned: 3,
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
    totalCandidatesExtracted: 3,
    groundingFailures: 0,
    patternsKept: 3,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0.02,
    skillIndexTokens: 250,
  };

  writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${slug}\ndescription: test\n---\n# ${slug}\n`);

  const originals = new Map<string, string>();
  for (const [filename, title, marker] of [
    ["01-alpha.md", "Alpha Pattern", "alpha"],
    ["02-beta.md", "Beta Pattern", "beta"],
    ["03-gamma.md", "Gamma Pattern", "gamma"],
  ] as const) {
    const md = patternMarkdown(title, marker);
    originals.set(marker, md);
    writeFileSync(join(patternsDir, filename), md);
  }

  return { report, originals };
}

async function applyDeprecation(outDir: string, slug: string, report: DistillReport, patternId: string) {
  return applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
    outSkillDir: join(outDir, slug),
    report,
    fromSha: "aaaa1111",
    toSha: "bbbb2222",
    analysisRoot: outDir,
    decisions: {
      promotions: [],
      deprecations: [{ patternId, reason: "Pattern removed upstream." }],
      additions: [],
    },
    judgeModelId: "codex:default",
    budget: new BudgetLedger(1.0),
    minNovelty: 4,
    skipNovelty: true,
  });
}

function sortedEntries(patternsDir: string): string[] {
  return readdirSync(patternsDir).sort();
}

function skillIndexLinks(skillDir: string): string[] {
  const skillMd = readFileSync(join(skillDir, "SKILL.md"), "utf8");
  const links = [...skillMd.matchAll(/\]\(references\/patterns\/([^)]+)\)/g)].map((m) => m[1]!);
  return links.sort();
}

describe("incremental compaction removes obsolete numbered pattern files", () => {
  test("deprecating the first pattern renumbers survivors and deletes their old filenames", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-compact-first-"));
    try {
      const outDir = join(base, "out");
      const { report, originals } = setupThreePatterns(outDir, "my-skill");
      const patternsDir = join(outDir, "my-skill", "references", "patterns");

      const applied = await applyDeprecation(outDir, "my-skill", report, "alpha");

      expect(applied.deprecated).toBe(1);
      expect(applied.report.patternsKept).toBe(2);
      // Exactly the renumbered survivor files exist — no stale 02-beta.md / 03-gamma.md.
      expect(sortedEntries(patternsDir)).toEqual(["01-beta.md", "02-gamma.md"]);
      // Unchanged content is preserved verbatim under the new names.
      expect(readFileSync(join(patternsDir, "01-beta.md"), "utf8")).toBe(originals.get("beta")!);
      expect(readFileSync(join(patternsDir, "02-gamma.md"), "utf8")).toBe(originals.get("gamma")!);
      // The index links exactly the files that exist.
      expect(skillIndexLinks(join(outDir, "my-skill"))).toEqual(["01-beta.md", "02-gamma.md"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("deprecating a middle pattern renumbers later survivors and deletes their old filenames", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-inc-compact-middle-"));
    try {
      const outDir = join(base, "out");
      const { report, originals } = setupThreePatterns(outDir, "my-skill");
      const patternsDir = join(outDir, "my-skill", "references", "patterns");

      const applied = await applyDeprecation(outDir, "my-skill", report, "beta");

      expect(applied.deprecated).toBe(1);
      expect(applied.report.patternsKept).toBe(2);
      expect(sortedEntries(patternsDir)).toEqual(["01-alpha.md", "02-gamma.md"]);
      expect(readFileSync(join(patternsDir, "01-alpha.md"), "utf8")).toBe(originals.get("alpha")!);
      expect(readFileSync(join(patternsDir, "02-gamma.md"), "utf8")).toBe(originals.get("gamma")!);
      expect(skillIndexLinks(join(outDir, "my-skill"))).toEqual(["01-alpha.md", "02-gamma.md"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
