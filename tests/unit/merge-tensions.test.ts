import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import { countTokens } from "../../src/core/tokens";
import {
  compileMergedPlaybook,
  loadDistilledSkills,
  mergeSkills,
} from "../../src/stages/06-merge/synthesize";
import { detectMergeTensions } from "../../src/stages/06-merge/tensions";
import type { MergeSynthesisOutput, MergeTension } from "../../src/schemas/merge";
import { DistillReportSchema, type DistillReport } from "../../src/schemas/report";

function createFixtureSkill(
  parentDir: string,
  slug: string,
  repoName: string,
  commitSha: string,
  patterns: Array<{ id: string; title: string; category: string; snippet: string; filePath: string }>,
): string {
  const skillDir = join(parentDir, slug);
  const patternsDir = join(skillDir, "references", "patterns");
  mkdirSync(patternsDir, { recursive: true });

  const report: DistillReport = {
    version: "1.0",
    tool: "distill-anything",
    provider: "codex",
    profile: {
      source: `https://github.com/org/${repoName}`,
      repoName,
      skillSlug: slug,
      commitSha,
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "rust",
      languages: [{ language: "rust", fileCount: 10, loc: 1200, sharePercent: 100 }],
      totalFilesScanned: 10,
      skippedOversizedFiles: [],
      maturity: {
        classification: "production",
        hasCiWorkflows: true,
        hasBenchmarks: true,
        hasStrictTyping: true,
        testToSourceRatio: 0.5,
        experimentalMarkersPerKloc: 1.0,
      },
    },
    outputPath: skillDir,
    groundingMode: "verified_disk",
    minNovelty: 4,
    totalCandidatesExtracted: patterns.length,
    groundingFailures: 0,
    patternsKept: patterns.length,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0.05,
    skillIndexTokens: 400,
  };

  writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: ${slug}\ndescription: Test skill\n---\n\n# ${repoName}\n\n## Quick Transferable Rules\n${patterns
      .map((p) => `- **${p.title}**: Always apply ${p.id}.`)
      .join("\n")}\n`,
  );

  patterns.forEach((p, idx) => {
    const num = String(idx + 1).padStart(2, "0");
    const md = `# ${p.title}

- **Category**: \`${p.category}\`
- **Maturity**: \`production_proven\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Allocation strategy under memory pressure in ${repoName}.

## Default Approach (And Why It Breaks)
Allocate per request and hope the GC keeps up.

## Repository Pattern
Use ${p.id} for allocation.

## Verified Source Evidence
**\`${p.filePath}\` (Lines 10–18)** · Commit \`${commitSha}\`
\`\`\`rust
${p.snippet}
\`\`\`

## Trade-Offs
* Trades simplicity for control.

## When to Apply
* Memory-bound hot paths in ${repoName}.

## Anti-Triggers (Do NOT Apply When)
* Cold initialization paths.
`;
    writeFileSync(join(patternsDir, `${num}-${p.id}.md`), md);
  });

  return skillDir;
}

function twoRepoFixture(): { root: string; dirs: string[] } {
  const root = mkdtempSync(join(tmpdir(), "distill-merge-tensions-"));
  const a = createFixtureSkill(root, "repo-a-skill", "repo-a", "aaaa1111", [
    {
      id: "zero-copy-ownership",
      title: "Zero-Copy Ownership",
      category: "memory_performance",
      snippet: "let view = buffer.slice(offset, len);",
      filePath: "src/alloc.rs",
    },
  ]);
  const b = createFixtureSkill(root, "repo-b-skill", "repo-b", "bbbb2222", [
    {
      id: "arena-allocation",
      title: "Arena Allocation",
      category: "memory_performance",
      snippet: "let obj = arena.alloc(value);",
      filePath: "src/arena.rs",
    },
  ]);
  return { root, dirs: [a, b] };
}

function opposingSynthesis(): MergeSynthesisOutput {
  return {
    operatingConstraints: ["p99 latency under 1ms", "memory ceiling 256MB"],
    mergedPatterns: [
      {
        id: "zero-copy-ownership",
        title: "Zero-Copy Ownership",
        category: "memory_performance",
        maturityTag: "production_proven",
        noveltyScore: 4,
        transferabilityScore: 4,
        consensusCount: 1,
        problemStatement: "Allocation overhead on the hot path.",
        naiveApproach: "Copy buffers per request.",
        repoApproach: "Pass borrowed views with explicit lifetimes; never copy.",
        transferableRule: "Borrow, never copy, on memory-bound paths.",
        tradeOffs: ["Lifetime complexity."],
        whenToApply: ["Memory ceiling is the governing constraint."],
        antiTriggers: ["Short-lived request scopes."],
        snippetRefs: [{ sourceSkillId: "repo-a-skill", patternId: "zero-copy-ownership", citationIndex: 0 }],
      },
      {
        id: "arena-allocation",
        title: "Arena Allocation",
        category: "memory_performance",
        maturityTag: "production_proven",
        noveltyScore: 4,
        transferabilityScore: 5,
        consensusCount: 1,
        problemStatement: "Allocation overhead on the hot path.",
        naiveApproach: "Copy buffers per request.",
        repoApproach: "Allocate everything in a per-request arena; free in bulk.",
        transferableRule: "Arena-allocate per request; free in bulk.",
        tradeOffs: ["Bulk retention until request end."],
        whenToApply: ["Short-lived request scopes."],
        antiTriggers: ["Long-lived objects."],
        snippetRefs: [{ sourceSkillId: "repo-b-skill", patternId: "arena-allocation", citationIndex: 0 }],
      },
    ],
  };
}

