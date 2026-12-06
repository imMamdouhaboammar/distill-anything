import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregateMergedMaturity, loadDistilledSkills } from "../../src/stages/06-merge/synthesize";
import { DistillReportSchema, MergedSourceInfoSchema, type DistillReport } from "../../src/schemas/report";
import type { RepoProfile } from "../../src/schemas/repo-profile";

type Maturity = RepoProfile["maturity"];

const experimentalMaturity: Maturity = {
  classification: "research_prototype",
  hasCiWorkflows: false,
  hasBenchmarks: false,
  hasStrictTyping: false,
  testToSourceRatio: 0,
  experimentalMarkersPerKloc: 12.5,
};

const productionMaturity: Maturity = {
  classification: "production",
  hasCiWorkflows: true,
  hasBenchmarks: true,
  hasStrictTyping: true,
  testToSourceRatio: 0.5,
  experimentalMarkersPerKloc: 1.0,
};

function createFixtureSkill(parentDir: string, slug: string, maturity: Maturity): string {
  const skillDir = join(parentDir, slug);
  const patternsDir = join(skillDir, "references", "patterns");
  mkdirSync(patternsDir, { recursive: true });

  const report: DistillReport = {
    version: "1.0",
    tool: "distill-anything",
    provider: "codex",
    profile: {
      source: `https://github.com/org/${slug}`,
      repoName: slug,
      skillSlug: slug,
      commitSha: "aaaa1111",
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: 10, loc: 1200, sharePercent: 100 }],
      totalFilesScanned: 10,
      skippedOversizedFiles: [],
      maturity,
    },
    outputPath: skillDir,
    groundingMode: "verified_disk",
    minNovelty: 4,
    totalCandidatesExtracted: 1,
    groundingFailures: 0,
    patternsKept: 1,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0.05,
    skillIndexTokens: 400,
  };

  writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: ${slug}\ndescription: Test skill\n---\n\n# ${slug}\n\n## Quick Transferable Rules\n- **Rule**: Always apply the fixture pattern.\n`,
  );
  writeFileSync(
    join(patternsDir, "01-fixture-pattern.md"),
    `# Fixture Pattern

- **Category**: \`architecture\`
- **Maturity**: \`experimental_technique\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Fixture problem statement.

## Default Approach (And Why It Breaks)
Naive fixture approach.

## Repository Pattern
Use the fixture pattern.

## Verified Source Evidence
**\`src/fixture.ts\` (Lines 10–18)** · Commit \`aaaa1111\`
\`\`\`typescript
export const fixture = 1;
\`\`\`

## Trade-Offs
* Fixture trade-off.

## When to Apply
* Fixture scenarios.

## Anti-Triggers (Do NOT Apply When)
* Non-fixture scenarios.
`,
  );

  return skillDir;
}

describe("merged report maturity (issue #66)", () => {
  test("all-experimental sources do not claim production maturity", () => {
    const merged = aggregateMergedMaturity([experimentalMaturity, experimentalMaturity]);
    expect(merged.classification).toBe("research_prototype");
    expect(merged.hasCiWorkflows).toBe(false);
    expect(merged.hasBenchmarks).toBe(false);
    expect(merged.hasStrictTyping).toBe(false);
    expect(merged.testToSourceRatio).toBe(0);
    expect(merged.experimentalMarkersPerKloc).toBe(12.5);
  });

  test("mixed sources aggregate to hybrid with only jointly supported claims", () => {
    const merged = aggregateMergedMaturity([productionMaturity, experimentalMaturity]);
    expect(merged.classification).toBe("hybrid");
    // A boolean claim survives only when every source evidences it.
    expect(merged.hasCiWorkflows).toBe(false);
    expect(merged.hasBenchmarks).toBe(false);
    expect(merged.hasStrictTyping).toBe(false);
    // Ratios are derived from the inputs, never a fixed constant.
    expect(merged.testToSourceRatio).toBe(0.25);
    expect(merged.experimentalMarkersPerKloc).toBe(6.75);
  });

  test("all-production sources keep production maturity", () => {
    const second: Maturity = { ...productionMaturity, testToSourceRatio: 0.3, hasBenchmarks: false };
    const merged = aggregateMergedMaturity([productionMaturity, second]);
    expect(merged.classification).toBe("production");
    expect(merged.hasCiWorkflows).toBe(true);
    expect(merged.hasStrictTyping).toBe(true);
    expect(merged.hasBenchmarks).toBe(false);
    expect(merged.testToSourceRatio).toBe(0.4);
  });

  test("no sources yield no unsupported claims", () => {
    const merged = aggregateMergedMaturity([]);
    expect(merged.classification).toBe("research_prototype");
    expect(merged.hasCiWorkflows).toBe(false);
    expect(merged.hasStrictTyping).toBe(false);
    expect(merged.testToSourceRatio).toBe(0);
  });

  test("per-source maturity stays inspectable on mergedFrom entries", () => {
    const entry = MergedSourceInfoSchema.parse({
      skillSlug: "exp-skill",
      repoName: "exp-skill",
      source: "https://github.com/org/exp-skill",
      commitSha: "aaaa1111",
      maturity: experimentalMaturity,
    });
    expect(entry.maturity).toEqual(experimentalMaturity);

    const report = DistillReportSchema.parse({
      version: "1.0",
      profile: {
        source: "merged:exp-skill,prod-skill",
        repoName: "merged",
        skillSlug: "merged",
        commitSha: null,
        subpath: ".",
        analyzedAt: new Date().toISOString(),
        primaryLanguage: "typescript",
        languages: [{ language: "multi", fileCount: 2, loc: 0, sharePercent: 100 }],
        totalFilesScanned: 2,
        skippedOversizedFiles: [],
        maturity: aggregateMergedMaturity([experimentalMaturity, productionMaturity]),
      },
      outputPath: "/tmp/merged",
      totalCandidatesExtracted: 2,
      groundingFailures: 0,
      patternsKept: 2,
      patternsDropped: [],
      mergedFrom: [
        {
          skillSlug: "exp-skill",
          repoName: "exp-skill",
          source: "https://github.com/org/exp-skill",
          commitSha: "aaaa1111",
          maturity: experimentalMaturity,
        },
        {
          skillSlug: "prod-skill",
          repoName: "prod-skill",
          source: "https://github.com/org/prod-skill",
          commitSha: "bbbb2222",
          maturity: productionMaturity,
        },
      ],
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 100,
    });
    expect(report.profile.maturity.classification).toBe("hybrid");
    expect(report.mergedFrom?.[0]?.maturity?.classification).toBe("research_prototype");
    expect(report.mergedFrom?.[1]?.maturity?.classification).toBe("production");
  });

  test("loaded research_prototype skills aggregate away from production (issue reproduction)", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-merge-maturity-"));
    try {
      createFixtureSkill(parent, "exp-a", experimentalMaturity);
      createFixtureSkill(parent, "exp-b", experimentalMaturity);
      const loaded = loadDistilledSkills([parent]);
      expect(loaded.length).toBe(2);
      const merged = aggregateMergedMaturity(loaded.map((s) => s.report.profile.maturity));
      expect(merged.classification).toBe("research_prototype");
      expect(merged.hasCiWorkflows).toBe(false);
      expect(merged.hasStrictTyping).toBe(false);
      expect(merged.testToSourceRatio).toBe(0);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
