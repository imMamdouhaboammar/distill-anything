import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../../src/cli/args";
import { BudgetLedger } from "../../src/core/budget";
import type { EvalGateOutcome } from "../../src/eval/gate";
import { runEvalRepairLoop } from "../../src/eval/repair";
import { runEvalSuite } from "../../src/eval/runner";
import type { EvalRepairOutput } from "../../src/schemas/eval-repair";
import { skippedNoveltyAudit, type VerifiedPattern } from "../../src/schemas/novelty";
import type { CandidatePattern } from "../../src/schemas/pattern";
import { DistillReportSchema, type StageCost } from "../../src/schemas/report";

// Deterministic fakes. The fake gate loses a pattern when its anti-triggers
// carry the AMBIGUOUS marker, and loses "fragile-pattern" when another
// pattern's rule carries BREAKS_FRAGILE or any anti-trigger carries
// CONFUSES_FRAGILE. The fake repair LLM is scripted per test.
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
        endLine: 5,
        verbatimSnippet: "  enqueue(item: T): boolean {\n    if (this.items.length >= this.maxSize) {",
      },
    ],
    transferableRule: "Return a boolean backpressure signal from enqueue when capacity is reached.",
    ...overrides,
  };
}

function makeVerified(overrides: Partial<CandidatePattern> = {}): VerifiedPattern {
  return {
    pattern: makePattern(overrides),
    groundingVerified: true,
    blindBaselineSummary: "baseline summary",
    audit: skippedNoveltyAudit(),
  };
}

const ambiguousPattern = () =>
  makeVerified({
    id: "ambiguous-pattern",
    antiTriggers: ["AMBIGUOUS boundary wording here", "Single-item state"],
  });
const winnerPattern = () => makeVerified({ id: "winner-pattern" });
const fragilePattern = () => makeVerified({ id: "fragile-pattern" });

function makeFakeStageAndEval() {
  let calls = 0;
  const stageAndEval = async (kept: VerifiedPattern[]): Promise<EvalGateOutcome> => {
    calls += 1;
    const breaksFragile = kept.some((vp) => vp.pattern.transferableRule.includes("BREAKS_FRAGILE"));
    const confusesFragile = kept.some((vp) => vp.pattern.antiTriggers.some((a) => a.includes("CONFUSES_FRAGILE")));
    const results = kept.map((vp) => {
      const ambiguous = vp.pattern.antiTriggers.some((a) => a.includes("AMBIGUOUS"));
      const fragileHit = vp.pattern.id === "fragile-pattern" && (breaksFragile || confusesFragile);
      const lose = ambiguous || fragileHit;
      return {
        patternId: vp.pattern.id,
        treatmentScore: lose ? 2 : 5,
        controlScore: lose ? 4 : 2,
        verdict: lose ? ("lose" as const) : ("win" as const),
      };
    });
    return {
      report: { mode: "strict", results },
      loserIds: results.filter((r) => r.verdict === "lose").map((r) => r.patternId),
      details: results.map((r) => ({
        taskId: r.patternId,
        treatmentScore: r.treatmentScore,
        controlScore: r.controlScore,
        treatmentPassed: r.verdict !== "lose",
        reasoning: r.verdict === "lose" ? "treatment applied the pattern outside its boundary" : "treatment applied the pattern correctly",
        treatmentExcerpt: `stub treatment output for ${r.patternId}`,
      })),
    };
  };
  return {
    stageAndEval,
    get calls() {
      return calls;
    },
  };
}

function makeFakeRepairLlm(handler: (prompt: string, call: number) => EvalRepairOutput) {
  let calls = 0;
  const prompts: string[] = [];
  const llmCall = async (params: { stage: StageCost["stage"]; modelId: string; prompt: string; budget: BudgetLedger }) => {
    calls += 1;
    prompts.push(params.prompt);
    return {
      object: handler(params.prompt, calls),
      cost: params.budget.recordUsage(params.stage, params.modelId, 100, 50, 1),
    };
  };
  return {
    llmCall,
    prompts,
    get calls() {
      return calls;
    },
  };
}

