import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../../src/cli/args";
import { countTokens } from "../../src/core/tokens";
import {
  compileMergedPlaybook,
  discoverSkillDirs,
  loadDistilledSkills,
  MergeInputError,
  parsePatternMarkdown,
} from "../../src/stages/06-merge/synthesize";
import type { MergeSynthesisOutput } from "../../src/schemas/merge";
import type { DistillReport } from "../../src/schemas/report";

function createFixtureSkill(
  parentDir: string,
  slug: string,
  repoName: string,
  commitSha: string,
  patterns: Array<{ id: string; title: string; category: string; snippet: string; filePath: string }>,
  groundingMode: "verified_disk" | "ungrounded_notes" = "verified_disk",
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
    groundingMode,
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
      .map((p) => `- **${p.title}**: Always apply ${p.id} for deterministic performance.`)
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
Contention or allocation overhead in ${repoName}.

## Default Approach (And Why It Breaks)
Standard mutex or heap allocation per request.

## Repository Pattern
Use ${p.id} to eliminate contention.

## Verified Source Evidence
**\`${p.filePath}\` (Lines 10–18)** · Commit \`${commitSha}\`
\`\`\`rust
${p.snippet}
\`\`\`

## Trade-Offs
* Increases code complexity slightly.

## When to Apply
* High-throughput hot paths in ${repoName}.

## Anti-Triggers (Do NOT Apply When)
* Cold initialization paths.
`;
    writeFileSync(join(patternsDir, `${num}-${p.id}.md`), md);
  });

  return skillDir;
}

function createMultiCitationSkill(
  parentDir: string,
  slug: string,
  repoName: string,
  commitSha: string,
  pattern: {
    id: string;
    title: string;
    evidence: Array<{ filePath: string; startLine: number; endLine: number; snippet: string }>;
  },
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
    `---\nname: ${slug}\ndescription: Test skill\n---\n\n# ${repoName}\n\n## Quick Transferable Rules\n- **${pattern.title}**: Always apply ${pattern.id} for deterministic performance.\n`,
  );

  const evidenceMd = pattern.evidence
    .map(
      (e) =>
        `**\`${e.filePath}\` (Lines ${e.startLine}–${e.endLine})** · Commit \`${commitSha}\`\n\`\`\`rust\n${e.snippet}\n\`\`\``,
    )
    .join("\n\n");

  const md = `# ${pattern.title}

- **Category**: \`concurrency\`
- **Maturity**: \`production_proven\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Contention or allocation overhead in ${repoName}.

## Default Approach (And Why It Breaks)
Standard mutex or heap allocation per request.

## Repository Pattern
Use ${pattern.id} to eliminate contention.

## Verified Source Evidence
${evidenceMd}

## Trade-Offs
* Increases code complexity slightly.

## When to Apply
* High-throughput hot paths in ${repoName}.

## Anti-Triggers (Do NOT Apply When)
* Cold initialization paths.
`;
  writeFileSync(join(patternsDir, `01-${pattern.id}.md`), md);

  return skillDir;
}


