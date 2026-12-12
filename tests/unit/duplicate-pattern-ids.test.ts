import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import type { CandidatePattern } from "../../src/schemas/pattern";
import type { DistillReport } from "../../src/schemas/report";
import type { MergeSynthesisOutput } from "../../src/schemas/merge";
import { groundCandidatePatterns } from "../../src/stages/03-miner/grounder";
import {
  compileMergedPlaybook,
  loadDistilledSkills,
  MergeInputError,
} from "../../src/stages/06-merge/synthesize";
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


function makePattern(overrides: Partial<CandidatePattern> = {}): CandidatePattern {
  return {
    id: "bounded-queue-backpressure",
    title: "Explicit Backpressure on Bounded Queue",
    category: "concurrency",
    maturityTag: "production_proven",
    evidenceStatus: "seen_explicit",
    problemStatement: "Unbounded in-memory queues cause OOM crashes under slow consumers.",
    naiveApproach: "Push items into an unbounded array and hope consumers catch up.",
    repoApproach: "Checks length against maxSize on enqueue and returns false to signal backpressure.",
    tradeOffs: ["Callers must handle rejected writes", "Fixed memory footprint"],
    whenToApply: ["Producer/consumer pipelines with bursty traffic"],
    antiTriggers: ["When every event must be buffered regardless of memory", "Single-item state"],
    citations: [
      {
        filePath: "queue.ts",
        startLine: 4,
        endLine: 10,
        verbatimSnippet: [
          "  enqueue(item: T): boolean {",
          "    if (this.items.length >= this.maxSize) {",
          "      return false;",
          "    }",
          "    this.items.push(item);",
          "    return true;",
          "  }",
        ].join("\n"),
      },
    ],
    transferableRule: "Return a boolean backpressure signal from enqueue when capacity is reached.",
    ...overrides,
  };
}

function writeQueueFixture(dir: string): void {
  writeFileSync(
    join(dir, "queue.ts"),
    [
      "export class BoundedQueue<T> {",
      "  private items: T[] = [];",
      "  constructor(private readonly maxSize: number) {}",
      "  enqueue(item: T): boolean {",
      "    if (this.items.length >= this.maxSize) {",
      "      return false;",
      "    }",
      "    this.items.push(item);",
      "    return true;",
      "  }",
      "}",
    ].join("\n"),
  );
}

function patternMarkdown(id: string, title: string): string {
  return `# ${title}

- **Category**: \`architecture\`
- **Maturity**: \`production_proven\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Problem for ${id}.

## Default Approach (And Why It Breaks)
Naive approach for ${id}.

## Repository Pattern
Repository approach for ${id}.

## Verified Source Evidence
**\`src/index.ts\` (Lines 1–2)** · Commit \`aaaa1111\`
\`\`\`ts
export const value = 1;
\`\`\`

## Trade-Offs
* Trade-off noted for ${id}.

## When to Apply
* When ${id} applies.

## Anti-Triggers (Do NOT Apply When)
* Trivial scripts.
`;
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
    totalCandidatesExtracted: 2,
    groundingFailures: 0,
    patternsKept: 2,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0.02,
    skillIndexTokens: 250,
  };
}

