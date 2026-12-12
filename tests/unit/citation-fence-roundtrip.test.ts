import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import { renderPatternFile } from "../../src/stages/05-compiler/render-pattern";
import {
  compileMergedPlaybook,
  loadDistilledSkills,
  parsePatternMarkdown,
} from "../../src/stages/06-merge/synthesize";
import { applyIncrementalDecisions } from "../../src/stages/update/incremental";
import type { MergeSynthesisOutput } from "../../src/schemas/merge";
import type { VerifiedPattern } from "../../src/schemas/novelty";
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


/**
 * A verified snippet that is itself Markdown documentation: it contains a
 * triple-backtick fenced block, a four-backtick fenced block (which itself
 * nests triple fences), and trailing prose after the fences. A fixed
 * triple-backtick evidence fence truncates this snippet at the first
 * embedded closing fence.
 */
const FENCE_SNIPPET = [
  "## Embedded heading must stay in evidence",
  "Render the example exactly as shown:",
  "",
  "```ts",
  "export const answer = 42;",
  "```",
  "",
  "A four-backtick fence can wrap triple fences:",
  "",
  "````md",
  "Some *markdown* with a nested fence:",
  "```",
  "nested();",
  "```",
  "````",
  "",
  "Trailing explanation after the fences must survive the round trip.",
].join("\n");

const SNIPPET_LINES = FENCE_SNIPPET.split("\n").length;
const START_LINE = 10;
const END_LINE = START_LINE + SNIPPET_LINES - 1;

