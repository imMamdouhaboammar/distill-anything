import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetExceededError, BudgetLedger } from "../../src/core/budget";
import { formatNumberedLines } from "../../src/core/tokens";
import {
  DocClaimsOutputSchema,
  type DocConflictFinding,
} from "../../src/schemas/doc-conflicts";
import { DistillReportSchema, type StageCost } from "../../src/schemas/report";
import type { SignalBundle, SignalFile } from "../../src/schemas/signal-bundle";
import { renderSkillIndex } from "../../src/stages/05-compiler/render-skill";
import {
  mineDocConflicts,
  selectCodeEvidence,
  verifyQuoteOnDisk,
} from "../../src/stages/03-miner/doc-conflicts";

// Issue #207: doc claims from the architecture-doc bucket are confronted
// with code evidence. Contradictions become verified findings (code wins,
// doc flagged stale); both citations must verify verbatim on disk or the
// claim degrades to unverifiable. Findings never enter novelty gating.

const root = mkdtempSync(join(tmpdir(), "distill-doc-conflicts-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const README = [
  "# Widget Engine",
  "",
  "The default request timeout is 30 seconds for every call.",
  "Retries are disabled unless the caller opts in explicitly.",
  "The engine guarantees at-most-once delivery for all messages.",
].join("\n");

const CLIENT = [
  "export const DEFAULT_TIMEOUT_MS = 5000;",
  "",
  "export function sendWithRetry(msg: string): void {",
  "  // retries happen automatically up to 3 attempts",
  "  for (let attempt = 0; attempt < 3; attempt++) {",
  "    deliver(msg);",
  "  }",
  "}",
].join("\n");

mkdirSync(join(root, "src"), { recursive: true });
writeFileSync(join(root, "README.md"), README);
writeFileSync(join(root, "src/client.ts"), CLIENT);

function docFile(path: string, content: string): SignalFile {
  return {
    path,
    bucket: "architecture_doc",
    language: "markdown",
    score: 5,
    fanIn: 0,
    tokenCount: 10,
    truncated: false,
    numberedContent: formatNumberedLines(content),
  };
}

function coreFile(path: string, content: string): SignalFile {
  return {
    path,
    bucket: "core_architecture",
    language: "typescript",
    score: 1,
    fanIn: 1,
    tokenCount: 10,
    truncated: false,
    numberedContent: formatNumberedLines(content),
  };
}

function makeBundle(files: SignalFile[]): SignalBundle {
  return {
    profile: {
      source: root,
      repoName: "widget-engine",
      skillSlug: "widget-engine",
      commitSha: null,
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: 2, loc: 100, sharePercent: 100 }],
      totalFilesScanned: 2,
      skippedOversizedFiles: [],
      maturity: {
        classification: "production",
        hasCiWorkflows: false,
        hasBenchmarks: false,
        hasStrictTyping: true,
        testToSourceRatio: 0,
        experimentalMarkersPerKloc: 0,
      },
    },
    totalTokens: 20,
    files,
    commits: [],
  };
}

const costFor = (stage: StageCost["stage"]): StageCost => ({
  stage,
  model: "codex:fake",
  inputTokens: 10,
  outputTokens: 10,
  costUsd: 0,
  durationMs: 1,
});

interface FakePlan {
  claims: unknown;
  verdicts?: Record<string, unknown>;
  throwBudgetOnVerdict?: boolean;
}

function fakeLlm(plan: FakePlan, calls: string[]) {
  return async (params: { stage: string; prompt: string }) => {
    calls.push(params.stage);
    if (params.stage === "doc_claims") {
      return { object: plan.claims, cost: costFor("doc_claims") };
    }
    if (plan.throwBudgetOnVerdict) {
      throw new BudgetExceededError(9.99, 0.02, 10);
    }
    const verdict = Object.entries(plan.verdicts ?? {}).find(([key]) =>
      params.prompt.includes(key),
    )?.[1];
    if (!verdict) throw new Error(`No fake verdict for prompt: ${params.prompt.slice(0, 80)}`);
    return { object: verdict, cost: costFor("doc_conflict") };
  };
}