const fixedWording: EvalRepairOutput = {
  unrepairable: false,
  reason: "Tightened the anti-trigger to name the exact boundary condition.",
  antiTriggers: ["When every event must be buffered regardless of memory", "Single-item state with no queueing"],
};

async function runLoop(params: {
  kept: VerifiedPattern[];
  repair: ReturnType<typeof makeFakeRepairLlm>;
  analysisRoot?: string;
  checkTokenCaps?: (kept: VerifiedPattern[]) => { ok: true } | { ok: false; reason: string };
}) {
  const gate = makeFakeStageAndEval();
  const outcome = await gate.stageAndEval(params.kept);
  const budget = new BudgetLedger(50);
  const result = await runEvalRepairLoop({
    kept: params.kept,
    outcome,
    skillName: "test-skill",
    primaryLanguage: "typescript",
    stageAndEval: gate.stageAndEval,
    checkTokenCaps: params.checkTokenCaps ?? (() => ({ ok: true as const })),
    ...(params.analysisRoot ? { analysisRoot: params.analysisRoot } : {}),
    modelId: "codex:gpt-5",
    budget,
    llmCall: params.repair.llmCall,
  });
  return { gate, budget, result };
}

describe("runEvalRepairLoop", () => {
  it("repairs a losing pattern and accepts after the re-eval passes", async () => {
    const kept = [ambiguousPattern(), winnerPattern()];
    const repair = makeFakeRepairLlm(() => fixedWording);
    const { gate, budget, result } = await runLoop({ kept, repair });

    expect(result.repairs).toHaveLength(1);
    expect(result.repairs[0]).toMatchObject({ patternId: "ambiguous-pattern", rounds: 1, outcome: "repaired" });
    expect(result.repairs[0]?.failingTasks).toEqual(["ambiguous-pattern"]);
    expect(result.repairs[0]?.before?.antiTriggers[0]).toContain("AMBIGUOUS");
    expect(result.repairs[0]?.after?.antiTriggers[0]).toContain("buffered regardless of memory");
    const repaired = result.kept.find((vp) => vp.pattern.id === "ambiguous-pattern");
    expect(repaired?.pattern.antiTriggers.some((a) => a.includes("AMBIGUOUS"))).toBe(false);
    // Citations are structurally immutable across a repair.
    expect(repaired?.pattern.citations).toEqual(kept[0]?.pattern.citations);
    expect(repaired?.pattern.repoApproach).toBe(kept[0]?.pattern.repoApproach);
    expect(result.outcome.loserIds).toEqual([]);
    // One initial gate run + one repair re-eval.
    expect(gate.calls).toBe(2);
    expect(repair.calls).toBe(1);
    expect(budget.getEntries().some((e) => e.stage === "eval_repair")).toBe(true);
  });

  it("rejects a repair that regresses a previously passing pattern", async () => {
    const kept = [ambiguousPattern(), fragilePattern()];
    const repair = makeFakeRepairLlm(() => ({
      unrepairable: false,
      reason: "Rewrote the rule and anti-triggers.",
      transferableRule: "BREAKS_FRAGILE: always return a boolean backpressure signal from enqueue.",
      antiTriggers: ["When every event must be buffered regardless of memory", "Single-item state with no queueing"],
    }));
    const { result } = await runLoop({ kept, repair });

    expect(result.repairs[0]).toMatchObject({ patternId: "ambiguous-pattern", rounds: 2, outcome: "rejected_regression" });
    const retained = result.kept.find((vp) => vp.pattern.id === "ambiguous-pattern");
    expect(retained?.pattern.antiTriggers[0]).toContain("AMBIGUOUS");
    expect(retained?.pattern.transferableRule).not.toContain("BREAKS_FRAGILE");
    expect(result.outcome.loserIds).toEqual(["ambiguous-pattern"]);
  });

  it("rejects the repair when the pattern no longer grounds against disk", async () => {
    const root = mkdtempSync(join(tmpdir(), "eval-repair-root-"));
    writeFileSync(join(root, "queue.ts"), "export const unrelated = true;\n");
    const kept = [ambiguousPattern()];
    const repair = makeFakeRepairLlm(() => fixedWording);
    const { gate, result } = await runLoop({ kept, repair, analysisRoot: root });

    expect(result.repairs[0]).toMatchObject({ patternId: "ambiguous-pattern", rounds: 1, outcome: "rejected_grounding" });
    expect(result.kept[0]?.pattern.antiTriggers[0]).toContain("AMBIGUOUS");
    // Grounding rejection is terminal: no re-eval is spent on it.
    expect(gate.calls).toBe(1);
  });

  it("accepts when grounding re-verification passes against disk", async () => {
    const root = mkdtempSync(join(tmpdir(), "eval-repair-root-"));
    writeFileSync(
      join(root, "queue.ts"),
      ["// header", "// header", "// header", "  enqueue(item: T): boolean {", "    if (this.items.length >= this.maxSize) {", "      return false;", "    }"].join("\n"),
    );
    const kept = [ambiguousPattern()];
    const repair = makeFakeRepairLlm(() => fixedWording);
    const { result } = await runLoop({ kept, repair, analysisRoot: root });

    expect(result.repairs[0]?.outcome).toBe("repaired");
    expect(result.kept[0]?.pattern.citations).toEqual(kept[0]?.pattern.citations);
  });

  it("unrepairable verdict stops without a re-eval", async () => {
    const kept = [ambiguousPattern()];
    const repair = makeFakeRepairLlm(() => ({
      unrepairable: true,
      reason: "The failure is a mechanism gap, not a wording problem.",
    }));
    const { gate, result } = await runLoop({ kept, repair });

    expect(result.repairs[0]).toMatchObject({ rounds: 1, outcome: "unrepairable" });
    expect(result.repairs[0]?.reason).toContain("mechanism gap");
    expect(gate.calls).toBe(1);
    expect(result.kept[0]?.pattern.antiTriggers[0]).toContain("AMBIGUOUS");
  });

  it("exhausts the 2-round bound when the repair still loses, feeding back the failure", async () => {
    const kept = [ambiguousPattern()];
    const repair = makeFakeRepairLlm((_prompt, call) => ({
      unrepairable: false,
      reason: `Attempt ${call} reworded the boundary.`,
      antiTriggers: [`AMBIGUOUS boundary wording, attempt ${call}`, "Single-item state with no queueing"],
    }));
    const { gate, result } = await runLoop({ kept, repair });

    expect(result.repairs[0]).toMatchObject({ rounds: 2, outcome: "rejected_regression" });
    expect(repair.calls).toBe(2);
    expect(gate.calls).toBe(3);
    expect(repair.prompts[1]).toContain("Previous repair attempt");
    expect(repair.prompts[1]).toContain("treatment applied the pattern outside its boundary");
  });

  it("token-cap rejection feeds back and can succeed on round 2", async () => {
    const kept = [ambiguousPattern()];
    const repair = makeFakeRepairLlm((prompt) =>
      prompt.includes("token cap")
        ? fixedWording
        : {
            unrepairable: false,
            reason: "Expanded the anti-trigger with full boundary detail.",
            antiTriggers: [`When every event must be buffered regardless of memory ${"and retention is unbounded ".repeat(6)}`, "Single-item state with no queueing"],
          },
    );
    const checkTokenCaps = (candidate: VerifiedPattern[]) =>
      candidate.some((vp) => vp.pattern.antiTriggers.some((a) => a.length > 120))
        ? ({ ok: false as const, reason: "pattern file exceeds the 900-token cap" })
        : ({ ok: true as const });
    const { result } = await runLoop({ kept, repair, checkTokenCaps });

    expect(result.repairs[0]).toMatchObject({ rounds: 2, outcome: "repaired" });
    expect(repair.prompts[1]).toContain("token cap");
  });

  it("persistent token-cap breach ends as rejected_token_cap without a re-eval", async () => {
    const kept = [ambiguousPattern()];
    const repair = makeFakeRepairLlm(() => fixedWording);
    const { gate, result } = await runLoop({
      kept,
      repair,
      checkTokenCaps: () => ({ ok: false as const, reason: "SKILL.md exceeds the 1200-token cap" }),
    });

    expect(result.repairs[0]).toMatchObject({ rounds: 2, outcome: "rejected_token_cap" });
    expect(gate.calls).toBe(1);
    expect(result.kept[0]?.pattern.antiTriggers[0]).toContain("AMBIGUOUS");
  });

  it("a no-op repair is never accepted", async () => {
    const kept = [ambiguousPattern()];
    const repair = makeFakeRepairLlm(() => ({
      unrepairable: false,
      reason: "Kept the wording as written.",
      antiTriggers: ["AMBIGUOUS boundary wording here", "Single-item state"],
    }));
    const { gate, result } = await runLoop({ kept, repair });

    expect(result.repairs[0]).toMatchObject({ rounds: 2, outcome: "unrepairable" });
    expect(gate.calls).toBe(1);
  });

  it("no losers means identity: zero repair and zero re-eval calls", async () => {
    const kept = [winnerPattern(), fragilePattern()];
    const repair = makeFakeRepairLlm(() => fixedWording);
    const { gate, result } = await runLoop({ kept, repair });

    expect(result.repairs).toEqual([]);
    expect(result.kept).toEqual(kept);
    expect(result.outcome.loserIds).toEqual([]);
    expect(repair.calls).toBe(0);
    expect(gate.calls).toBe(1);
  });

  it("skips a queued loser that an earlier accepted repair already fixed", async () => {
    const kept = [
      makeVerified({ id: "ambiguous-pattern", antiTriggers: ["AMBIGUOUS CONFUSES_FRAGILE boundary", "Single-item state"] }),
      fragilePattern(),
    ];
    const repair = makeFakeRepairLlm(() => fixedWording);
    const { result } = await runLoop({ kept, repair });

    expect(result.repairs).toHaveLength(1);
    expect(result.repairs[0]?.patternId).toBe("ambiguous-pattern");
    expect(result.outcome.loserIds).toEqual([]);
  });

  it("repair prompt carries the failure transcript and current wording", async () => {
    const kept = [ambiguousPattern()];
    const repair = makeFakeRepairLlm(() => fixedWording);
    await runLoop({ kept, repair });

    const prompt = repair.prompts[0] ?? "";
    expect(prompt).toContain("Unbounded in-memory queues cause OOM crashes");
    expect(prompt).toContain("treatment applied the pattern outside its boundary");
    expect(prompt).toContain("stub treatment output for ambiguous-pattern");
    expect(prompt).toContain("AMBIGUOUS boundary wording here");
    expect(prompt).toContain("Return a boolean backpressure signal");
  });
});

