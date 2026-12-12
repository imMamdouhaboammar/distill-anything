import { describe, expect, it } from "bun:test";
import { parse as parseYaml } from "yaml";
import { renderSkillIndex } from "../../src/stages/05-compiler/render-skill";
import type { RepoProfile } from "../../src/schemas/repo-profile";
import type { VerifiedPattern } from "../../src/schemas/novelty";

const mockProfile: RepoProfile = {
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

const mockPattern: VerifiedPattern = {
  groundingVerified: true,
  blindBaselineSummary: "Baseline uses standard async queue.",
  audit: {
    noveltyScore: 5,
    transferabilityScore: 4,
    antiTriggerQuality: "strict",
    verdict: "keep",
    reasoning: "Distinct lock-free ring buffer mechanism missed by baseline.",
  },
  pattern: {
    id: "pattern-1",
    title: "Partitioned Ring Buffer",
    category: "concurrency",
    maturityTag: "production_proven",
    evidenceStatus: "seen_explicit",
    problemStatement: "High contention on shared state causes tail-latency spikes.",
    naiveApproach: "Wrap every operation in a coarse-grained async mutex.",
    repoApproach: "Uses partitioned atomic slots with epoch reclamation.",
    tradeOffs: ["Increases memory footprint per shard"],
    whenToApply: ["When profiling shows lock contention across worker threads"],
    antiTriggers: ["Do not apply when concurrency is low"],
    citations: [
      {
        filePath: "src/core/mod1.ts",
        startLine: 10,
        endLine: 16,
        verbatimSnippet: "export function step(x: number): number { return x; }",
      },
    ],
    transferableRule: "Partition hot state by shard key.",
  },
};

function parseFrontmatter(markdown: string): { name: string; description: string } {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  if (!match?.[1]) throw new Error("SKILL.md has no frontmatter block");
  const parsed: unknown = parseYaml(match[1]);
  if (typeof parsed !== "object" || parsed === null) throw new Error("frontmatter is not a mapping");
  const record = parsed as Record<string, unknown>;
  if (typeof record.name !== "string" || typeof record.description !== "string") {
    throw new Error("frontmatter name/description are not strings");
  }
  return { name: record.name, description: record.description };
}

function expectedDescription(profile: RepoProfile, constraintSummary: string): string {
  return `Engineering playbook distilled from ${profile.repoName} (${profile.primaryLanguage}, ${profile.maturity.classification}). Use when designing or reviewing concurrency where ${constraintSummary}. Do NOT use when concurrency is low.`;
}

describe("SKILL.md YAML frontmatter serialization", () => {
  it("round-trips a description containing colon-space", () => {
    const constraint = "Constraint: high throughput is required under load";
    const { markdown } = renderSkillIndex({
      profile: mockProfile,
      operatingConstraints: [constraint],
      patterns: [mockPattern],
    });
    const frontmatter = parseFrontmatter(markdown);
    expect(frontmatter.name).toBe("engine");
    expect(frontmatter.description).toBe(expectedDescription(mockProfile, constraint));
  });

  it("round-trips a description containing quotes and a hash", () => {
    const constraint = 'Prefer the "fast" path #1 for reads';
    const { markdown } = renderSkillIndex({
      profile: mockProfile,
      operatingConstraints: [constraint],
      patterns: [mockPattern],
    });
    const frontmatter = parseFrontmatter(markdown);
    expect(frontmatter.description).toBe(expectedDescription(mockProfile, constraint));
  });

  it("round-trips a description containing Unicode and colon-space", () => {
    const constraint = "レイテンシ: 低い — café ☕ must stay fast";
    const { markdown } = renderSkillIndex({
      profile: mockProfile,
      operatingConstraints: [constraint],
      patterns: [mockPattern],
    });
    const frontmatter = parseFrontmatter(markdown);
    expect(frontmatter.description).toBe(expectedDescription(mockProfile, constraint));
  });

  it("round-trips a description containing a multiline value", () => {
    const profile: RepoProfile = { ...mockProfile, repoName: "eng\nine" };
    const constraint = "High reliability is required";
    const { markdown } = renderSkillIndex({
      profile,
      operatingConstraints: [constraint],
      patterns: [mockPattern],
    });
    const frontmatter = parseFrontmatter(markdown);
    expect(frontmatter.name).toBe("engine");
    expect(frontmatter.description).toBe(expectedDescription(profile, constraint));
  });
});