const TIMEOUT_CLAIM = {
  claim: "The default request timeout is 30 seconds.",
  quote: "The default request timeout is 30 seconds for every call.",
  docFile: "README.md",
  docLine: 3,
};

const RETRY_CLAIM = {
  claim: "Retries are disabled unless the caller opts in.",
  quote: "Retries are disabled unless the caller opts in explicitly.",
  docFile: "README.md",
  docLine: 4,
};

describe("DocClaimsOutputSchema (issue #207)", () => {
  it("accepts checkable claims and rejects trivial quotes", () => {
    expect(DocClaimsOutputSchema.safeParse({ claims: [TIMEOUT_CLAIM] }).success).toBe(true);
    expect(
      DocClaimsOutputSchema.safeParse({
        claims: [{ ...TIMEOUT_CLAIM, quote: "timeout" }],
      }).success,
    ).toBe(false);
  });
});

describe("verifyQuoteOnDisk (issue #207)", () => {
  it("verifies a quote and corrects a drifted line number", () => {
    const verified = verifyQuoteOnDisk(root, "README.md", TIMEOUT_CLAIM.quote, 99);
    expect(verified?.line).toBe(3);
    expect(verified?.quote).toContain("30 seconds");
  });

  it("rejects quotes that are not on disk and paths escaping the root", () => {
    expect(verifyQuoteOnDisk(root, "README.md", "The default timeout is 60 seconds.", 3)).toBeUndefined();
    expect(verifyQuoteOnDisk(root, "../outside.md", TIMEOUT_CLAIM.quote, 1)).toBeUndefined();
  });
});

describe("selectCodeEvidence (issue #207)", () => {
  it("selects core files matching claim terms and numbers", () => {
    const bundle = makeBundle([docFile("README.md", README), coreFile("src/client.ts", CLIENT)]);
    const evidence = selectCodeEvidence("The default request timeout is 30 seconds.", bundle);
    expect(evidence.map((e) => e.path)).toEqual(["src/client.ts"]);
    expect(evidence[0]?.excerpt).toContain("DEFAULT_TIMEOUT_MS = 5000");
  });

  it("returns no evidence when no core file mentions the claim terms", () => {
    const bundle = makeBundle([docFile("README.md", README), coreFile("src/client.ts", CLIENT)]);
    expect(selectCodeEvidence("The engine guarantees at-most-once delivery.", bundle)).toEqual([]);
  });
});

