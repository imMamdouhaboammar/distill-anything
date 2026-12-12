import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../../src/cli/args";
import { BudgetLedger } from "../../src/core/budget";
import {
  buildPatternEvalSuite,
  partitionByEvalGate,
  runEvalGate,
  runEvalGateIfEnabled,
} from "../../src/eval/gate";
import { EvalSuiteSchema, runEvalSuite } from "../../src/eval/runner";
import { skippedNoveltyAudit, type VerifiedPattern } from "../../src/schemas/novelty";
import type { CandidatePattern } from "../../src/schemas/pattern";
import { DistillReportSchema, type StageCost } from "../../src/schemas/report";

// Deterministic fake eval LLM: the judge prompt embeds the task prompt, which
// carries the pattern problem statement. Markers in the problem statement
// select the verdict: EVAL_LOSE -> treatment loses, EVAL_TIE -> tie,
// otherwise treatment wins. Every call records usage into the budget it was
// handed so tests can prove costs route through the shared ledger.
function makeFakeLlm() {
  let calls = 0;
  const record = (params: { stage: StageCost["stage"]; modelId: string; budget: BudgetLedger }): StageCost => {
    calls += 1;
    return params.budget.recordUsage(params.stage, params.modelId, 100, 50, 1);
  };
  return {
    get calls() {
      return calls;
    },
    text: async (params: { stage: StageCost["stage"]; modelId: string; prompt: string; budget: BudgetLedger }) => ({
      text: `stub answer for: ${params.prompt.slice(0, 40)}`,
      cost: record(params),
    }),
    judge: async (params: { stage: StageCost["stage"]; modelId: string; prompt: string; budget: BudgetLedger }) => {
      const lose = !params.prompt.includes("Task Type: negative_anti_trigger") && params.prompt.includes("EVAL_LOSE");
      const tie = !params.prompt.includes("Task Type: negative_anti_trigger") && params.prompt.includes("EVAL_TIE");
      return {
        object: {
          controlScore: lose ? 4 : tie ? 3 : 2,
          treatmentScore: lose ? 2 : tie ? 3 : 5,
          treatmentPassed: !lose && !params.prompt.includes("EVAL_HIGH_FAIL"),
          reasoning: lose ? "treatment regressed" : tie ? "no measurable difference" : "treatment applied the pattern",
        },
        cost: record(params),
      };
    },
  };
}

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

function makeSkillDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "eval-gate-skill-"));
  writeFileSync(
    join(dir, "SKILL.md"),
    "# Test Skill\n\nDo NOT use when every event must be buffered regardless of memory.\n\nApply the pattern only when it fits.",
  );
  return dir;
}

function makeSkillDirMissingAntiTrigger(): string {
  const dir = mkdtempSync(join(tmpdir(), "eval-gate-skill-missing-anti-"));
  writeFileSync(join(dir, "SKILL.md"), "# Test Skill\n\nApply the pattern only when it fits.");
  return dir;
}

const winPattern = () => makeVerified({ id: "win-pattern" });
const tiePattern = () =>
  makeVerified({
    id: "tie-pattern",
    problemStatement: "EVAL_TIE: unbounded in-memory queues cause OOM crashes under slow consumers.",
  });
const losePattern = () =>
  makeVerified({
    id: "lose-pattern",
    problemStatement: "EVAL_LOSE: unbounded in-memory queues cause OOM crashes under slow consumers.",
  });

describe("buildPatternEvalSuite", () => {
  it("builds one positive and one negative anti-trigger task per pattern", () => {
    const suite = buildPatternEvalSuite("test-skill", [winPattern(), losePattern()], "typescript");
    expect(() => EvalSuiteSchema.parse(suite)).not.toThrow();
    expect(suite.skillName).toBe("test-skill");
    expect(suite.tasks.map((t) => t.id)).toEqual([
      "win-pattern",
      "win-pattern:negative",
      "lose-pattern",
      "lose-pattern:negative",
    ]);
    expect(suite.tasks.filter((t) => t.type === "positive")).toHaveLength(2);
    expect(suite.tasks.filter((t) => t.type === "negative_anti_trigger")).toHaveLength(2);
    expect(suite.tasks[1]?.antiTriggerText).toBe("every event must be buffered regardless of memory");
  });

  it("positive task prompt states the problem without leaking the pattern answer", () => {
    const pattern = winPattern();
    const suite = buildPatternEvalSuite("test-skill", [pattern], "typescript");
    const task = suite.tasks[0];
    expect(task?.prompt).toContain(pattern.pattern.problemStatement);
    expect(task?.prompt).not.toContain(pattern.pattern.transferableRule);
    expect(task?.prompt).not.toContain(pattern.pattern.repoApproach);
    expect(task?.expectedBehavior).toContain(pattern.pattern.transferableRule);
  });
});