describe("runEvalSuite treatment excerpt", () => {
  it("records a bounded treatment excerpt per task detail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eval-repair-skill-"));
    writeFileSync(join(dir, "SKILL.md"), "# Test Skill\n\nApply the pattern only when it fits.");
    const longText = "x".repeat(3000);
    const result = await runEvalSuite(
      {
        suite: {
          skillName: "test-skill",
          tasks: [
            {
              id: "t1",
              type: "positive",
              prompt: "Implement the following engineering requirement in a typescript codebase.",
              expectedBehavior: "The solution addresses the stated failure mode and preserves the invariant.",
            },
          ],
        },
        skillDir: dir,
        targetModelId: "codex:gpt-5",
        judgeModelId: "codex:gpt-5",
        maxBudgetUsd: 50,
      },
      {
        text: async (params) => ({ text: longText, cost: params.budget.recordUsage(params.stage, params.modelId, 10, 10, 1) }),
        judge: async (params) => ({
          object: { controlScore: 2, treatmentScore: 5, treatmentPassed: true, reasoning: "treatment applied the pattern" },
          cost: params.budget.recordUsage(params.stage, params.modelId, 10, 10, 1),
        }),
      },
    );
    expect(result.details[0]?.treatmentExcerpt.length).toBeLessThanOrEqual(1200);
    expect(result.details[0]?.treatmentExcerpt.length).toBeGreaterThan(0);
  });
});

