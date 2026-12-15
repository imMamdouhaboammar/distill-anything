import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliRepoOptionsSchema } from "../../src/cli/args";
import { BudgetExceededError, BudgetLedger } from "../../src/core/budget";
import { DistillReportSchema } from "../../src/schemas/report";
import type { CandidatePattern } from "../../src/schemas/pattern";
import type { SignalBundle, SignalFile } from "../../src/schemas/signal-bundle";
import { dedupePatterns, partitionCoreFiles } from "../../src/stages/03-miner/cluster";
import { GroundingFailureError, minePatterns } from "../../src/stages/03-miner/extract";

let fixtureDir: string;

const AUTH_SNIPPET = [
  "export function issueSession(userId: string): string {",
  "  const token = randomToken();",
  "  sessions.set(token, { userId, issuedAt: Date.now() });",
  "  return token;",
  "}",
].join("\n");

const BILLING_SNIPPET = [
  "export function chargeCard(amountCents: number): boolean {",
  "  if (amountCents <= 0) return false;",
  "  ledger.push({ amountCents, at: Date.now() });",
  "  return true;",
  "}",
].join("\n");

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "distill-cluster-"));
  mkdirSync(join(fixtureDir, "src/auth"), { recursive: true });
  mkdirSync(join(fixtureDir, "src/billing"), { recursive: true });
  writeFileSync(join(fixtureDir, "src/auth/login.ts"), `${AUTH_SNIPPET}\n`);
  writeFileSync(join(fixtureDir, "src/auth/session.ts"), "export const sessions = new Map();\n");
  writeFileSync(join(fixtureDir, "src/auth/tokens.ts"), "export function randomToken(): string { return 't'; }\n");
  writeFileSync(join(fixtureDir, "src/billing/charge.ts"), `${BILLING_SNIPPET}\n`);
  writeFileSync(join(fixtureDir, "src/billing/refund.ts"), "export const ledger: unknown[] = [];\n");
  writeFileSync(join(fixtureDir, "src/billing/invoice.ts"), "export function invoiceTotal(): number { return 0; }\n");
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function makeFile(path: string): SignalFile {
  return {
    path,
    bucket: "core_architecture",
    language: "typescript",
    score: 1,
    fanIn: 1,
    tokenCount: 10,
    truncated: false,
    numberedContent: `1: // ${path}`,
  };
}

function makePattern(overrides: Partial<CandidatePattern>): CandidatePattern {
  return {
    id: "session-token-issuance",
    title: "Session Token Issuance With Server-Side Registry",
    category: "state_management",
    maturityTag: "production_proven",
    evidenceStatus: "seen_explicit",
    problemStatement: "Stateless tokens cannot be revoked before expiry when a session is compromised.",
    naiveApproach: "Issue signed tokens and verify the signature only, with no server-side session record.",
    repoApproach: "Issues an opaque random token and records it in a server-side session registry at issuance.",
    tradeOffs: ["Requires shared session storage", "Adds a lookup per request"],
    whenToApply: ["Systems needing immediate session revocation"],
    antiTriggers: ["Fully stateless edge APIs", "Short-lived one-shot links"],
    citations: [
      { filePath: "src/auth/login.ts", startLine: 1, endLine: 5, verbatimSnippet: AUTH_SNIPPET },
    ],
    transferableRule: "Record opaque session tokens server-side at issuance so revocation is a registry delete.",
    ...overrides,
  };
}

function makeBillingPattern(overrides: Partial<CandidatePattern> = {}): CandidatePattern {
  return makePattern({
    id: "guarded-card-charge",
    title: "Guarded Card Charge With Append-Only Ledger",
    category: "error_resilience",
    citations: [
      { filePath: "src/billing/charge.ts", startLine: 1, endLine: 5, verbatimSnippet: BILLING_SNIPPET },
    ],
    ...overrides,
  });
}

function makeBundle(corePaths: string[]): SignalBundle {
  return {
    profile: {
      source: fixtureDir,
      repoName: "cluster-repo",
      skillSlug: "cluster-repo",
      commitSha: null,
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: corePaths.length, loc: 100, sharePercent: 100 }],
      totalFilesScanned: corePaths.length,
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
    totalTokens: corePaths.length * 10,
    files: corePaths.map(makeFile),
    commits: [],
  };
}