describe("runEvalGate", () => {
  it("classifies a higher-scoring treatment that failed the requirement as a loss", async () => {
    const marked = winPattern();
    marked.pattern = { ...marked.pattern, problemStatement: "EVAL_HIGH_FAIL: the baseline answer misses a required invariant." };
    const outcome = await runEvalGate({
      mode: "strict", skillDir: makeSkillDir(), skillName: "test-skill", kept: [marked],
      primaryLanguage: "typescript", targetModelId: "codex:gpt-5", judgeModelId: "codex:gpt-5",
      budget: new BudgetLedger(50), llm: makeFakeLlm(),
    });
    expect(outcome.report.results[0]).toMatchObject({ treatmentScore: 5, controlScore: 2, verdict: "lose" });
    expect(outcome.loserIds).toEqual([marked.pattern.id]);
  });

  it("report mode maps runner details to per-pattern verdicts", async () => {
    const budget = new BudgetLedger(50);
    const outcome = await runEvalGate({
      mode: "report",
      skillDir: makeSkillDir(),
      skillName: "test-skill",
      kept: [winPattern(), tiePattern(), losePattern()],
      primaryLanguage: "typescript",
      targetModelId: "codex:gpt-5",
      judgeModelId: "codex:gpt-5",
      budget,
      llm: makeFakeLlm(),
    });

    expect(outcome.report.mode).toBe("report");
    expect(outcome.report.results).toEqual([
      { patternId: "win-pattern", treatmentScore: 5, controlScore: 2, verdict: "win", negativePassed: true },
      { patternId: "tie-pattern", treatmentScore: 3, controlScore: 3, verdict: "tie", negativePassed: true },
      { patternId: "lose-pattern", treatmentScore: 2, controlScore: 4, verdict: "lose", negativePassed: true },
    ]);
    expect(outcome.loserIds).toEqual(["lose-pattern"]);
  });

  it("routes eval call costs through the shared budget ledger", async () => {
    const budget = new BudgetLedger(50);
    await runEvalGate({
      mode: "report",
      skillDir: makeSkillDir(),
      skillName: "test-skill",
      kept: [winPattern()],
      primaryLanguage: "typescript",
      targetModelId: "codex:gpt-5",
      judgeModelId: "codex:gpt-5",
      budget,
      llm: makeFakeLlm(),
    });
    // positive + negative tasks each record control + treatment + judge = 6 calls
    expect(budget.getEntries()).toHaveLength(6);
    expect(budget.getTotalCostUsd()).toBeGreaterThan(0);
  });
});

describe("partitionByEvalGate", () => {
  it("strict partition drops losers with eval_gate stage and keeps order", async () => {
    const kept = [winPattern(), losePattern(), tiePattern()];
    const outcome = await runEvalGate({
      mode: "strict",
      skillDir: makeSkillDir(),
      skillName: "test-skill",
      kept,
      primaryLanguage: "typescript",
      targetModelId: "codex:gpt-5",
      judgeModelId: "codex:gpt-5",
      budget: new BudgetLedger(50),
      llm: makeFakeLlm(),
    });

    const { survivors, dropped } = partitionByEvalGate(kept, outcome);
    expect(survivors.map((vp) => vp.pattern.id)).toEqual(["win-pattern", "tie-pattern"]);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.patternId).toBe("lose-pattern");
    expect(dropped[0]?.stage).toBe("eval_gate");
    expect(dropped[0]?.reason).toContain("2");
    expect(dropped[0]?.reason).toContain("4");
  });

  it("all patterns losing yields zero survivors (zero-patterns path precondition)", async () => {
    const kept = [losePattern()];
    const outcome = await runEvalGate({
      mode: "strict",
      skillDir: makeSkillDir(),
      skillName: "test-skill",
      kept,
      primaryLanguage: "typescript",
      targetModelId: "codex:gpt-5",
      judgeModelId: "codex:gpt-5",
      budget: new BudgetLedger(50),
      llm: makeFakeLlm(),
    });

    const { survivors, dropped } = partitionByEvalGate(kept, outcome);
    expect(survivors).toHaveLength(0);
    expect(dropped).toHaveLength(1);
  });
});