describe("--eval-repair CLI flag", () => {
  it("defaults to false", () => {
    const opts = parseCliArgs(["bun", "distill", "/tmp/my-repo"]);
    if (opts.mode === "repo") expect(opts.evalRepair).toBe(false);
  });

  it("parses with --eval-gate strict and report", () => {
    const strict = parseCliArgs(["bun", "distill", "/tmp/my-repo", "--eval-gate", "strict", "--eval-repair"]);
    if (strict.mode === "repo") {
      expect(strict.evalGate).toBe("strict");
      expect(strict.evalRepair).toBe(true);
    }
    const report = parseCliArgs(["bun", "distill", "/tmp/my-repo", "--eval-gate", "--eval-repair"]);
    if (report.mode === "repo") expect(report.evalRepair).toBe(true);
  });

  it("is rejected when the eval gate is off", () => {
    expect(() => parseCliArgs(["bun", "distill", "/tmp/my-repo", "--eval-repair"])).toThrow(/--eval-repair requires --eval-gate/);
  });

  it("from-findings accepts --eval-repair with the gate on", () => {
    const opts = parseCliArgs([
      "bun",
      "distill",
      "from-findings",
      "/tmp/findings.md",
      "--allow-ungrounded",
      "--eval-gate",
      "strict",
      "--eval-repair",
    ]);
    expect(opts.mode).toBe("from-findings");
    if (opts.mode === "from-findings") expect(opts.evalRepair).toBe(true);
  });
});