describe("mineDocConflicts (issue #207)", () => {
  it("turns a contradicted claim into a finding with both citations verified", async () => {
    const calls: string[] = [];
    const bundle = makeBundle([docFile("README.md", README), coreFile("src/client.ts", CLIENT)]);
    const result = await mineDocConflicts({
      bundle,
      analysisRoot: root,
      modelId: "codex:fake",
      budget: new BudgetLedger(50),
      llmCall: fakeLlm(
        {
          claims: { claims: [{ ...TIMEOUT_CLAIM, docLine: 42 }] },
          verdicts: {
            "30 seconds": {
              verdict: "contradicted",
              codeEvidence: {
                file: "src/client.ts",
                line: 1,
                excerpt: "export const DEFAULT_TIMEOUT_MS = 5000;",
              },
              reasoning: "The code default is 5000 ms, not 30 seconds.",
            },
          },
        },
        calls,
      ) as never,
    });
    expect(calls).toEqual(["doc_claims", "doc_conflict"]);
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.docCitation).toMatchObject({ file: "README.md", line: 3 });
    expect(finding.docCitation.quote).toContain("30 seconds");
    expect(finding.codeCitation).toMatchObject({ file: "src/client.ts", line: 1 });
    expect(finding.codeCitation.excerpt).toContain("5000");
    expect(result.stats).toEqual({ claimsChecked: 1, supported: 0, unverifiable: 0 });
  });

  it("records supported claims without findings", async () => {
    const bundle = makeBundle([docFile("README.md", README), coreFile("src/client.ts", CLIENT)]);
    const result = await mineDocConflicts({
      bundle,
      analysisRoot: root,
      modelId: "codex:fake",
      budget: new BudgetLedger(50),
      llmCall: fakeLlm(
        {
          claims: { claims: [RETRY_CLAIM] },
          verdicts: {
            "Retries are disabled": {
              verdict: "supported",
              codeEvidence: {
                file: "src/client.ts",
                line: 3,
                excerpt: "export function sendWithRetry(msg: string): void {",
              },
              reasoning: "Retry behavior is opt-in via sendWithRetry.",
            },
          },
        },
        [],
      ) as never,
    });
    expect(result.findings).toEqual([]);
    expect(result.stats).toEqual({ claimsChecked: 1, supported: 1, unverifiable: 0 });
  });

  it("drops claims whose quote is not on disk before any verdict call", async () => {
    const calls: string[] = [];
    const bundle = makeBundle([docFile("README.md", README), coreFile("src/client.ts", CLIENT)]);
    const result = await mineDocConflicts({
      bundle,
      analysisRoot: root,
      modelId: "codex:fake",
      budget: new BudgetLedger(50),
      llmCall: fakeLlm(
        {
          claims: {
            claims: [
              {
                claim: "The default timeout is 60 seconds.",
                quote: "The default timeout is 60 seconds for every call.",
                docFile: "README.md",
                docLine: 3,
              },
            ],
          },
        },
        calls,
      ) as never,
    });
    expect(calls).toEqual(["doc_claims"]);
    expect(result.findings).toEqual([]);
    expect(result.stats.claimsChecked).toBe(0);
  });

  it("degrades a contradicted verdict with fabricated code evidence to unverifiable", async () => {
    const bundle = makeBundle([docFile("README.md", README), coreFile("src/client.ts", CLIENT)]);
    const result = await mineDocConflicts({
      bundle,
      analysisRoot: root,
      modelId: "codex:fake",
      budget: new BudgetLedger(50),
      llmCall: fakeLlm(
        {
          claims: { claims: [TIMEOUT_CLAIM] },
          verdicts: {
            "30 seconds": {
              verdict: "contradicted",
              codeEvidence: {
                file: "src/client.ts",
                line: 1,
                excerpt: "export const DEFAULT_TIMEOUT_MS = 999999;",
              },
              reasoning: "Fabricated excerpt.",
            },
          },
        },
        [],
      ) as never,
    });
    expect(result.findings).toEqual([]);
    expect(result.stats).toEqual({ claimsChecked: 1, supported: 0, unverifiable: 1 });
  });

  it("marks claims unverifiable without a verdict call when no code evidence matches", async () => {
    const calls: string[] = [];
    const bundle = makeBundle([docFile("README.md", README), coreFile("src/client.ts", CLIENT)]);
    const result = await mineDocConflicts({
      bundle,
      analysisRoot: root,
      modelId: "codex:fake",
      budget: new BudgetLedger(50),
      llmCall: fakeLlm(
        {
          claims: {
            claims: [
              {
                claim: "The engine guarantees at-most-once delivery.",
                quote: "The engine guarantees at-most-once delivery for all messages.",
                docFile: "README.md",
                docLine: 5,
              },
            ],
          },
        },
        calls,
      ) as never,
    });
    expect(calls).toEqual(["doc_claims"]);
    expect(result.stats).toEqual({ claimsChecked: 1, supported: 0, unverifiable: 1 });
  });

  it("makes no LLM calls when the bundle has no docs", async () => {
    const calls: string[] = [];
    const bundle = makeBundle([coreFile("src/client.ts", CLIENT)]);
    const result = await mineDocConflicts({
      bundle,
      analysisRoot: root,
      modelId: "codex:fake",
      budget: new BudgetLedger(50),
      llmCall: fakeLlm({ claims: { claims: [] } }, calls) as never,
    });
    expect(calls).toEqual([]);
    expect(result.findings).toEqual([]);
    expect(result.stats).toEqual({ claimsChecked: 0, supported: 0, unverifiable: 0 });
  });

  it("keeps partial findings and flags the skip when the budget runs out mid-pass", async () => {
    const bundle = makeBundle([docFile("README.md", README), coreFile("src/client.ts", CLIENT)]);
    const result = await mineDocConflicts({
      bundle,
      analysisRoot: root,
      modelId: "codex:fake",
      budget: new BudgetLedger(50),
      llmCall: fakeLlm(
        { claims: { claims: [TIMEOUT_CLAIM] }, throwBudgetOnVerdict: true },
        [],
      ) as never,
    });
    expect(result.skippedForBudget).toBe(true);
    expect(result.findings).toEqual([]);
  });
});