const TWO_CLUSTER_PATHS = [
  "src/auth/login.ts",
  "src/auth/session.ts",
  "src/auth/tokens.ts",
  "src/billing/charge.ts",
  "src/billing/refund.ts",
  "src/billing/invoice.ts",
];

function llmResult(patterns: CandidatePattern[]) {
  return {
    object: {
      repoDomainSummary: "Clustered fixture repository with auth and billing subsystems.",
      operatingConstraints: ["Bounded heap allocation"],
      patterns,
    },
    cost: {
      stage: "miner" as const,
      model: "codex:fake",
      inputTokens: 100,
      outputTokens: 100,
      costUsd: 0.001,
      durationMs: 10,
    },
  };
}

type FakeLlm = typeof import("../../src/core/llm").callStructuredLlm;

describe("partitionCoreFiles", () => {
  it("groups by first two directory segments, root files form a root cluster", () => {
    const clusters = partitionCoreFiles([
      makeFile("src/auth/login.ts"),
      makeFile("src/auth/session.ts"),
      makeFile("src/auth/tokens.ts"),
      makeFile("index.ts"),
      makeFile("main.ts"),
      makeFile("cli.ts"),
    ]);
    expect(clusters.map((c) => c.name)).toEqual([".", "src/auth"]);
    expect(clusters[1]?.files.map((f) => f.path)).toEqual([
      "src/auth/login.ts",
      "src/auth/session.ts",
      "src/auth/tokens.ts",
    ]);
  });

  it("is deterministic regardless of input order", () => {
    const forward = partitionCoreFiles(TWO_CLUSTER_PATHS.map(makeFile));
    const reversed = partitionCoreFiles([...TWO_CLUSTER_PATHS].reverse().map(makeFile));
    expect(reversed).toEqual(forward);
    expect(forward.map((c) => c.name)).toEqual(["src/auth", "src/billing"]);
  });

  it("merges clusters with fewer than 3 files into misc", () => {
    const clusters = partitionCoreFiles([
      makeFile("src/auth/login.ts"),
      makeFile("src/auth/session.ts"),
      makeFile("src/auth/tokens.ts"),
      makeFile("src/util/format.ts"),
      makeFile("lib/parse.ts"),
    ]);
    expect(clusters.map((c) => c.name)).toEqual(["./misc", "src/auth"]);
    expect(clusters[0]?.files.map((f) => f.path)).toEqual(["lib/parse.ts", "src/util/format.ts"]);
  });

  it("caps at 8 clusters, largest first, remainder merged into misc", () => {
    const paths: string[] = [];
    for (let i = 0; i < 12; i++) {
      const dir = `src/mod${String(i).padStart(2, "0")}`;
      paths.push(`${dir}/a.ts`, `${dir}/b.ts`, `${dir}/c.ts`);
    }
    const clusters = partitionCoreFiles(paths.map(makeFile));
    expect(clusters.length).toBeLessThanOrEqual(8);
    const totalFiles = clusters.reduce((sum, c) => sum + c.files.length, 0);
    expect(totalFiles).toBe(36);
    const misc = clusters.find((c) => c.name === "./misc");
    expect(misc?.files.length).toBeGreaterThan(0);
  });

  it("forms a single cluster when all files share a subsystem", () => {
    const clusters = partitionCoreFiles([
      makeFile("src/auth/login.ts"),
      makeFile("src/auth/session.ts"),
      makeFile("src/auth/tokens.ts"),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.name).toBe("src/auth");
  });
});

describe("clustered CLI constraints", () => {
  it("rejects unsupported combinations rather than ignoring the flag", () => {
    for (const flag of ["update", "dryRun"]) {
      expect(CliRepoOptionsSchema.safeParse({ source: ".", clustered: true, [flag]: true }).success).toBe(false);
    }
  });
});

describe("cluster labels", () => {
  it("keeps real directories distinct from synthetic root and fallback", () => {
    const paths = ["a.ts", "b.ts", "c.ts", "root/a.ts", "root/b.ts", "root/c.ts",
      "misc/a.ts", "misc/b.ts", "misc/c.ts", "tiny/a.ts"];
    expect(new Set(partitionCoreFiles(paths.map(makeFile)).map((c) => c.name)))
      .toEqual(new Set([".", "./misc", "root", "misc"]));
  });
});

describe("dedupePatterns", () => {
  it("keeps the first tied candidate and distinguishes non-Latin titles", () => {
    const first = makePattern({ id: "first" });
    const second = makePattern({ id: "second" });
    expect(dedupePatterns([first, second])).toEqual([first]);
    const a = makePattern({ id: "a-one", title: "تجميع البيانات حسب المصدر" });
    const b = makePattern({ id: "b-one", title: "ترتيب الأعمدة في النتائج" });
    expect(dedupePatterns([a, b])).toEqual([a, b]);
  });

  it("keeps the candidate with more citations on normalized title + category collision", () => {
    const sparse = makePattern({ id: "sparse-one" });
    const rich = makePattern({
      id: "rich-one",
      title: "Session token issuance, with server-side registry!",
      citations: [
        ...sparse.citations,
        { filePath: "src/auth/session.ts", startLine: 1, endLine: 1, verbatimSnippet: "export const sessions = new Map();" },
      ],
    });
    const result = dedupePatterns([sparse, rich]);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("rich-one");
  });

  it("keeps same-title patterns in different categories", () => {
    const a = makePattern({ id: "a-one" });
    const b = makePattern({ id: "b-one", category: "api_boundary" });
    expect(dedupePatterns([a, b])).toHaveLength(2);
  });

  it("resolves pattern ID collisions keeping more citations", () => {
    const sparse = makePattern({ id: "same-id", title: "First Title For The Pattern" });
    const rich = makePattern({
      id: "same-id",
      title: "Completely Different Title Here",
      category: "api_boundary",
      citations: [
        ...sparse.citations,
        { filePath: "src/auth/session.ts", startLine: 1, endLine: 1, verbatimSnippet: "export const sessions = new Map();" },
      ],
    });
    const result = dedupePatterns([sparse, rich]);
    expect(result).toHaveLength(1);
    expect(result[0]?.title).toBe("Completely Different Title Here");
  });
});

describe("minePatterns clustered mode", () => {
  it("retains supported cluster patterns while reporting another cluster's partial evidence", async () => {
    const seen: string[] = [];
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      llmCall: (async (params) => {
        seen.push(params.stage);
        if (params.stage === "semantic_grounder") {
          const support = params.prompt.includes("src/auth/login.ts");
          return {
            object: {
              verdict: support ? "implements" : "partial",
              justification: support ? "The cited fixture shows the claimed registry behavior." : "The cited fixture supports only part of the billing claim.",
            },
            cost: llmResult([]).cost,
          };
        }
        return llmResult(params.prompt.includes("src/auth/login.ts") ? [makePattern({})] : [makeBillingPattern()]);
      }) as FakeLlm,
    });
    // Each partial billing verdict gets one widened-context second pass
    // (#238), hence the doubled semantic_grounder calls after billing mines.
    expect(seen).toEqual([
      "miner",
      "semantic_grounder",
      "miner",
      "semantic_grounder",
      "semantic_grounder",
      "miner",
      "semantic_grounder",
      "semantic_grounder",
    ]);
    expect(result.groundedPatterns.map((pattern) => pattern.id)).toEqual(["session-token-issuance"]);
    expect(result.droppedBySemanticGrounder.map((pattern) => pattern.patternId)).toEqual([
      "guarded-card-charge",
      "guarded-card-charge",
    ]);
    expect(result.totalCandidatesExtracted).toBe(3);
    expect(result.semanticGroundingSkipped).toBe(false);
    expect(result.clusters?.find((c) => c.name === "src/billing")).toEqual({
      name: "src/billing",
      files: 3,
      candidates: 2,
      grounded: 0,
      dropped: 0,
      gapPass: { attempted: true, newCandidates: 1, newGrounded: 0, stillZero: true },
    });
  });

  it("mines each cluster with its own call and merges grounded patterns", async () => {
    const prompts: string[] = [];
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      skipSemanticGrounding: true,
      llmCall: (async (params) => {
        prompts.push(params.prompt);
        if (params.prompt.includes("src/auth/login.ts")) return llmResult([makePattern({})]);
        return llmResult([makeBillingPattern()]);
      }) as FakeLlm,
    });

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("src/auth/login.ts");
    expect(prompts[0]).not.toContain("src/billing/charge.ts");
    expect(prompts[1]).toContain("src/billing/charge.ts");
    expect(prompts.join("\n")).not.toContain("Gap-Targeted Second Pass");
    expect(result.groundedPatterns.map((p) => p.id).sort()).toEqual([
      "guarded-card-charge",
      "session-token-issuance",
    ]);
    expect(result.totalCandidatesExtracted).toBe(2);
    expect(result.groundingFailures).toBe(0);
    expect(result.clusters).toEqual([
      {
        name: "src/auth",
        files: 3,
        candidates: 1,
        grounded: 1,
        dropped: 0,
        gapPass: { attempted: false, newCandidates: 0, newGrounded: 0, stillZero: false },
      },
      {
        name: "src/billing",
        files: 3,
        candidates: 1,
        grounded: 1,
        dropped: 0,
        gapPass: { attempted: false, newCandidates: 0, newGrounded: 0, stillZero: false },
      },
    ]);
  });

  it("re-mines a zero-yield cluster with gap context and merges new grounded patterns", async () => {
    const prompts: string[] = [];
    let gapCalls = 0;
    let gapPrompt = "";
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      skipSemanticGrounding: true,
      llmCall: (async (params) => {
        prompts.push(params.prompt);
        if (params.prompt.includes("Gap-Targeted Second Pass")) {
          gapCalls += 1;
          gapPrompt = params.prompt;
          return llmResult([
            makePattern({
              id: "gap-session-pattern",
              title: "Gap Recovered Session Registry Pattern",
            }),
          ]);
        }
        if (params.prompt.includes("src/auth/login.ts")) {
          return llmResult([
            makePattern({
              id: "bad-cite",
              citations: [
                {
                  filePath: "src/auth/missing.ts",
                  startLine: 1,
                  endLine: 5,
                  verbatimSnippet: "nonexistent code snippet in missing file",
                },
              ],
            }),
          ]);
        }
        return llmResult([makeBillingPattern()]);
      }) as FakeLlm,
    });

    expect(gapCalls).toBe(1);
    expect(prompts).toHaveLength(4);
    expect(gapPrompt).toContain("Guarded Card Charge With Append-Only Ledger");
    expect(gapPrompt).toContain("- src/auth/login.ts");
    expect(gapPrompt).toContain("- src/auth/session.ts");
    expect(gapPrompt).toContain("- src/auth/tokens.ts");
    expect(result.groundedPatterns.map((p) => p.id).sort()).toEqual([
      "gap-session-pattern",
      "guarded-card-charge",
    ]);
    expect(result.totalCandidatesExtracted).toBe(4);
    expect(result.groundingFailures).toBe(2);
    expect(result.clusters).toEqual([
      {
        name: "src/auth",
        files: 3,
        candidates: 3,
        grounded: 1,
        dropped: 2,
        gapPass: { attempted: true, newCandidates: 1, newGrounded: 1, stillZero: false },
      },
      {
        name: "src/billing",
        files: 3,
        candidates: 1,
        grounded: 1,
        dropped: 0,
        gapPass: { attempted: false, newCandidates: 0, newGrounded: 0, stillZero: false },
      },
    ]);
  });

  it("preserves grounded first-pass patterns if the optional gap exceeds budget", async () => {
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      skipSemanticGrounding: true,
      llmCall: (async (params) => {
        if (params.prompt.includes("Gap-Targeted Second Pass")) throw new BudgetExceededError(9, 2, 10);
        return llmResult([makeBillingPattern()]);
      }) as FakeLlm,
    });
    expect(result.groundedPatterns.map((pattern) => pattern.id)).toEqual(["guarded-card-charge"]);
    expect(result.clusters?.filter((cluster) => cluster.gapPass?.skippedReason === "budget")).toHaveLength(1);
  });

  it("does not credit an exact citation from another cluster as gap recovery", async () => {
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      skipSemanticGrounding: true,
      llmCall: (async (params) => {
        if (params.prompt.includes("Gap-Targeted Second Pass")) {
          return llmResult([makePattern({ id: "off-cluster", title: "Unrelated scheduler safety mechanism" })]);
        }
        return llmResult([makePattern({})]);
      }) as FakeLlm,
    });
    expect(result.groundedPatterns.map((pattern) => pattern.id)).not.toContain("off-cluster");
    expect(result.droppedByGrounder.find((drop) => drop.patternId === "off-cluster")?.reason).toContain("re-mined cluster");
  });

  it("dedupes across clusters and attributes grounded counts to the winning cluster", async () => {
    let gapCalls = 0;
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      skipSemanticGrounding: true,
      llmCall: (async (params) => {
        if (params.prompt.includes("Gap-Targeted Second Pass")) {
          gapCalls += 1;
          return llmResult([makePattern({})]);
        }
        if (params.prompt.includes("src/auth/login.ts")) return llmResult([makePattern({})]);
        // Same normalized title + category as the auth pattern, but 2 citations.
        return llmResult([
          makePattern({
            id: "billing-session-variant",
            citations: [
              { filePath: "src/billing/charge.ts", startLine: 1, endLine: 5, verbatimSnippet: BILLING_SNIPPET },
              { filePath: "src/auth/login.ts", startLine: 1, endLine: 5, verbatimSnippet: AUTH_SNIPPET },
            ],
          }),
        ]);
      }) as FakeLlm,
    });

    expect(gapCalls).toBe(1);
    expect(result.groundedPatterns).toHaveLength(1);
    expect(result.groundedPatterns[0]?.id).toBe("billing-session-variant");
    expect(result.totalCandidatesExtracted).toBe(3);
    expect(result.clusters).toEqual([
      {
        name: "src/auth",
        files: 3,
        candidates: 2,
        grounded: 0,
        dropped: 0,
        gapPass: { attempted: true, newCandidates: 1, newGrounded: 0, stillZero: true },
      },
      {
        name: "src/billing",
        files: 3,
        candidates: 1,
        grounded: 1,
        dropped: 0,
        gapPass: { attempted: false, newCandidates: 0, newGrounded: 0, stillZero: false },
      },
    ]);
  });

  it("retries a cluster once when >50% of its citations fail grounding", async () => {
    let authCalls = 0;
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      skipSemanticGrounding: true,
      llmCall: (async (params) => {
        if (params.prompt.includes("src/auth/login.ts")) {
          authCalls += 1;
          if (authCalls === 1) {
            return llmResult([
              makePattern({
                id: "bad-cite",
                citations: [
                  {
                    filePath: "src/auth/missing.ts",
                    startLine: 1,
                    endLine: 5,
                    verbatimSnippet: "nonexistent code snippet in missing file",
                  },
                ],
              }),
            ]);
          }
          return llmResult([makePattern({})]);
        }
        return llmResult([makeBillingPattern()]);
      }) as FakeLlm,
    });

    expect(authCalls).toBe(2);
    expect(result.groundedPatterns).toHaveLength(2);
    expect(result.groundingFailures).toBe(1);
    expect(result.clusters?.find((c) => c.name === "src/auth")).toEqual({
      name: "src/auth",
      files: 3,
      candidates: 2,
      grounded: 1,
      dropped: 1,
      gapPass: { attempted: false, newCandidates: 0, newGrounded: 0, stillZero: false },
    });
  });

  it("keeps mining other clusters when one cluster fails grounding entirely", async () => {
    let gapCalls = 0;
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      skipSemanticGrounding: true,
      llmCall: (async (params) => {
        if (params.prompt.includes("Gap-Targeted Second Pass")) gapCalls += 1;
        if (params.prompt.includes("src/auth/login.ts")) {
          return llmResult([
            makePattern({
              id: "bad-cite",
              citations: [
                {
                  filePath: "src/auth/missing.ts",
                  startLine: 1,
                  endLine: 5,
                  verbatimSnippet: "nonexistent code snippet in missing file",
                },
              ],
            }),
          ]);
        }
        return llmResult([makeBillingPattern()]);
      }) as FakeLlm,
    });

    expect(gapCalls).toBe(1);
    expect(result.groundedPatterns.map((p) => p.id)).toEqual(["guarded-card-charge"]);
    expect(result.totalCandidatesExtracted).toBe(4);
    expect(result.groundingFailures).toBe(3);
    expect(result.clusters?.find((c) => c.name === "src/auth")).toEqual({
      name: "src/auth",
      files: 3,
      candidates: 3,
      grounded: 0,
      dropped: 3,
      gapPass: { attempted: true, newCandidates: 1, newGrounded: 0, stillZero: true },
    });
  });

  it("throws GroundingFailureError when every cluster fails grounding", async () => {
    let calls = 0;
    let gapCalls = 0;
    await expect(
      minePatterns({
        bundle: makeBundle(TWO_CLUSTER_PATHS),
        analysisRoot: fixtureDir,
        modelId: "codex:fake",
        budget: new BudgetLedger(10),
        clustered: true,
        skipSemanticGrounding: true,
        llmCall: (async (params) => {
          calls += 1;
          if (params.prompt.includes("Gap-Targeted Second Pass")) gapCalls += 1;
          return llmResult([
            makePattern({
              id: "bad-cite",
              citations: [
                {
                  filePath: "missing.ts",
                  startLine: 1,
                  endLine: 5,
                  verbatimSnippet: "nonexistent code snippet in missing file",
                },
              ],
            }),
          ]);
        }) as FakeLlm,
      }),
    ).rejects.toThrow(GroundingFailureError);
    // First pass: 2 clusters x (initial + grounding repair). Gap pass: one
    // bounded attempt per zero-yield cluster, with no repair retry.
    expect(gapCalls).toBe(2);
    expect(calls).toBe(6);
  });

  it("single-cluster clustered run matches the non-clustered result", async () => {
    const singlePaths = ["src/auth/login.ts", "src/auth/session.ts", "src/auth/tokens.ts"];
    let calls = 0;
    const fake = (async () => {
      calls += 1;
      return llmResult([makePattern({})]);
    }) as FakeLlm;

    const clusteredResult = await minePatterns({
      bundle: makeBundle(singlePaths),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      clustered: true,
      skipSemanticGrounding: true,
      llmCall: fake,
    });
    expect(calls).toBe(1);

    const plainResult = await minePatterns({
      skipSemanticGrounding: true,
      bundle: makeBundle(singlePaths),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      llmCall: fake,
    });
    expect(calls).toBe(2);

    expect(clusteredResult.groundedPatterns).toEqual(plainResult.groundedPatterns);
    expect(clusteredResult.totalCandidatesExtracted).toBe(plainResult.totalCandidatesExtracted);
    expect(clusteredResult.groundingFailures).toBe(plainResult.groundingFailures);
    expect(clusteredResult.repoDomainSummary).toBe(plainResult.repoDomainSummary);
    expect(plainResult.clusters).toBeUndefined();
    expect(clusteredResult.clusters).toEqual([
      { name: "src/auth", files: 3, candidates: 1, grounded: 1, dropped: 0 },
    ]);
  });

  it("does not run a gap pass in non-clustered mode", async () => {
    const prompts: string[] = [];
    const result = await minePatterns({
      bundle: makeBundle(TWO_CLUSTER_PATHS),
      analysisRoot: fixtureDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      skipSemanticGrounding: true,
      llmCall: (async (params) => {
        prompts.push(params.prompt);
        return llmResult([makePattern({})]);
      }) as FakeLlm,
    });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("Gap-Targeted Second Pass");
    expect(result.clusters).toBeUndefined();
    expect(result.groundedPatterns.map((p) => p.id)).toEqual(["session-token-issuance"]);
  });
});

describe("DistillReport clusters field", () => {
  function baseReport() {
    return {
      version: "1.0",
      profile: makeBundle(TWO_CLUSTER_PATHS).profile,
      outputPath: "/tmp/out",
      totalCandidatesExtracted: 2,
      groundingFailures: 0,
      patternsKept: 2,
      patternsDropped: [],
      costs: [],
      totalCostUsd: 0,
      skillIndexTokens: 100,
    };
  }

  it("accepts a report with cluster coverage", () => {
    const parsed = DistillReportSchema.parse({
      ...baseReport(),
      clusters: [
        {
          name: "src/auth",
          files: 3,
          candidates: 2,
          grounded: 1,
          dropped: 1,
          gapPass: { attempted: true, newCandidates: 1, newGrounded: 1, stillZero: false },
        },
      ],
    });
    expect(parsed.clusters).toHaveLength(1);
    expect(parsed.clusters?.[0]?.gapPass).toEqual({
      attempted: true,
      newCandidates: 1,
      newGrounded: 1,
      stillZero: false,
    });
  });

  it("accepts a report without cluster coverage (back-compat)", () => {
    const parsed = DistillReportSchema.parse(baseReport());
    expect(parsed.clusters).toBeUndefined();
  });
});