describe("report schema evalRepairs field", () => {
  const baseReport = {
    version: "1.0" as const,
    profile: {
      source: "test",
      repoName: "test",
      skillSlug: "test",
      commitSha: null,
      subpath: ".",
      analyzedAt: "2026-12-12T00:00:00.000Z",
      primaryLanguage: "typescript",
      languages: [{ language: "typescript", fileCount: 1, loc: 10, sharePercent: 100 }],
      totalFilesScanned: 1,
      skippedOversizedFiles: [],
      maturity: {
        classification: "hybrid" as const,
        hasCiWorkflows: false,
        hasBenchmarks: false,
        hasStrictTyping: false,
        testToSourceRatio: 0,
        experimentalMarkersPerKloc: 0,
      },
    },
    outputPath: "/tmp/test",
    totalCandidatesExtracted: 1,
    groundingFailures: 0,
    patternsKept: 1,
    patternsDropped: [],
    costs: [{ stage: "eval_repair" as const, model: "codex:gpt-5", inputTokens: 100, outputTokens: 50, costUsd: 0.01, durationMs: 5 }],
    totalCostUsd: 0.01,
    skillIndexTokens: 0,
  };

  it("parses without evalRepairs (back-compat)", () => {
    expect(() => DistillReportSchema.parse(baseReport)).not.toThrow();
  });

  it("parses with evalRepairs records including before/after wording", () => {
    const parsed = DistillReportSchema.parse({
      ...baseReport,
      evalRepairs: [
        {
          patternId: "ambiguous-pattern",
          rounds: 1,
          outcome: "repaired",
          failingTasks: ["ambiguous-pattern"],
          reason: "Tightened the anti-trigger.",
          before: {
            transferableRule: "Return a boolean backpressure signal from enqueue when capacity is reached.",
            whenToApply: ["Producer/consumer pipelines with bursty traffic"],
            antiTriggers: ["AMBIGUOUS boundary wording here", "Single-item state"],
          },
          after: {
            transferableRule: "Return a boolean backpressure signal from enqueue when capacity is reached.",
            whenToApply: ["Producer/consumer pipelines with bursty traffic"],
            antiTriggers: ["When every event must be buffered regardless of memory", "Single-item state with no queueing"],
          },
        },
        { patternId: "other-pattern", rounds: 2, outcome: "rejected_regression", failingTasks: ["other-pattern"] },
      ],
    });
    expect(parsed.evalRepairs?.[0]?.outcome).toBe("repaired");
    expect(parsed.evalRepairs?.[0]?.after?.antiTriggers[0]).toContain("buffered");
    expect(parsed.evalRepairs?.[1]?.outcome).toBe("rejected_regression");
    expect(parsed.costs[0]?.stage).toBe("eval_repair");
  });
});
