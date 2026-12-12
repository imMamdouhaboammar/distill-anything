import { describe, expect, it } from "bun:test";
import { parse as parseYaml } from "yaml";
import {
  aggregateAntiTriggerClauses,
  buildRoutingIndex,
  type RouteAwayPatternInput,
} from "../../src/stages/05-compiler/route-away";
import { renderSkillIndex } from "../../src/stages/05-compiler/render-skill";
import { compileMergedPlaybook } from "../../src/stages/06-merge/synthesize";
import { applyRoutingSummaryToRegistry } from "../../src/stages/publish/publisher";
import type { RepoProfile } from "../../src/schemas/repo-profile";
import type { VerifiedPattern } from "../../src/schemas/novelty";
import type { LoadedSkill, MergeSynthesisOutput } from "../../src/schemas/merge";
import type { DistillReport } from "../../src/schemas/report";

const profile: RepoProfile = {
  source: "https://github.com/example/engine",
  repoName: "engine",
  skillSlug: "engine",
  commitSha: "abcdef1234567890",
  subpath: ".",
  analyzedAt: new Date().toISOString(),
  primaryLanguage: "typescript",
  languages: [{ language: "typescript", fileCount: 10, loc: 1200, sharePercent: 100 }],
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
};

function routePattern(overrides: Partial<RouteAwayPatternInput> = {}): RouteAwayPatternInput {
  return {
    id: "bounded-queue",
    title: "Bounded Queue Backpressure",
    category: "concurrency",
    whenToApply: ["Producer consumer pipelines with bursty traffic"],
    antiTriggers: ["When every event must be buffered regardless of memory"],
    reference: "references/patterns/01-bounded-queue.md",
    ...overrides,
  };
}

function verified(overrides: Partial<VerifiedPattern["pattern"]> = {}): VerifiedPattern {
  return {
    groundingVerified: true,
    blindBaselineSummary: "baseline",
    audit: {
      noveltyScore: 5,
      transferabilityScore: 4,
      antiTriggerQuality: "strict",
      verdict: "keep",
      reasoning: "Distinct mechanism.",
    },
    pattern: {
      id: "bounded-queue",
      title: "Bounded Queue Backpressure",
      category: "concurrency",
      maturityTag: "production_proven",
      evidenceStatus: "seen_explicit",
      problemStatement: "Unbounded queues cause memory exhaustion under slow consumers.",
      naiveApproach: "Push into an unbounded array and hope consumers catch up.",
      repoApproach: "Reject enqueue at capacity so producers observe backpressure.",
      tradeOffs: ["Callers handle rejected writes", "Fixed memory footprint"],
      whenToApply: ["Producer consumer pipelines with bursty traffic"],
      antiTriggers: ["When every event must be buffered regardless of memory", "Single-item state"],
      citations: [{ filePath: "src/queue.ts", startLine: 1, endLine: 3, verbatimSnippet: "export const x = 1;" }],
      transferableRule: "Signal backpressure when queue capacity is reached.",
      ...overrides,
    },
  };
}

describe("route-away linking", () => {
  it("links an anti-trigger to the same-category pattern whose trigger matches it", () => {
    const index = buildRoutingIndex([
      routePattern(),
      routePattern({
        id: "durable-event-log",
        title: "Durable Event Log",
        whenToApply: ["Every event must be retained in memory until acknowledged"],
        antiTriggers: ["Lossy telemetry where drops are acceptable"],
        reference: "references/patterns/02-durable-event-log.md",
      }),
    ]);

    const route = index.patterns[0]?.routes[0];
    expect(route?.insteadUsePatternId).toBe("durable-event-log");
    expect(route?.insteadUseReference).toBe("references/patterns/02-durable-event-log.md");
    expect(route?.reason).toBe("trigger-overlap");
  });

  it("does not link across categories or to a target blocked by the same condition", () => {
    const crossCategory = buildRoutingIndex([
      routePattern(),
      routePattern({
        id: "memory-log",
        title: "Memory Log",
        category: "memory_performance",
        whenToApply: ["Every event must be retained in memory until acknowledged"],
        antiTriggers: ["Lossy telemetry where drops are acceptable"],
        reference: "references/patterns/02-memory-log.md",
      }),
    ]);
    expect(crossCategory.patterns[0]?.routes[0]?.insteadUsePatternId).toBeNull();

    const blockedTarget = buildRoutingIndex([
      routePattern(),
      routePattern({
        id: "also-buffered",
        title: "Also Buffered",
        whenToApply: ["Every event must be retained in memory until acknowledged"],
        antiTriggers: ["Every event must be buffered regardless of memory pressure"],
        reference: "references/patterns/02-also-buffered.md",
      }),
    ]);
    expect(blockedTarget.patterns[0]?.routes[0]?.insteadUsePatternId).toBeNull();
    expect(blockedTarget.patterns[0]?.routes[0]?.reason).toBe("unlinked");
  });

  it("aggregates anti-trigger clauses deterministically with dedupe, specificity order, and a cap", () => {
    const clauses = aggregateAntiTriggerClauses([
      routePattern({
        antiTriggers: [
          "Do not apply when concurrency is low",
          "When concurrency is low.",
          "Small scripts",
          "Fewer than 100 independent tasks with strict latency",
          "Single-threaded event loops",
          "Cold initialization paths",
          "Write-once data that is never re-read",
        ],
      }),
    ]);

    expect(clauses).toHaveLength(5);
    expect(clauses[0]).toContain("100 independent tasks");
    expect(clauses.filter((c) => c.toLowerCase().includes("concurrency is low"))).toHaveLength(1);
  });
});