describe("renderSkillIndex doc conflicts (issue #207)", () => {
  const finding: DocConflictFinding = {
    claim: "The default request timeout is 30 seconds.",
    docCitation: {
      file: "README.md",
      line: 3,
      quote: "The default request timeout is 30 seconds for every call.",
    },
    codeCitation: {
      file: "src/client.ts",
      line: 1,
      excerpt: "export const DEFAULT_TIMEOUT_MS = 5000;",
    },
    reasoning: "The code default is 5000 ms, not 30 seconds.",
  };

  it("renders a Documentation Conflicts section with both citations", () => {
    const bundle = makeBundle([]);
    const { markdown } = renderSkillIndex({
      profile: bundle.profile,
      operatingConstraints: ["low latency"],
      patterns: [],
      docConflicts: [finding],
    });
    expect(markdown).toContain("## Documentation Conflicts");
    expect(markdown).toContain("README.md:3");
    expect(markdown).toContain("src/client.ts:1");
    expect(markdown).toContain("5000");
  });

  it("omits the section entirely when there are no findings", () => {
    const bundle = makeBundle([]);
    const without = renderSkillIndex({
      profile: bundle.profile,
      operatingConstraints: ["low latency"],
      patterns: [],
    });
    const empty = renderSkillIndex({
      profile: bundle.profile,
      operatingConstraints: ["low latency"],
      patterns: [],
      docConflicts: [],
    });
    expect(empty.markdown).toBe(without.markdown);
    expect(without.markdown).not.toContain("Documentation Conflicts");
  });

  it("keeps SKILL.md within the 1,200-token cap with many findings", () => {
    const bundle = makeBundle([]);
    const findings = Array.from({ length: 12 }, (_, i) => ({
      ...finding,
      claim: `Claim number ${i} about timeouts retries limits defaults and configuration behavior in the engine.`,
      reasoning: `Reasoning ${i}: the code enforces a materially different value than the documentation states.`,
    }));
    const { tokenCount } = renderSkillIndex({
      profile: bundle.profile,
      operatingConstraints: ["low latency"],
      patterns: [],
      docConflicts: findings,
    });
    expect(tokenCount).toBeLessThanOrEqual(1200);
  });
});

describe("report shape (issue #207)", () => {
  it("parses reports with doc conflicts and the new stage costs, and old reports without them", () => {
    const bundle = makeBundle([]);
    const base = {
      version: "1.0" as const,
      profile: bundle.profile,
      outputPath: "/tmp/skill",
      totalCandidatesExtracted: 0,
      groundingFailures: 0,
      patternsKept: 0,
      patternsDropped: [],
      costs: [costFor("doc_claims"), costFor("doc_conflict")],
      totalCostUsd: 0,
      skillIndexTokens: 0,
    };
    expect(DistillReportSchema.safeParse(base).success).toBe(true);
    expect(
      DistillReportSchema.safeParse({
        ...base,
        docConflicts: [
          {
            claim: "The default request timeout is 30 seconds.",
            docCitation: { file: "README.md", line: 3, quote: "The default request timeout is 30 seconds for every call." },
            codeCitation: { file: "src/client.ts", line: 1, excerpt: "export const DEFAULT_TIMEOUT_MS = 5000;" },
            reasoning: "The code default is 5000 ms, not 30 seconds.",
          },
        ],
        docClaimsChecked: 3,
        docClaimsUnverifiable: 1,
      }).success,
    ).toBe(true);
  });
});