describe("runEvalGateIfEnabled", () => {
  it("off mode makes no eval calls and returns undefined", async () => {
    const llm = makeFakeLlm();
    const outcome = await runEvalGateIfEnabled({
      mode: "off",
      skillDir: makeSkillDir(),
      skillName: "test-skill",
      kept: [winPattern()],
      primaryLanguage: "typescript",
      targetModelId: "codex:gpt-5",
      judgeModelId: "codex:gpt-5",
      budget: new BudgetLedger(50),
      llm,
    });
    expect(outcome).toBeUndefined();
    expect(llm.calls).toBe(0);
  });

  it("report mode runs the gate", async () => {
    const llm = makeFakeLlm();
    const outcome = await runEvalGateIfEnabled({
      mode: "report",
      skillDir: makeSkillDir(),
      skillName: "test-skill",
      kept: [winPattern()],
      primaryLanguage: "typescript",
      targetModelId: "codex:gpt-5",
      judgeModelId: "codex:gpt-5",
      budget: new BudgetLedger(50),
      llm,
    });
    expect(outcome?.report.results).toHaveLength(1);
    expect(llm.calls).toBe(6);
  });

  it("fails the negative check without LLM calls when SKILL.md lacks anti-trigger text", async () => {
    const llm = makeFakeLlm();
    const outcome = await runEvalGate({
      mode: "strict",
      skillDir: makeSkillDirMissingAntiTrigger(),
      skillName: "test-skill",
      kept: [winPattern()],
      primaryLanguage: "typescript",
      targetModelId: "codex:gpt-5",
      judgeModelId: "codex:gpt-5",
      budget: new BudgetLedger(50),
      llm,
    });
    expect(outcome.report.results[0]).toMatchObject({ verdict: "lose", negativePassed: false });
    expect(outcome.report.results[0]?.negativeReason).toContain("missing anti-trigger routing text");
    expect(outcome.loserIds).toEqual(["win-pattern"]);
    expect(llm.calls).toBe(3); // positive task only; negative check is deterministic
  });
});

describe("runEvalSuite shared budget", () => {
  it("records into a provided ledger instead of a private one", async () => {
    const budget = new BudgetLedger(50);
    await runEvalSuite(
      {
        suite: { skillName: "test-skill", tasks: buildPatternEvalSuite("test-skill", [winPattern()], "typescript").tasks },
        skillDir: makeSkillDir(),
        targetModelId: "codex:gpt-5",
        judgeModelId: "codex:gpt-5",
        maxBudgetUsd: 50,
        budget,
      },
      makeFakeLlm(),
    );
    expect(budget.getEntries()).toHaveLength(6);
  });
});

describe("--eval-gate CLI flag", () => {
  it("defaults to off in repo mode", () => {
    const opts = parseCliArgs(["bun", "distill", "/tmp/my-repo"]);
    expect(opts.mode).toBe("repo");
    if (opts.mode === "repo") expect(opts.evalGate).toBe("off");
  });

  it("bare --eval-gate means report", () => {
    const opts = parseCliArgs(["bun", "distill", "/tmp/my-repo", "--eval-gate"]);
    if (opts.mode === "repo") expect(opts.evalGate).toBe("report");
  });

  it("--eval-gate strict and --eval-gate=report parse", () => {
    const strict = parseCliArgs(["bun", "distill", "/tmp/my-repo", "--eval-gate", "strict"]);
    if (strict.mode === "repo") expect(strict.evalGate).toBe("strict");
    const report = parseCliArgs(["bun", "distill", "/tmp/my-repo", "--eval-gate=report"]);
    if (report.mode === "repo") expect(report.evalGate).toBe("report");
  });

  it("rejects eval modes that would otherwise be silently skipped", () => {
    for (const flag of ["--update", "--dry-run"]) {
      expect(() => parseCliArgs(["bun", "distill", "/tmp/my-repo", flag, "--eval-gate=strict"])).toThrow(/requires a full distillation/);
    }
  });

  it("invalid --eval-gate value is rejected", () => {
    expect(() => parseCliArgs(["bun", "distill", "/tmp/my-repo", "--eval-gate", "bogus"])).toThrow();
  });

  it("from-findings accepts --eval-gate", () => {
    const opts = parseCliArgs([
      "bun",
      "distill",
      "from-findings",
      "/tmp/findings.md",
      "--allow-ungrounded",
      "--eval-gate",
      "strict",
    ]);
    expect(opts.mode).toBe("from-findings");
    if (opts.mode === "from-findings") expect(opts.evalGate).toBe("strict");
  });
});

describe("report schema evalGate field", () => {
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
    patternsKept: 0,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0,
    skillIndexTokens: 0,
  };

  it("parses without evalGate (back-compat)", () => {
    expect(() => DistillReportSchema.parse(baseReport)).not.toThrow();
  });

  it("parses with evalGate results and an eval_gate drop", () => {
    const parsed = DistillReportSchema.parse({
      ...baseReport,
      patternsDropped: [
        {
          patternId: "lose-pattern",
          title: "Losing Pattern Title",
          stage: "eval_gate",
          reason: "A/B eval gate: treatment scored 2 vs control 4.",
        },
      ],
      evalGate: {
        mode: "strict",
        results: [{ patternId: "lose-pattern", treatmentScore: 2, controlScore: 4, verdict: "lose" }],
      },
    });
    expect(parsed.evalGate?.results[0]?.verdict).toBe("lose");
    expect(parsed.patternsDropped[0]?.stage).toBe("eval_gate");
  });
});