const RESOLVED_TENSION: MergeTension = {
  patternA: "zero-copy-ownership",
  patternB: "arena-allocation",
  tension: "Both eliminate hot-path allocation, but zero-copy demands lifetime discipline while arena trades retention for simplicity.",
  distinguishingConstraint: "the memory ceiling governs and objects outlive the request",
  resolution: "zero-copy wins under a hard memory ceiling; arena wins for short-lived request scopes",
};

describe("detectMergeTensions", () => {
  test("wires the tension call and validates pairs", async () => {
    const synthesis = opposingSynthesis();
    let seenPrompt = "";
    const tensions = await detectMergeTensions({
      plans: synthesis.mergedPatterns,
      sourceReposByPlanId: new Map([
        ["zero-copy-ownership", ["repo-a"]],
        ["arena-allocation", ["repo-b"]],
      ]),
      operatingConstraints: synthesis.operatingConstraints,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: (async (params: { stage: string; prompt: string }) => {
        seenPrompt = params.prompt;
        expect(params.stage).toBe("merge_tensions");
        return {
          object: {
            tensions: [
              RESOLVED_TENSION,
              // duplicate pair, reversed order — must dedupe
              { ...RESOLVED_TENSION, patternA: "arena-allocation", patternB: "zero-copy-ownership" },
              // self-pair — must drop
              { patternA: "zero-copy-ownership", patternB: "zero-copy-ownership", tension: "self" },
              // unknown id — must drop
              { patternA: "zero-copy-ownership", patternB: "nope", tension: "ghost" },
            ],
          },
          cost: {
            stage: "merge_tensions" as const,
            model: "codex:fake",
            inputTokens: 10,
            outputTokens: 5,
            costUsd: 0,
            durationMs: 1,
          },
        };
      }) as never,
    });

    expect(seenPrompt).toContain("Zero-Copy Ownership");
    expect(seenPrompt).toContain("Arena Allocation");
    expect(seenPrompt).toContain("memory ceiling 256MB");
    expect(tensions).toHaveLength(1);
    expect(tensions[0]?.resolved).toBe(false);
    expect(tensions[0]?.distinguishingConstraint).toContain("memory ceiling");
  });

  test("a tension without a distinguishing constraint is unresolved", async () => {
    const synthesis = opposingSynthesis();
    const tensions = await detectMergeTensions({
      plans: synthesis.mergedPatterns,
      sourceReposByPlanId: new Map(),
      operatingConstraints: [],
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: (async () => ({
        object: {
          tensions: [
            {
              patternA: "zero-copy-ownership",
              patternB: "arena-allocation",
              tension: "Opposing allocation philosophies with no clear governing constraint.",
            },
          ],
        },
        cost: {
          stage: "merge_tensions" as const,
          model: "codex:fake",
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0,
          durationMs: 1,
        },
      })) as never,
    });
    expect(tensions).toHaveLength(1);
    expect(tensions[0]?.resolved).toBe(false);
    expect(tensions[0]?.distinguishingConstraint).toBeUndefined();
  });
});