function makeReport(skillSlug: string, repoName: string, commitSha: string, skillDir: string): DistillReport {
  return {
    version: "1.0",
    tool: "distill-anything",
    provider: "codex",
    profile: {
      source: `https://github.com/org/${repoName}`,
      repoName,
      skillSlug,
      commitSha,
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "markdown",
      languages: [{ language: "markdown", fileCount: 4, loc: 300, sharePercent: 100 }],
      totalFilesScanned: 4,
      skippedOversizedFiles: [],
      maturity: {
        classification: "production",
        hasCiWorkflows: true,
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

function makeFencePattern(): VerifiedPattern {
  return {
    groundingVerified: true,
    blindBaselineSummary: "Baseline quotes snippets without fence awareness.",
    audit: {
      noveltyScore: 4,
      transferabilityScore: 4,
      antiTriggerQuality: "adequate",
      verdict: "keep",
      reasoning: "Fence-safe evidence serialization is broadly reusable.",
    },
    pattern: {
      id: "fence-citation",
      title: "Fence-Safe Citation Pattern",
      category: "architecture",
      maturityTag: "experimental_technique",
      evidenceStatus: "seen_explicit",
      problemStatement: "Documentation snippets embed Markdown fences of their own.",
      naiveApproach: "Wrap every snippet in a fixed triple-backtick fence.",
      repoApproach: "Choose an evidence fence longer than any fence run inside the snippet.",
      tradeOffs: ["Slightly longer fences for fence-heavy snippets."],
      whenToApply: ["When cited source files contain Markdown code fences."],
      antiTriggers: ["Plain source code without embedded fences."],
      citations: [
        {
          filePath: "docs/guide.md",
          startLine: START_LINE,
          endLine: END_LINE,
          verbatimSnippet: FENCE_SNIPPET,
        },
      ],
      transferableRule: "Size serialized evidence fences beyond the longest embedded fence run.",
    },
  };
}

describe("citation fence round-trip (issue #73)", () => {
  test("compiler output reloaded by the merge reader keeps the full snippet and range", () => {
    const { markdown } = renderPatternFile(makeFencePattern(), "markdown");
    const report = makeReport("skill-a", "repo-a", "aaaa1111", "/tmp/unused");

    const parsed = parsePatternMarkdown(markdown, report, "01-fence-citation.md");

    expect(parsed.citations.length).toBe(1);
    expect(parsed.citations[0]?.verbatimSnippet).toBe(FENCE_SNIPPET);
    expect(parsed.citations[0]?.startLine).toBe(START_LINE);
    expect(parsed.citations[0]?.endLine).toBe(END_LINE);
  });

  test("ordinary legacy triple-backtick citations still parse exactly", () => {
    const legacy = `# Plain Pattern

- **Category**: \`architecture\`
- **Maturity**: \`production_proven\`
- **Evidence**: \`seen_explicit\`
- **Novelty Audit**: \`4/5\` (Transferability: \`4/5\`)

## Problem
Plain code citation.

## Default Approach (And Why It Breaks)
Ad-hoc quoting.

## Repository Pattern
Use the standard fence for plain code.

## Verified Source Evidence
**\`src/plain.ts\` (Lines 1–2)** · Commit \`aaaa1111\`
\`\`\`ts
export const plain = true;
export const alsoPlain = 1;
\`\`\`

## Trade-Offs
* None.

## When to Apply
* Plain citations.

## Anti-Triggers (Do NOT Apply When)
* Nothing.
`;
    const report = makeReport("skill-a", "repo-a", "aaaa1111", "/tmp/unused");

    const parsed = parsePatternMarkdown(legacy, report, "01-plain-pattern.md");

    expect(parsed.citations.length).toBe(1);
    expect(parsed.citations[0]?.verbatimSnippet).toBe(
      "export const plain = true;\nexport const alsoPlain = 1;",
    );
    expect(parsed.citations[0]?.startLine).toBe(1);
    expect(parsed.citations[0]?.endLine).toBe(2);
  });

  test("incremental update reload and re-render keeps the full snippet", async () => {
    const base = mkdtempSync(join(tmpdir(), "distill-fence-inc-"));
    try {
      const skillDir = join(base, "skill-a");
      const patternsDir = join(skillDir, "references", "patterns");
      mkdirSync(patternsDir, { recursive: true });

      const report = makeReport("skill-a", "repo-a", "aaaa1111", skillDir);
      writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));
      writeFileSync(join(skillDir, "SKILL.md"), `---\nname: skill-a\ndescription: test\n---\n# skill-a\n`);

      const { markdown } = renderPatternFile(makeFencePattern(), "markdown");
      writeFileSync(join(patternsDir, "01-fence-citation.md"), markdown);

      const applied = await applyIncrementalDecisions({
        scanLlmCall: fakeInjectionScanLlm,
        outSkillDir: skillDir,
        report,
        fromSha: "aaaa1111",
        toSha: "bbbb2222",
        analysisRoot: base,
        decisions: {
          promotions: [{ patternId: "fence-citation", reason: "Promoted after fence fix validation." }],
          deprecations: [],
          additions: [],
        },
        judgeModelId: "codex:default",
        budget: new BudgetLedger(1.0),
        minNovelty: 4,
        skipNovelty: true,
      });
      expect(applied.promoted).toBe(1);

      const rerendered = readFileSync(join(patternsDir, "01-fence-citation.md"), "utf8");
      const parsed = parsePatternMarkdown(rerendered, report, "01-fence-citation.md");
      expect(parsed.citations.length).toBe(1);
      expect(parsed.citations[0]?.verbatimSnippet).toBe(FENCE_SNIPPET);
      expect(parsed.citations[0]?.startLine).toBe(START_LINE);
      expect(parsed.citations[0]?.endLine).toBe(END_LINE);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("merged playbook rendering keeps the full snippet behind a longer fence", () => {
    const parent = mkdtempSync(join(tmpdir(), "distill-fence-merge-"));
    try {
      const writeSkill = (slug: string, repoName: string, sha: string, vp: VerifiedPattern) => {
        const skillDir = join(parent, slug);
        const patternsDir = join(skillDir, "references", "patterns");
        mkdirSync(patternsDir, { recursive: true });
        const report = makeReport(slug, repoName, sha, skillDir);
        writeFileSync(join(skillDir, "distill-report.json"), JSON.stringify(report, null, 2));
        writeFileSync(
          join(skillDir, "SKILL.md"),
          `---\nname: ${slug}\ndescription: Test skill\n---\n\n# ${repoName}\n`,
        );
        const { markdown } = renderPatternFile(vp, "markdown");
        writeFileSync(join(patternsDir, `01-${vp.pattern.id}.md`), markdown);
      };

      writeSkill("skill-a", "repo-a", "aaaa1111", makeFencePattern());

      const plain = makeFencePattern();
      plain.pattern = {
        ...plain.pattern,
        id: "plain-pattern",
        title: "Plain Pattern",
        citations: [
          {
            filePath: "src/plain.ts",
            startLine: 1,
            endLine: 1,
            verbatimSnippet: "export const plain = true;",
          },
        ],
      };
      writeSkill("skill-b", "repo-b", "bbbb2222", plain);

      const loadedSkills = loadDistilledSkills([parent]);
      const synthesis: MergeSynthesisOutput = {
        operatingConstraints: ["Deterministic documentation builds"],
        mergedPatterns: [
          {
            id: "fence-safe-evidence",
            title: "Fence-Safe Evidence",
            category: "architecture",
            maturityTag: "production_proven",
            noveltyScore: 4,
            transferabilityScore: 4,
            consensusCount: 2,
            problemStatement: "Documentation snippets embed Markdown fences of their own.",
            naiveApproach: "Wrap every snippet in a fixed triple-backtick fence.",
            repoApproach: "Choose an evidence fence longer than any fence run inside the snippet.",
            transferableRule: "Size serialized evidence fences beyond the longest embedded fence run.",
            tradeOffs: ["Slightly longer fences for fence-heavy snippets."],
            whenToApply: ["When cited source files contain Markdown code fences."],
            antiTriggers: ["Plain source code without embedded fences."],
            snippetRefs: [
              { sourceSkillId: "skill-a", patternId: "fence-citation", citationIndex: 0 },
              { sourceSkillId: "skill-b", patternId: "plain-pattern", citationIndex: 0 },
            ],
          },
        ],
      };

      const compiled = compileMergedPlaybook({
        loadedSkills,
        synthesis,
        outputSlug: "unified-docs",
        maxPatterns: 5,
      });

      expect(compiled.compiledPatterns.length).toBe(1);
      const mergedMd = compiled.compiledPatterns[0]?.markdown ?? "";
      expect(mergedMd).toContain(FENCE_SNIPPET);
      // The evidence fence must be longer than the snippet's longest run (4).
      expect(mergedMd).toContain("`````markdown");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
