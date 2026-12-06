import { describe, expect, it, mock } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StageCost } from "../../src/schemas/report";
import type { EvalSuite, EvalTask } from "../../src/eval/runner";

// Deterministic judge: a task whose prompt carries the JUDGE_FAIL marker is
// scored as a treatment failure; every other task passes with a treatment win.
const fakeCost: StageCost = {
  stage: "novelty_judge",
  model: "mock:judge",
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  durationMs: 0,
};

mock.module("../../src/core/llm", () => ({
  callTextLlm: async (params: { prompt: string }) => ({
    text: `stub answer for: ${params.prompt}`,
    cost: fakeCost,
  }),
  callStructuredLlm: async (params: { prompt: string }) => {
    const failed = params.prompt.includes("JUDGE_FAIL");
    return {
      object: {
        controlScore: failed ? 4 : 2,
        treatmentScore: failed ? 2 : 5,
        treatmentPassed: !failed,
        reasoning: failed ? "treatment missed the mark" : "treatment behaved correctly",
      },
      cost: fakeCost,
    };
  },
}));

const { runEvalSuite, EvalSuiteSchema } = await import("../../src/eval/runner");

function makeSkillDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "eval-skill-"));
  writeFileSync(join(dir, "SKILL.md"), "# Test Skill\n\nApply the pattern only when it fits.");
  return dir;
}

function makeTask(id: string, type: EvalTask["type"], judgeFail = false): EvalTask {
  return {
    id,
    type,
    prompt: `Task ${id}: implement the described engineering work in the service layer.${judgeFail ? " JUDGE_FAIL" : ""}`,
    expectedBehavior: `Expected behavior for ${id}: sound engineering practice, no cargo-culting.`,
  };
}

function makeSuite(tasks: EvalTask[]): EvalSuite {
  return { skillName: "test-skill", tasks };
}

async function run(tasks: EvalTask[]) {
  return runEvalSuite({
    suite: makeSuite(tasks),
    skillDir: makeSkillDir(),
    targetModelId: "codex:gpt-5",
    judgeModelId: "codex:gpt-5",
    maxBudgetUsd: 5,
  });
}

const positives = (n: number, failFirst = 0): EvalTask[] =>
  Array.from({ length: n }, (_, i) => makeTask(`p${i + 1}`, "positive", i < failFirst));
const negatives = (n: number, failFirst = 0): EvalTask[] =>
  Array.from({ length: n }, (_, i) => makeTask(`n${i + 1}`, "negative_anti_trigger", i < failFirst));

describe("runEvalSuite ship criteria coverage", () => {
  it("a negative-only suite is schema-valid but cannot pass ship criteria", async () => {
    const suite = makeSuite(negatives(1));
    expect(() => EvalSuiteSchema.parse(suite)).not.toThrow();

    const result = await run(suite.tasks);
    expect(result.negativePasses).toBe(1);
    expect(result.negativeTotal).toBe(1);
    expect(result.positiveTotal).toBe(0);
    expect(result.passedShipCriteria).toBe(false);
  });

  it("a positive-only suite cannot pass ship criteria", async () => {
    const result = await run(positives(1));
    expect(result.positiveWins).toBe(1);
    expect(result.positiveTotal).toBe(1);
    expect(result.negativeTotal).toBe(0);
    expect(result.passedShipCriteria).toBe(false);
  });

  it("insufficient task counts cannot pass even when every task passes", async () => {
    const tooFewPositives = await run([...positives(2), ...negatives(2)]);
    expect(tooFewPositives.passedShipCriteria).toBe(false);

    const tooFewNegatives = await run([...positives(3), ...negatives(1)]);
    expect(tooFewNegatives.passedShipCriteria).toBe(false);
  });

  it("the documented 3 positive + 2 negative composition passes when thresholds are met", async () => {
    const result = await run([...positives(3), ...negatives(2)]);
    expect(result.positiveWins).toBe(3);
    expect(result.negativePasses).toBe(2);
    expect(result.passedShipCriteria).toBe(true);
  });

  it("the documented composition still fails when a negative task fails", async () => {
    const result = await run([...positives(3), ...negatives(2, 1)]);
    expect(result.negativePasses).toBe(1);
    expect(result.passedShipCriteria).toBe(false);
  });

  it("the documented composition fails when positives win fewer than 2/3", async () => {
    const result = await run([...positives(3, 2), ...negatives(2)]);
    expect(result.positiveWins).toBe(1);
    expect(result.passedShipCriteria).toBe(false);
  });
});