function createMergeFixtureSkill(
  parentDir: string,
  slug: string,
  repoName: string,
  commitSha: string,
  patterns: Array<{ id: string; title: string }>,
): string {
  const skillDir = join(parentDir, slug);
  const patternsDir = join(skillDir, "references", "patterns");
  mkdirSync(patternsDir, { recursive: true });
  const report = makeReport(skillDir, slug);
  report.profile.source = `https://github.com/org/${repoName}`;
  report.profile.repoName = repoName;
  report.profile.commitSha = commitSha;
  writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: ${slug}\ndescription: Test skill\n---\n\n# ${repoName}\n\n## Quick Transferable Rules\n${patterns
      .map((p) => `- **${p.title}**: Always apply ${p.id}.`)
      .join("\n")}\n`,
  );
  patterns.forEach((p, idx) => {
    const num = String(idx + 1).padStart(2, "0");
    writeFileSync(join(patternsDir, `${num}-${p.id}.md`), patternMarkdown(p.id, p.title));
  });
  return skillDir;
}

describe("duplicate pattern IDs are rejected before indexing or applying decisions", () => {
  test("mining: groundCandidatePatterns rejects two candidates sharing an ID", () => {
    const dir = mkdtempSync(join(tmpdir(), "distill-dup-mining-"));
    try {
      writeQueueFixture(dir);
      const a = makePattern();
      const b = makePattern({ title: "Explicit Backpressure on Bounded Queue Copy" });
      expect(() => groundCandidatePatterns([a, b], dir)).toThrow(/duplicate pattern id/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mining: unique candidate IDs still ground normally", () => {
    const dir = mkdtempSync(join(tmpdir(), "distill-uniq-mining-"));
    try {
      writeQueueFixture(dir);
      const a = makePattern();
      const b = makePattern({ id: "bounded-queue-metrics", title: "Bounded Queue Metrics Export" });
      const res = groundCandidatePatterns([a, b], dir);
      expect(res.groundedPatterns.length).toBe(2);
      expect(res.dropped.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("merge: loadDistilledSkills diagnoses duplicate legacy IDs within one skill", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-dup-legacy-"));
    try {
      createMergeFixtureSkill(parent, "skill-a", "repo-a", "aaaa1111", [
        { id: "dup-id", title: "First Copy" },
        { id: "dup-id", title: "Second Copy" },
      ]);
      createMergeFixtureSkill(parent, "skill-b", "repo-b", "bbbb2222", [
        { id: "sharded-map", title: "Sharded Concurrent Map" },
      ]);
      expect(() => loadDistilledSkills([parent])).toThrow(MergeInputError);
      expect(() => loadDistilledSkills([parent])).toThrow(/dup-id/);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("merge: compileMergedPlaybook rejects duplicate merged-plan IDs before indexing", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-dup-merge-"));
    try {
      createMergeFixtureSkill(parent, "skill-a", "repo-a", "aaaa1111", [
        { id: "ring-buffer", title: "Lock-Free Ring Buffer" },
      ]);
      createMergeFixtureSkill(parent, "skill-b", "repo-b", "bbbb2222", [
        { id: "sharded-map", title: "Sharded Concurrent Map" },
      ]);
      const loadedSkills = loadDistilledSkills([parent]);
      const plan = {
        id: "bounded-concurrent-queue",
        title: "Bounded Concurrent Queue",
        category: "concurrency" as const,
        maturityTag: "production_proven" as const,
        noveltyScore: 5,
        transferabilityScore: 5,
        consensusCount: 2,
        problemStatement: "High-contention shared state stalls worker threads.",
        naiveApproach: "Single global Mutex<VecDeque<T>>.",
        repoApproach: "Lock-free ring buffer or sharded mutexes.",
        transferableRule: "Use lock-free ring buffers for FIFO streams.",
        tradeOffs: ["Ring buffers have fixed capacity."],
        whenToApply: ["Multi-core worker pipelines."],
        antiTriggers: ["Single-threaded event loops."],
        snippetRefs: [{ sourceSkillId: "skill-a", patternId: "ring-buffer", citationIndex: 0 }],
      };
      const synthesis: MergeSynthesisOutput = {
        operatingConstraints: ["High-throughput systems"],
        mergedPatterns: [plan, { ...plan, title: "Bounded Concurrent Queue Again" }],
      };
      expect(() =>
        compileMergedPlaybook({ loadedSkills, synthesis, outputSlug: "unified", maxPatterns: 10 }),
      ).toThrow(/duplicate pattern id/i);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("incremental: duplicate legacy IDs in the existing skill are diagnosed before any mutation", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-dup-inc-legacy-"));
    try {
      const skillDir = join(base, "my-skill");
      const patternsDir = join(skillDir, "references", "patterns");
      mkdirSync(patternsDir, { recursive: true });
      writeFileSync(join(patternsDir, "01-same-id.md"), patternMarkdown("same-id", "Same Id One"));
      writeFileSync(join(patternsDir, "02-same-id.md"), patternMarkdown("same-id", "Same Id Two"));
      const report = makeReport(skillDir, "my-skill");

      await expect(
        applyIncrementalDecisions({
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
        }),
      ).rejects.toThrow(/duplicate pattern id/i);

      // Nothing was mutated: both legacy files remain verbatim.
      expect(readFileSync(join(patternsDir, "01-same-id.md"), "utf8")).toContain("Same Id One");
      expect(readFileSync(join(patternsDir, "02-same-id.md"), "utf8")).toContain("Same Id Two");
      expect(existsSync(join(skillDir, "SKILL.md"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("incremental: an addition colliding with an existing pattern ID is rejected before writing", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-dup-inc-add-"));
    try {
      const skillDir = join(base, "my-skill");
      const patternsDir = join(skillDir, "references", "patterns");
      mkdirSync(patternsDir, { recursive: true });
      writeFileSync(join(patternsDir, "01-bounded-queue-backpressure.md"), patternMarkdown("bounded-queue-backpressure", "Existing Queue"));
      const report = makeReport(skillDir, "my-skill");
      writeQueueFixture(base);

      await expect(
        applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
          outSkillDir: skillDir,
          report,
          fromSha: "aaaa1111",
          toSha: "bbbb2222",
          analysisRoot: base,
          decisions: { promotions: [], deprecations: [], additions: [makePattern()] },
          judgeModelId: "codex:default",
          budget: new BudgetLedger(1.0),
          minNovelty: 4,
          skipNovelty: true,
        }),
      ).rejects.toThrow(/duplicate pattern id/i);

      const files = readdirSync(patternsDir);
      expect(files).toEqual(["01-bounded-queue-backpressure.md"]);
      expect(readFileSync(join(patternsDir, "01-bounded-queue-backpressure.md"), "utf8")).toContain("Existing Queue");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("incremental: duplicate promotion decisions for one ID are rejected", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-dup-inc-promo-"));
    try {
      const skillDir = join(base, "my-skill");
      const patternsDir = join(skillDir, "references", "patterns");
      mkdirSync(patternsDir, { recursive: true });
      writeFileSync(join(patternsDir, "01-same-id.md"), patternMarkdown("same-id", "Same Id One"));
      const report = makeReport(skillDir, "my-skill");

      await expect(
        applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
          outSkillDir: skillDir,
          report,
          fromSha: "aaaa1111",
          toSha: "bbbb2222",
          analysisRoot: base,
          decisions: {
            promotions: [
              { patternId: "same-id", reason: "First promotion decision." },
              { patternId: "same-id", reason: "Conflicting second promotion decision." },
            ],
            deprecations: [],
            additions: [],
          },
          judgeModelId: "codex:default",
          budget: new BudgetLedger(1.0),
          minNovelty: 4,
          skipNovelty: true,
        }),
      ).rejects.toThrow(/duplicate promotion decision/i);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