describe("skill rendering with route-away metadata", () => {
  it("renders negative triggering, anti-triggers frontmatter, and an Instead Use column", () => {
    const { markdown, routingIndex } = renderSkillIndex({
      profile,
      operatingConstraints: ["Sub-millisecond p99 latency under load"],
      patterns: [
        verified(),
        verified({
          id: "durable-event-log",
          title: "Durable Event Log",
          whenToApply: ["Every event must be retained in memory until acknowledged"],
          antiTriggers: ["Lossy telemetry where drops are acceptable", "Short-lived one-shot links"],
          transferableRule: "Persist every event until acknowledgement before trimming the log.",
        }),
      ],
    });

    expect(markdown).toContain("Do NOT use when every event must be buffered regardless of memory");
    expect(markdown).toContain("instead use Durable Event Log");
    expect(markdown).toContain("| Pattern | Category | Load When (Trigger) | Skip When (Anti-Trigger) | Instead Use | Reference |");
    expect(markdown).toContain("[Durable Event Log](references/patterns/02-durable-event-log.md)");
    expect(routingIndex.patterns[0]?.routes[0]?.insteadUsePatternId).toBe("durable-event-log");

    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(markdown)?.[1] ?? "";
    const parsed = parseYaml(frontmatter) as { description: string; "anti-triggers"?: string[] };
    expect(parsed.description).toContain("Do NOT use when");
    expect(parsed["anti-triggers"]?.[0]).toContain("every event");
  });

  it("single-pattern skills gain only the Instead Use column with an unlinked dash", () => {
    const { markdown } = renderSkillIndex({
      profile,
      operatingConstraints: ["High reliability"],
      patterns: [verified()],
    });
    const row = markdown.split("\n").find((line) => line.includes("references/patterns/01-bounded-queue.md"));
    expect(row?.split("|").length).toBe(8); // leading/trailing empty + 6 cells
    expect(row).toContain("| — |");
  });

  it("patterns without anti-triggers leave the description unchanged", () => {
    const { markdown, routingIndex } = renderSkillIndex({
      profile,
      operatingConstraints: ["High reliability"],
      patterns: [verified({ antiTriggers: [] })],
    });
    expect(markdown).not.toContain("Do NOT use when");
    expect(markdown).not.toContain("anti-triggers:");
    expect(routingIndex.antiTriggers).toEqual([]);
  });

  it("keeps the 1,200-token cap with many routed patterns", () => {
    const patterns = Array.from({ length: 12 }, (_, i) =>
      verified({
        id: `pattern-${i + 1}`,
        title: `Routed Pattern Number ${i + 1}`,
        whenToApply: [`When workload class ${i + 1} has sustained concurrent pressure across workers`],
        antiTriggers: [`When workload class ${i + 1} is a small one-off script`, "Single-item state"],
        transferableRule: `Apply routed pattern ${i + 1} only under its measured workload class.`,
      }),
    );
    const { tokenCount } = renderSkillIndex({
      profile,
      operatingConstraints: ["Sub-millisecond p99 latency under 10k concurrent streams"],
      patterns,
    });
    expect(tokenCount).toBeLessThanOrEqual(1200);
  });
});