describe("Phase 2: Cross-Repo Skill Synthesis (distill-anything merge)", () => {
  test("parses merge CLI arguments and enforces required --name", () => {
    const parsed = parseCliArgs([
      "bun",
      "distill-anything",
      "merge",
      "./skills-parent",
      "--name",
      "nvidia-systems",
      "--max-patterns",
      "8",
      "--json",
    ]);

    expect(parsed.mode).toBe("merge");
    if (parsed.mode === "merge") {
      expect(parsed.skillDirs).toEqual(["./skills-parent"]);
      expect(parsed.name).toBe("nvidia-systems");
      expect(parsed.maxPatterns).toBe(8);
      expect(parsed.json).toBe(true);
    }
  });

  test("auto-discovers multiple skills from a single parent directory and fails cleanly on < 2 skills", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-merge-disc-"));
    try {
      const s1 = createFixtureSkill(parent, "skill-a", "repo-a", "aaaa1111", [
        {
          id: "ring-buffer",
          title: "Lock-Free Ring Buffer",
          category: "concurrency",
          filePath: "src/ring.rs",
          snippet: "pub fn push_atomic(&self, v: u64) -> bool { true }",
        },
      ]);

      expect(() => discoverSkillDirs([s1])).toThrow(MergeInputError);

      createFixtureSkill(parent, "skill-b", "repo-b", "bbbb2222", [
        {
          id: "sharded-map",
          title: "Sharded Concurrent Map",
          category: "concurrency",
          filePath: "src/shard.rs",
          snippet: "pub fn shard_idx(key: u64) -> usize { (key as usize) & 63 }",
        },
      ]);

      const discovered = discoverSkillDirs([parent]);
      expect(discovered.length).toBe(2);

      const loaded = loadDistilledSkills([parent]);
      expect(loaded.length).toBe(2);
      expect(loaded[0]?.patterns[0]?.sourceCommitSha).toBeTruthy();
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("re-attaches verbatim snippets without mutation, preserves conflict branches, enforces --max-patterns and token caps", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-merge-compile-"));
    try {
      const exactSnippetA = "pub fn push_atomic(&self, v: u64) -> bool {\n    self.head.fetch_add(1, Ordering::AcqRel) < CAP\n}";
      const exactSnippetB = "pub fn shard_lock(&self, k: u64) -> MutexGuard<'_, Entry> {\n    self.shards[(k as usize) & 63].lock()\n}";

      const patternsA = Array.from({ length: 8 }, (_, i) => ({
        id: i === 0 ? "ring-buffer" : `pattern-a-${i}`,
        title: i === 0 ? "Lock-Free Ring Buffer" : `Pattern A ${i} With Descriptive Title`,
        category: i % 2 === 0 ? "concurrency" : "memory_performance",
        filePath: `src/a_${i}.rs`,
        snippet: i === 0 ? exactSnippetA : `pub fn a_${i}() -> usize { ${i} }`,
      }));

      const patternsB = Array.from({ length: 8 }, (_, i) => ({
        id: i === 0 ? "sharded-map" : `pattern-b-${i}`,
        title: i === 0 ? "Sharded Concurrent Map" : `Pattern B ${i} With Descriptive Title`,
        category: i % 2 === 0 ? "concurrency" : "architecture",
        filePath: `src/b_${i}.rs`,
        snippet: i === 0 ? exactSnippetB : `pub fn b_${i}() -> usize { ${i} }`,
      }));

      createFixtureSkill(parent, "skill-a", "repo-a", "aaaa1111", patternsA);
      createFixtureSkill(parent, "skill-b", "repo-b", "bbbb2222", patternsB);
      const loadedSkills = loadDistilledSkills([parent]);

      const synthesis: MergeSynthesisOutput = {
        operatingConstraints: ["High-throughput low-latency systems", "Zero-allocation hot paths"],
        mergedPatterns: [
          {
            id: "bounded-concurrent-queue",
            title: "Bounded Concurrent Queue vs Sharded Map",
            category: "concurrency",
            maturityTag: "production_proven",
            noveltyScore: 5,
            transferabilityScore: 5,
            consensusCount: 2,
            problemStatement: "High-contention shared state stalls worker threads.",
            naiveApproach: "Single global Mutex<VecDeque<T>>.",
            repoApproach: "Choose between SPSC/MPSC lock-free ring buffer or 64-way sharded mutexes.",
            transferableRule: "Use lock-free ring buffers for FIFO streams and sharded locks for random-key lookups.",
            tradeOffs: ["Ring buffers have fixed capacity; sharded maps require power-of-two shards."],
            whenToApply: ["Multi-core worker pipelines with >8 threads."],
            antiTriggers: ["Single-threaded event loops."],
            snippetRefs: [
              { sourceSkillId: "skill-a", patternId: "ring-buffer", citationIndex: 0 },
              { sourceSkillId: "skill-b", patternId: "sharded-map", citationIndex: 0 },
            ],
            conflictBranches: [
              {
                sourceRepo: "repo-a",
                whenThisWins: "Strict FIFO streaming with bounded queue depth",
                approach: "Use atomic head/tail ring buffer without locks.",
                snippetRef: { sourceSkillId: "skill-a", patternId: "ring-buffer", citationIndex: 0 },
              },
              {
                sourceRepo: "repo-b",
                whenThisWins: "Arbitrary key-value lookups with mixed read/write",
                approach: "Partition state across 64 cache-line-aligned mutex shards.",
                snippetRef: { sourceSkillId: "skill-b", patternId: "sharded-map", citationIndex: 0 },
              },
            ],
          },
          ...Array.from({ length: 13 }, (_, i) => ({
            id: `extra-pattern-${i + 1}`,
            title: `Extra System Pattern ${i + 1} With Long Explanatory Name`,
            category: (i % 2 === 0 ? "memory_performance" : "architecture") as "memory_performance" | "architecture",
            maturityTag: "production_proven" as const,
            noveltyScore: 4,
            transferabilityScore: 4,
            consensusCount: 1,
            problemStatement: "Repeated overhead in hot path.",
            naiveApproach: "Default allocation.",
            repoApproach: "Preallocate arena.",
            transferableRule: `Always preallocate arena buffer #${i + 1} before entering the hot loop.`,
            tradeOffs: ["Uses upfront memory."],
            whenToApply: [`When processing large batch workloads in module ${i + 1} under strict latency SLAs.`],
            antiTriggers: [`Small one-off CLI scripts with < 100 items in module ${i + 1}.`],
            snippetRefs: [
              {
                sourceSkillId: i < 7 ? "skill-a" : "skill-b",
                patternId: i < 7 ? `pattern-a-${i + 1}` : `pattern-b-${i - 6}`,
                citationIndex: 0,
              },
            ],
          })),
        ],
      };

      const compiled = compileMergedPlaybook({
        loadedSkills,
        synthesis,
        outputSlug: "unified-systems",
        maxPatterns: 10,
      });

      // Enforces --max-patterns 10 (out of 14 synthesized)
      expect(compiled.compiledPatterns.length).toBe(10);
      expect(compiled.droppedPatterns.length).toBe(4);
      expect(compiled.droppedPatterns[0]?.stage).toBe("merge_overflow");

      // Enforces SKILL.md <= 1,200 tokens and pattern files <= 900 tokens
      expect(compiled.skillIndexTokens).toBeLessThanOrEqual(1200);
      expect(countTokens(compiled.skillMd)).toBeLessThanOrEqual(1200);
      expect(compiled.skillMd).toContain("Synthesized From (2 repos)");
      for (const p of compiled.compiledPatterns) {
        expect(p.tokenCount).toBeLessThanOrEqual(900);
      }

      // Verifies verbatim snippet re-attachment (zero mutation) and conflict branches
      const firstPatternMd = compiled.compiledPatterns[0]!.markdown;
      expect(firstPatternMd).toContain(exactSnippetA);
      expect(firstPatternMd).toContain(exactSnippetB);
      expect(firstPatternMd).toContain("## Conflicting Approaches (Conditional Decision Branches)");
      expect(firstPatternMd).toContain("When `repo-a` Wins");
      expect(firstPatternMd).toContain("When `repo-b` Wins");
      expect(firstPatternMd).toContain("repo-a@aaaa1111:src/a_0.rs");
      expect(firstPatternMd).toContain("repo-b@bbbb2222:src/b_0.rs");

      // Two verified inputs keep verified_disk provenance
      expect(compiled.groundingMode).toBe("verified_disk");
      expect(compiled.skillMd).not.toContain("ungrounded_notes");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("propagates ungrounded provenance instead of relabeling merged output as verified_disk", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-merge-grounding-"));
    try {
      // skill-a mimics a --repo --allow-ungrounded findings skill: it retains a
      // commit SHA and citations, but its report records ungrounded_notes.
      createFixtureSkill(
        parent,
        "skill-a",
        "repo-a",
        "aaaa1111",
        [
          {
            id: "ring-buffer",
            title: "Lock-Free Ring Buffer",
            category: "concurrency",
            filePath: "src/ring.rs",
            snippet: "pub fn push_atomic(&self, v: u64) -> bool { true }",
          },
        ],
        "ungrounded_notes",
      );
      createFixtureSkill(parent, "skill-b", "repo-b", "bbbb2222", [
        {
          id: "sharded-map",
          title: "Sharded Concurrent Map",
          category: "concurrency",
          filePath: "src/shard.rs",
          snippet: "pub fn shard_idx(key: u64) -> usize { (key as usize) & 63 }",
        },
      ]);

      const loadedSkills = loadDistilledSkills([parent]);
      expect(loadedSkills.length).toBe(2);

      const synthesis: MergeSynthesisOutput = {
        operatingConstraints: ["High-throughput low-latency systems"],
        mergedPatterns: [
          {
            id: "bounded-concurrent-queue",
            title: "Bounded Concurrent Queue vs Sharded Map",
            category: "concurrency",
            maturityTag: "production_proven",
            noveltyScore: 5,
            transferabilityScore: 5,
            consensusCount: 2,
            problemStatement: "High-contention shared state stalls worker threads.",
            naiveApproach: "Single global Mutex<VecDeque<T>>.",
            repoApproach: "Choose between SPSC/MPSC lock-free ring buffer or 64-way sharded mutexes.",
            transferableRule: "Use lock-free ring buffers for FIFO streams and sharded locks for random-key lookups.",
            tradeOffs: ["Ring buffers have fixed capacity; sharded maps require power-of-two shards."],
            whenToApply: ["Multi-core worker pipelines with >8 threads."],
            antiTriggers: ["Single-threaded event loops."],
            snippetRefs: [
              { sourceSkillId: "skill-a", patternId: "ring-buffer", citationIndex: 0 },
              { sourceSkillId: "skill-b", patternId: "sharded-map", citationIndex: 0 },
            ],
          },
        ],
      };

      const compiled = compileMergedPlaybook({
        loadedSkills,
        synthesis,
        outputSlug: "unified-systems",
        maxPatterns: 10,
      });

      // Mixed verified/ungrounded inputs must yield an explicitly unverified output
      expect(compiled.compiledPatterns.length).toBe(1);
      expect(compiled.groundingMode).toBe("ungrounded_notes");
      expect(compiled.skillMd).toContain(
        "- **Evidence**: `ungrounded_notes` (snippets not verified against disk)",
      );
      expect(countTokens(compiled.skillMd)).toBeLessThanOrEqual(1200);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("preserves the final anti-trigger section exactly, with and without trailing newline", () => {
    const report: DistillReport = {
      version: "1.0",
      tool: "distill-anything",
      provider: "codex",
      profile: {
        source: "https://github.com/org/repo-a",
        repoName: "repo-a",
        skillSlug: "skill-a",
        commitSha: "aaaa1111",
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
      outputPath: "/tmp/skill-a",
      groundingMode: "verified_disk",
      minNovelty: 4,
      totalCandidatesExtracted: 1,
      groundingFailures: 0,
      patternsKept: 1,
      patternsDropped: [],
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 100,
    };

    const md = `# Lock-Free Ring Buffer

- **Category**: \`concurrency\`
- **Maturity**: \`production_proven\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Contention on a shared queue.

## Default Approach (And Why It Breaks)
Standard mutex per request.

## Repository Pattern
Use a lock-free ring buffer to eliminate contention.

## Verified Source Evidence
**\`src/ring.rs\` (Lines 10–18)** · Commit \`aaaa1111\`
\`\`\`rust
pub fn push_atomic(&self, v: u64) -> bool { true }
\`\`\`

## Trade-Offs
* Increases code complexity slightly.

## When to Apply
* High-throughput hot paths.

## Anti-Triggers (Do NOT Apply When)
* Cold initialization paths.
* One-off migration scripts.
`;

    // The compiler renders Anti-Triggers as the final section; both the
    // trailing-newline and no-trailing-newline forms must round-trip exactly
    // instead of falling back to generic guidance.
    for (const variant of [md, md.replace(/\n$/, "")]) {
      const parsed = parsePatternMarkdown(variant, report, "01-ring-buffer.md");
      expect(parsed.antiTriggers).toEqual([
        "Cold initialization paths.",
        "One-off migration scripts.",
      ]);
    }
  });

  test("rejects out-of-range citationIndex instead of silently substituting the first citation", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-merge-citation-index-"));
    try {
      const snippetA0 = "pub fn ring_push(&self, v: u64) -> bool { true }";
      const snippetB0 = "pub fn shard_idx(key: u64) -> usize { (key as usize) & 63 }";
      const snippetB1 = "pub fn map_get(&self, key: u64) -> Option<u64> { None }";

      // skill-a: one-citation source; skill-b: two-citation source.
      createMultiCitationSkill(parent, "skill-a", "repo-a", "aaaa1111", {
        id: "ring-buffer",
        title: "Lock-Free Ring Buffer",
        evidence: [{ filePath: "src/ring.rs", startLine: 10, endLine: 18, snippet: snippetA0 }],
      });
      createMultiCitationSkill(parent, "skill-b", "repo-b", "bbbb2222", {
        id: "sharded-map",
        title: "Sharded Concurrent Map",
        evidence: [
          { filePath: "src/shard.rs", startLine: 20, endLine: 28, snippet: snippetB0 },
          { filePath: "src/map.rs", startLine: 30, endLine: 40, snippet: snippetB1 },
        ],
      });
      const loadedSkills = loadDistilledSkills([parent]);

      const basePlan = {
        category: "concurrency" as const,
        maturityTag: "production_proven" as const,
        noveltyScore: 4,
        transferabilityScore: 4,
        consensusCount: 1,
        problemStatement: "High-contention shared state stalls worker threads.",
        naiveApproach: "Single global Mutex.",
        repoApproach: "Lock-free or sharded structures.",
        transferableRule: "Prefer partitioned state.",
        tradeOffs: ["More moving parts."],
        whenToApply: ["Multi-core worker pipelines."],
        antiTriggers: ["Single-threaded event loops."],
      };

      const synthesis: MergeSynthesisOutput = {
        operatingConstraints: ["High-throughput low-latency systems"],
        mergedPatterns: [
          {
            ...basePlan,
            id: "invalid-only-ref",
            title: "Pattern Whose Only Ref Is Out Of Range",
            // One-citation source, index 5: must be rejected, never resolved to citations[0].
            snippetRefs: [{ sourceSkillId: "skill-a", patternId: "ring-buffer", citationIndex: 5 }],
          },
          {
            ...basePlan,
            id: "exact-second-citation",
            title: "Pattern Using The Second Citation Exactly",
            // Valid index into a multi-citation source: must resolve to citations[1] exactly.
            snippetRefs: [{ sourceSkillId: "skill-b", patternId: "sharded-map", citationIndex: 1 }],
          },
          {
            ...basePlan,
            id: "mixed-valid-and-invalid",
            title: "Pattern Mixing One Valid And One Invalid Ref",
            snippetRefs: [
              { sourceSkillId: "skill-a", patternId: "ring-buffer", citationIndex: 0 },
              // Two-citation source, index 7: must be dropped, not substituted with citations[0].
              { sourceSkillId: "skill-b", patternId: "sharded-map", citationIndex: 7 },
            ],
            conflictBranches: [
              {
                sourceRepo: "repo-b",
                whenThisWins: "Arbitrary key-value lookups",
                approach: "Partition state across shards.",
                snippetRef: { sourceSkillId: "skill-b", patternId: "sharded-map", citationIndex: 9 },
              },
            ],
          },
        ],
      };

      const compiled = compileMergedPlaybook({
        loadedSkills,
        synthesis,
        outputSlug: "citation-index-check",
        maxPatterns: 10,
      });

      // The pattern whose only ref is invalid is dropped, with the standard reason.
      expect(compiled.compiledPatterns.map((p) => p.plan.id)).not.toContain("invalid-only-ref");
      const dropped = compiled.droppedPatterns.find((d) => d.patternId === "invalid-only-ref");
      expect(dropped?.reason).toBe("No valid disk-grounded snippetRefs resolved.");

      // A valid index into a multi-citation source resolves to the exact requested citation.
      const exact = compiled.compiledPatterns.find((p) => p.plan.id === "exact-second-citation");
      expect(exact?.citations.length).toBe(1);
      expect(exact?.citations[0]?.filePath).toBe("src/map.rs");
      expect(exact?.citations[0]?.startLine).toBe(30);
      expect(exact?.citations[0]?.endLine).toBe(40);
      expect(exact?.markdown).toContain(snippetB1);
      expect(exact?.markdown).not.toContain(snippetB0);

      // The invalid ref in the mixed pattern is dropped; the first citation is NOT substituted.
      const mixed = compiled.compiledPatterns.find((p) => p.plan.id === "mixed-valid-and-invalid");
      expect(mixed?.citations.length).toBe(1);
      expect(mixed?.citations[0]?.filePath).toBe("src/ring.rs");
      expect(mixed?.markdown).toContain(snippetA0);
      expect(mixed?.markdown).not.toContain(snippetB0);
      expect(mixed?.markdown).not.toContain(snippetB1);
      // The invalid conflict-branch ref is dropped too.
      expect(mixed?.conflictBranches.length).toBe(0);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("fails instead of returning an empty playbook when every plan has unresolvable snippetRefs", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-merge-ghost-"));
    try {
      createFixtureSkill(parent, "skill-a", "repo-a", "aaaa1111", [
        {
          id: "ring-buffer",
          title: "Lock-Free Ring Buffer",
          category: "concurrency",
          filePath: "src/ring.rs",
          snippet: "pub fn push_atomic(&self, v: u64) -> bool { true }",
        },
      ]);
      createFixtureSkill(parent, "skill-b", "repo-b", "bbbb2222", [
        {
          id: "sharded-map",
          title: "Sharded Concurrent Map",
          category: "concurrency",
          filePath: "src/shard.rs",
          snippet: "pub fn shard_idx(key: u64) -> usize { (key as usize) & 63 }",
        },
      ]);
      const loadedSkills = loadDistilledSkills([parent]);

      const planBase = {
        category: "concurrency" as const,
        maturityTag: "production_proven" as const,
        noveltyScore: 5,
        transferabilityScore: 5,
        consensusCount: 2,
        problemStatement: "High-contention shared state stalls worker threads.",
        naiveApproach: "Single global Mutex.",
        repoApproach: "Lock-free ring buffer.",
        transferableRule: "Use lock-free ring buffers for FIFO streams.",
        tradeOffs: ["Fixed capacity."],
        whenToApply: ["Multi-core worker pipelines."],
        antiTriggers: ["Single-threaded event loops."],
      };

      const synthesis: MergeSynthesisOutput = {
        operatingConstraints: ["High-throughput systems"],
        mergedPatterns: [
          {
            ...planBase,
            id: "ghost-plan-a",
            title: "Ghost Plan A",
            snippetRefs: [{ sourceSkillId: "skill-a", patternId: "does-not-exist", citationIndex: 0 }],
          },
          {
            ...planBase,
            id: "ghost-plan-b",
            title: "Ghost Plan B",
            snippetRefs: [{ sourceSkillId: "ghost-skill", patternId: "ring-buffer", citationIndex: 0 }],
          },
        ],
      };

      let caught: unknown;
      try {
        compileMergedPlaybook({
          loadedSkills,
          synthesis,
          outputSlug: "unified-ghost",
          maxPatterns: 10,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      const failure = caught as Error & { droppedPatterns?: Array<{ patternId: string; reason: string }> };
      expect(failure.name).toBe("MergeNoGroundedPatternsError");
      expect(failure.message).toContain("zero grounded patterns");
      // Dropped evidence references are reported explicitly, not silently swallowed.
      expect(failure.message).toContain("ghost-plan-a");
      expect(failure.message).toContain("ghost-plan-b");
      expect(failure.message).toContain("No valid disk-grounded snippetRefs resolved.");
      expect(failure.droppedPatterns?.map((d) => d.patternId)).toEqual(
        expect.arrayContaining(["ghost-plan-a", "ghost-plan-b"]),
      );
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("keeps valid grounded patterns and logs explicit drop reasons for unresolvable plans", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-merge-mixed-"));
    try {
      createFixtureSkill(parent, "skill-a", "repo-a", "aaaa1111", [
        {
          id: "ring-buffer",
          title: "Lock-Free Ring Buffer",
          category: "concurrency",
          filePath: "src/ring.rs",
          snippet: "pub fn push_atomic(&self, v: u64) -> bool { true }",
        },
      ]);
      createFixtureSkill(parent, "skill-b", "repo-b", "bbbb2222", [
        {
          id: "sharded-map",
          title: "Sharded Concurrent Map",
          category: "concurrency",
          filePath: "src/shard.rs",
          snippet: "pub fn shard_idx(key: u64) -> usize { (key as usize) & 63 }",
        },
      ]);
      const loadedSkills = loadDistilledSkills([parent]);

      const planBase = {
        category: "concurrency" as const,
        maturityTag: "production_proven" as const,
        noveltyScore: 5,
        transferabilityScore: 5,
        consensusCount: 2,
        problemStatement: "High-contention shared state stalls worker threads.",
        naiveApproach: "Single global Mutex.",
        repoApproach: "Lock-free ring buffer.",
        transferableRule: "Use lock-free ring buffers for FIFO streams.",
        tradeOffs: ["Fixed capacity."],
        whenToApply: ["Multi-core worker pipelines."],
        antiTriggers: ["Single-threaded event loops."],
      };

      const synthesis: MergeSynthesisOutput = {
        operatingConstraints: ["High-throughput systems"],
        mergedPatterns: [
          {
            ...planBase,
            id: "grounded-plan",
            title: "Grounded Plan",
            snippetRefs: [{ sourceSkillId: "skill-a", patternId: "ring-buffer", citationIndex: 0 }],
          },
          {
            ...planBase,
            id: "ghost-plan",
            title: "Ghost Plan",
            snippetRefs: [{ sourceSkillId: "skill-b", patternId: "does-not-exist", citationIndex: 0 }],
          },
        ],
      };

      const compiled = compileMergedPlaybook({
        loadedSkills,
        synthesis,
        outputSlug: "unified-mixed",
        maxPatterns: 10,
      });

      expect(compiled.compiledPatterns.length).toBe(1);
      expect(compiled.compiledPatterns[0]?.plan.id).toBe("grounded-plan");
      const ghostDrop = compiled.droppedPatterns.find((d) => d.patternId === "ghost-plan");
      expect(ghostDrop).toBeDefined();
      expect(ghostDrop?.reason).toContain("No valid disk-grounded snippetRefs resolved.");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("keeps same-slug inputs with overlapping pattern IDs independently resolvable", () => {
    const parentA = mkdtempSync(join(tmpdir(), "distill-merge-slug-a-"));
    const parentB = mkdtempSync(join(tmpdir(), "distill-merge-slug-b-"));
    try {
      const snippetA = "pub fn a_cache_get(key: u64) -> Option<u64> { A_CACHE.with(|c| c.get(key)) }";
      const snippetB = "pub fn b_cache_get(key: u64) -> Option<u64> { B_CACHE.lock().get(key) }";

      const dirA = createFixtureSkill(parentA, "shared", "repo-a", "aaaa1111", [
        {
          id: "cache",
          title: "Thread-Local Cache",
          category: "memory_performance",
          filePath: "src/a_cache.rs",
          snippet: snippetA,
        },
      ]);
      const dirB = createFixtureSkill(parentB, "shared", "repo-b", "bbbb2222", [
        {
          id: "cache",
          title: "Mutex Cache",
          category: "memory_performance",
          filePath: "src/b_cache.rs",
          snippet: snippetB,
        },
      ]);

      const loaded = loadDistilledSkills([dirA, dirB]);
      expect(loaded.length).toBe(2);

      // Display slug is preserved on both reports...
      expect(loaded[0]?.report.profile.skillSlug).toBe("shared");
      expect(loaded[1]?.report.profile.skillSlug).toBe("shared");

      // ...but each input's patterns carry a distinct, stable source identity.
      const idA = loaded[0]?.patterns[0]?.sourceSkillId;
      const idB = loaded[1]?.patterns[0]?.sourceSkillId;
      expect(idA).toBeTruthy();
      expect(idB).toBeTruthy();
      expect(idA).not.toBe(idB);
      expect(loaded.map((skill) => skill.sourceSkillId)).toEqual([idA!, idB!]);

      const reloaded = loadDistilledSkills([dirA, dirB]);
      expect(reloaded[0]?.patterns[0]?.sourceSkillId).toBe(idA);
      expect(reloaded[1]?.patterns[0]?.sourceSkillId).toBe(idB);

      // Refs naming each input's own "cache" pattern resolve to that input's evidence.
      const synthesis: MergeSynthesisOutput = {
        operatingConstraints: ["High-throughput low-latency systems"],
        mergedPatterns: [
          {
            id: "cache-strategies",
            title: "Cache Strategies",
            category: "memory_performance",
            maturityTag: "production_proven",
            noveltyScore: 5,
            transferabilityScore: 5,
            consensusCount: 2,
            problemStatement: "Repeated lookups dominate hot-path latency.",
            naiveApproach: "Recompute or refetch on every access.",
            repoApproach: "Cache per-thread or behind a sharded mutex.",
            transferableRule: "Pick the cache whose contention profile matches the access pattern.",
            tradeOffs: ["Thread-local caches complicate invalidation."],
            whenToApply: ["Read-heavy hot paths."],
            antiTriggers: ["Write-heavy workloads with strict coherence."],
            snippetRefs: [
              { sourceSkillId: idA!, patternId: "cache", citationIndex: 0 },
              { sourceSkillId: idB!, patternId: "cache", citationIndex: 0 },
            ],
          },
        ],
      };

      const compiled = compileMergedPlaybook({
        loadedSkills: loaded,
        synthesis,
        outputSlug: "unified-cache",
        maxPatterns: 5,
      });

      expect(compiled.compiledPatterns.length).toBe(1);
      const md = compiled.compiledPatterns[0]!.markdown;
      expect(md).toContain(snippetA);
      expect(md).toContain(snippetB);
      expect(md).toContain("repo-a@aaaa1111:src/a_cache.rs");
      expect(md).toContain("repo-b@bbbb2222:src/b_cache.rs");
    } finally {
      rmSync(parentA, { recursive: true, force: true });
      rmSync(parentB, { recursive: true, force: true });
    }
  });
});