describe("compileMergedPlaybook with tensions", () => {
  test("renders the constraint decision matrix for resolved tensions", () => {
    const { root, dirs } = twoRepoFixture();
    try {
      const loadedSkills = loadDistilledSkills(dirs);
      const compiled = compileMergedPlaybook({
        loadedSkills,
        synthesis: opposingSynthesis(),
        outputSlug: "unified",
        maxPatterns: 15,
        tensions: [{ ...RESOLVED_TENSION, resolved: true }],
      });
      expect(compiled.skillMd).toContain("## Constraint Decision Matrix");
      expect(compiled.skillMd).toContain("Zero-Copy Ownership");
      expect(compiled.skillMd).toContain("Arena Allocation");
      expect(compiled.skillMd).toContain("memory ceiling governs");
      expect(compiled.skillMd).toContain("repo-a");
      expect(compiled.skillMd).toContain("repo-b");
      expect(compiled.mergeTensions).toHaveLength(1);
      expect(compiled.mergeTensions[0]?.resolved).toBe(false);
      expect(compiled.skillMd).not.toContain("otherwise → follow");
      expect(countTokens(compiled.skillMd)).toBeLessThanOrEqual(1200);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("flags unresolved tensions for human decision instead of picking a winner", () => {
    const { root, dirs } = twoRepoFixture();
    try {
      const loadedSkills = loadDistilledSkills(dirs);
      const compiled = compileMergedPlaybook({
        loadedSkills,
        synthesis: opposingSynthesis(),
        outputSlug: "unified",
        maxPatterns: 15,
        tensions: [
          {
            patternA: "zero-copy-ownership",
            patternB: "arena-allocation",
            tension: "Opposing allocation philosophies.",
            resolved: false,
          },
        ],
      });
      expect(compiled.skillMd).toContain("Needs human decision");
      expect(compiled.mergeTensions[0]?.resolved).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("no tensions leaves the skill byte-identical to a tension-free compile", () => {
    const { root, dirs } = twoRepoFixture();
    try {
      const loadedSkills = loadDistilledSkills(dirs);
      const baseline = compileMergedPlaybook({
        loadedSkills,
        synthesis: opposingSynthesis(),
        outputSlug: "unified",
        maxPatterns: 15,
      });
      const withEmpty = compileMergedPlaybook({
        loadedSkills,
        synthesis: opposingSynthesis(),
        outputSlug: "unified",
        maxPatterns: 15,
        tensions: [],
      });
      expect(withEmpty.skillMd).toBe(baseline.skillMd);
      expect(withEmpty.skillMd).not.toContain("Constraint Decision Matrix");
      expect(withEmpty.mergeTensions).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tensions referencing dropped patterns are excluded from matrix and report", () => {
    const { root, dirs } = twoRepoFixture();
    try {
      const loadedSkills = loadDistilledSkills(dirs);
      // maxPatterns 1 keeps only the top-ranked plan (arena: transferability 5).
      const compiled = compileMergedPlaybook({
        loadedSkills,
        synthesis: opposingSynthesis(),
        outputSlug: "unified",
        maxPatterns: 1,
        tensions: [{ ...RESOLVED_TENSION, resolved: true }],
      });
      expect(compiled.compiledPatterns).toHaveLength(1);
      expect(compiled.skillMd).not.toContain("Constraint Decision Matrix");
      expect(compiled.mergeTensions).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("mergeSkills tension wiring", () => {
  test("runs synthesis then tension detection and returns report-shaped tensions", async () => {
    const { root, dirs } = twoRepoFixture();
    try {
      const budget = new BudgetLedger(10);
      const stages: string[] = [];
      const merged = await mergeSkills({
        skillDirs: dirs,
        outputSlug: "unified",
        maxPatterns: 15,
        modelId: "codex:fake",
        budget,
        llmCall: (async (params: { stage: "merge_synthesizer" | "merge_tensions" }) => {
          stages.push(params.stage);
          // Mirror callStructuredLlm's ledger recording so budget routing is observable.
          budget.recordUsage(params.stage, "codex:fake", 10, 5, 1);
          if (params.stage === "merge_synthesizer") {
            return {
              object: opposingSynthesis(),
              cost: {
                stage: "merge_synthesizer" as const,
                model: "codex:fake",
                inputTokens: 10,
                outputTokens: 5,
                costUsd: 0,
                durationMs: 1,
              },
            };
          }
          return {
            object: { tensions: [RESOLVED_TENSION] },
            cost: {
              stage: "merge_tensions" as const,
              model: "codex:fake",
              inputTokens: 10,
              outputTokens: 5,
              costUsd: 0,
              durationMs: 1,
            },
          };
        }) as never,
      });
      expect(stages).toEqual(["merge_synthesizer", "merge_tensions"]);
      expect(merged.mergeTensions).toHaveLength(1);
      expect(merged.skillMd).toContain("## Constraint Decision Matrix");
      expect(budget.getEntries().some((e) => e.stage === "merge_tensions")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("mergeTensions report schema", () => {
  test("accepts a report carrying mergeTensions and a merge_tensions cost stage", () => {
    const parsed = DistillReportSchema.parse({
      version: "1.0",
      profile: {
        source: "merged:a,b",
        repoName: "unified",
        skillSlug: "unified",
        commitSha: null,
        subpath: ".",
        analyzedAt: new Date().toISOString(),
        primaryLanguage: "rust",
        languages: [{ language: "multi", fileCount: 2, loc: 0, sharePercent: 100 }],
        totalFilesScanned: 2,
        skippedOversizedFiles: [],
        maturity: {
          classification: "production",
          hasCiWorkflows: true,
          hasBenchmarks: true,
          hasStrictTyping: true,
          testToSourceRatio: 0.5,
          experimentalMarkersPerKloc: 1,
        },
      },
      outputPath: "/tmp/unified",
      totalCandidatesExtracted: 2,
      groundingFailures: 0,
      patternsKept: 2,
      patternsDropped: [],
      mergeTensions: [
        {
          patternA: "zero-copy-ownership",
          patternB: "arena-allocation",
          tension: "Opposing allocation philosophies.",
          distinguishingConstraint: "the memory ceiling governs",
          resolved: true,
        },
      ],
      costs: [
        {
          stage: "merge_tensions",
          model: "codex:fake",
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0,
          durationMs: 1,
        },
      ],
      totalCostUsd: 0,
      skillIndexTokens: 100,
    });
    expect(parsed.mergeTensions).toHaveLength(1);
    expect(parsed.mergeTensions?.[0]?.resolved).toBe(true);
  });
});