function loadedSkill(slug: string, patternId: string): LoadedSkill {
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
      primaryLanguage: "rust",
      languages: [{ language: "rust", fileCount: 1, loc: 10, sharePercent: 100 }],
      totalFilesScanned: 1,
      skippedOversizedFiles: [],
      maturity: profile.maturity,
    },
    outputPath: `/tmp/${slug}`,
    groundingMode: "verified_disk",
    totalCandidatesExtracted: 1,
    groundingFailures: 0,
    patternsKept: 1,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0,
    skillIndexTokens: 100,
  };
  return {
    sourceSkillId: slug,
    skillDir: `/tmp/${slug}`,
    report,
    patterns: [
      {
        sourceSkillId: slug,
        sourceRepoName: slug,
        sourceUrl: `https://github.com/org/${slug}`,
        sourceCommitSha: "aaaa1111",
        patternId,
        title: patternId,
        category: "concurrency",
        maturityTag: "production_proven",
        evidenceStatus: "seen_explicit",
        noveltyAuditStatus: "evaluated",
        noveltyScore: 5,
        transferabilityScore: 5,
        problemStatement: "Contention stalls workers.",
        naiveApproach: "Use one global lock.",
        repoApproach: "Use the fixture mechanism.",
        transferableRule: "Use the fixture mechanism under contention.",
        tradeOffs: ["More complexity"],
        whenToApply: ["High-throughput hot paths"],
        antiTriggers: ["Cold paths"],
        citations: [{ filePath: "src/lib.rs", startLine: 1, endLine: 2, commitSha: "aaaa1111", verbatimSnippet: "pub fn x() {}", fenceLang: "rust" }],
      },
    ],
  };
}

describe("merged route-away index", () => {
  it("emits routing metadata and an Instead Use column for merged skills", () => {
    const synthesis: MergeSynthesisOutput = {
      operatingConstraints: ["High-throughput low-latency systems"],
      mergedPatterns: [
        {
          id: "bounded-queue",
          title: "Bounded Queue Backpressure",
          category: "concurrency",
          maturityTag: "production_proven",
          noveltyScore: 5,
          transferabilityScore: 5,
          consensusCount: 1,
          problemStatement: "Unbounded queues exhaust memory.",
          naiveApproach: "Use an unbounded queue.",
          repoApproach: "Reject at capacity.",
          transferableRule: "Signal backpressure at capacity.",
          tradeOffs: ["Callers handle rejects"],
          whenToApply: ["Bursty producer consumer pipelines"],
          antiTriggers: ["When every event must be buffered regardless of memory"],
          snippetRefs: [{ sourceSkillId: "skill-a", patternId: "queue", citationIndex: 0 }],
        },
        {
          id: "durable-event-log",
          title: "Durable Event Log",
          category: "concurrency",
          maturityTag: "production_proven",
          noveltyScore: 4,
          transferabilityScore: 5,
          consensusCount: 1,
          problemStatement: "Events are lost before acknowledgement.",
          naiveApproach: "Keep events only in memory.",
          repoApproach: "Persist until acknowledgement.",
          transferableRule: "Persist every event until acknowledgement.",
          tradeOffs: ["More storage writes"],
          whenToApply: ["Every event must be retained in memory until acknowledged"],
          antiTriggers: ["Lossy telemetry where drops are acceptable"],
          snippetRefs: [{ sourceSkillId: "skill-b", patternId: "log", citationIndex: 0 }],
        },
      ],
    };

    const compiled = compileMergedPlaybook({
      loadedSkills: [loadedSkill("skill-a", "queue"), loadedSkill("skill-b", "log")],
      synthesis,
      outputSlug: "unified",
      maxPatterns: 10,
    });

    expect(compiled.skillMd).toContain("Instead Use");
    expect(compiled.skillMd).toContain("Do NOT use when every event must be buffered regardless of memory");
    expect(compiled.routingIndex.patterns[0]?.routes[0]?.insteadUsePatternId).toBe("durable-event-log");
    expect(compiled.routingIndex.antiTriggerSummary).toContain("instead use Durable Event Log");
  });
});

describe("registry routing summary", () => {
  it("injects anti-trigger summary into the matching registry entry", () => {
    const routingIndex = buildRoutingIndex([
      routePattern(),
      routePattern({
        id: "durable-event-log",
        title: "Durable Event Log",
        whenToApply: ["Every event must be retained in memory until acknowledged"],
        antiTriggers: ["Lossy telemetry where drops are acceptable"],
        reference: "references/patterns/02-durable-event-log.md",
      }),
    ]);
    const registry = { totalSkills: 1, skills: [{ slug: "engine", description: "old" }] };
    const updated = applyRoutingSummaryToRegistry(registry, "engine", routingIndex);
    expect(updated).toBe(true);
    expect(registry.skills[0]).toMatchObject({
      antiTriggerSummary: expect.stringContaining("Do NOT use when every event"),
    });
  });
});
