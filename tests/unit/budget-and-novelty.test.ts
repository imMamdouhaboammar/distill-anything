import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetExceededError, BudgetLedger } from "../../src/core/budget";
import { callTextLlm } from "../../src/core/llm";
import { loadPromptTemplate, renderTemplate } from "../../src/core/prompts";
import { countTokens } from "../../src/core/tokens";
import { passesNoveltyThreshold } from "../../src/stages/04-novelty/judge";

describe("BudgetLedger", () => {
  it("tracks usage and throws BudgetExceededError before exceeding cap", () => {
    const ledger = new BudgetLedger(0.05);
    ledger.recordUsage("miner", "openai:gpt-4.1-mini", 10_000, 2_000, 500);
    expect(ledger.getTotalCostUsd()).toBeGreaterThan(0);

    expect(() =>
      ledger.assertWithinBudget("anthropic:claude-opus-4-5", "hello world ".repeat(3500), 4096),
    ).toThrow(BudgetExceededError);
  });
});

describe("executeCodexCall failed-attempt accounting (issue #36)", () => {
  const MODEL = "codex:gpt-5"; // pricing: $1.25/M input, $10/M output
  const SUCCESS_USAGE = { inputTokens: 2_000, outputTokens: 500 }; // $0.0075
  const FAILED_USAGE = { inputTokens: 100_000, outputTokens: 10_000 }; // $0.225

  function usageLine(usage: { inputTokens: number; outputTokens: number }): string {
    return `{"type":"turn.completed","usage":{"input_tokens":${usage.inputTokens},"output_tokens":${usage.outputTokens}}}`;
  }

  /** Fake codex CLI: attempt 1 runs `firstAttempt` shell lines; later attempts succeed. */
  function writeFakeCodex(firstAttempt: string[]): { codexPath: string; countFile: string } {
    const dir = mkdtempSync(join(tmpdir(), "distill-fake-codex-"));
    const countFile = join(dir, "count");
    const codexPath = join(dir, "fake-codex");
    const lines = [
      "#!/bin/sh",
      `COUNT_FILE="${countFile}"`,
      "COUNT=0",
      'if [ -f "$COUNT_FILE" ]; then COUNT=$(cat "$COUNT_FILE"); fi',
      "COUNT=$((COUNT + 1))",
      'echo "$COUNT" > "$COUNT_FILE"',
      'OUT=""',
      'PREV=""',
      'for a in "$@"; do',
      '  if [ "$PREV" = "-o" ]; then OUT="$a"; fi',
      '  PREV="$a"',
      "done",
      'if [ "$COUNT" -eq 1 ]; then',
      ...firstAttempt.map((l) => `  ${l}`),
      "  :",
      "fi",
      `echo '${usageLine(SUCCESS_USAGE)}'`,
      "printf 'final answer' > \"$OUT\"",
      "exit 0",
    ];
    writeFileSync(codexPath, lines.join("\n"), { mode: 0o755 });
    return { codexPath, countFile };
  }

  function failWith(usage: { inputTokens: number; outputTokens: number } | null): string[] {
    const lines: string[] = [];
    if (usage) lines.push(`echo '${usageLine(usage)}'`);
    lines.push("echo 'error: 503 overloaded' >&2", "exit 1");
    return lines;
  }

  it("accounts observed usage from a failed attempt before retrying", async () => {
    const { codexPath } = writeFakeCodex(failWith(FAILED_USAGE));
    const budget = new BudgetLedger(10);
    const { text } = await callTextLlm({
      stage: "miner",
      modelId: MODEL,
      codexPath,
      prompt: "hello",
      maxOutputTokens: 1000,
      budget,
    });
    expect(text).toBe("final answer");
    const entries = budget.getEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.inputTokens).toBe(FAILED_USAGE.inputTokens);
    expect(entries[0]?.outputTokens).toBe(FAILED_USAGE.outputTokens);
    expect(budget.getTotalCostUsd()).toBeCloseTo(0.225 + 0.0075, 6);
  }, 20000);

  it("conservatively charges the pre-call estimate when a failed attempt reports no usage", async () => {
    const { codexPath } = writeFakeCodex(failWith(null));
    const budget = new BudgetLedger(10);
    const { text } = await callTextLlm({
      stage: "miner",
      modelId: MODEL,
      codexPath,
      prompt: "hello",
      maxOutputTokens: 1000,
      budget,
    });
    expect(text).toBe("final answer");
    const entries = budget.getEntries();
    expect(entries).toHaveLength(2);
    const expectedEstimate = budget.estimateCallCost(MODEL, countTokens("\nhello"), 1000);
    expect(entries[0]?.costUsd).toBeCloseTo(expectedEstimate, 10);
    expect(budget.getTotalCostUsd()).toBeCloseTo(expectedEstimate + 0.0075, 6);
  }, 20000);

  it("refuses to retry when the failed attempt's accounted usage exhausts the budget", async () => {
    const { codexPath, countFile } = writeFakeCodex(failWith(FAILED_USAGE));
    const budget = new BudgetLedger(0.23); // failed attempt costs $0.225; retry estimate ~$0.0100 no longer fits
    await expect(
      callTextLlm({
        stage: "miner",
        modelId: MODEL,
        codexPath,
        prompt: "hello",
        maxOutputTokens: 1000,
        budget,
      }),
    ).rejects.toThrow(BudgetExceededError);
    expect(readFileSync(countFile, "utf8").trim()).toBe("1"); // subprocess ran exactly once
    expect(budget.getEntries()).toHaveLength(1);
    expect(budget.getTotalCostUsd()).toBeCloseTo(0.225, 6);
  }, 20000);

  it("records exactly one entry for a normal first-attempt success", async () => {
    const { codexPath } = writeFakeCodex([]);
    const budget = new BudgetLedger(10);
    const { text, cost } = await callTextLlm({
      stage: "miner",
      modelId: MODEL,
      codexPath,
      prompt: "hello",
      maxOutputTokens: 1000,
      budget,
    });
    expect(text).toBe("final answer");
    expect(cost.costUsd).toBeCloseTo(0.0075, 6);
    expect(budget.getEntries()).toHaveLength(1);
    expect(budget.getTotalCostUsd()).toBeCloseTo(0.0075, 6);
  }, 20000);
});

describe("Novelty Gate deterministic threshold", () => {
  it("requires verdict=keep, novelty>=4, transferability>=3, antiTriggerQuality!=weak", () => {
    expect(
      passesNoveltyThreshold({
        noveltyScore: 4,
        transferabilityScore: 3,
        antiTriggerQuality: "adequate",
        verdict: "keep",
        reasoning: "Valid architectural delta with clear anti-triggers.",
      }),
    ).toBe(true);

    expect(
      passesNoveltyThreshold({
        noveltyScore: 3,
        transferabilityScore: 5,
        antiTriggerQuality: "strict",
        verdict: "keep",
        reasoning: "Judge said keep but score is 3.",
      }),
    ).toBe(false);

    expect(
      passesNoveltyThreshold({
        noveltyScore: 5,
        transferabilityScore: 4,
        antiTriggerQuality: "weak",
        verdict: "keep",
        reasoning: "Weak anti-triggers should be rejected.",
      }),
    ).toBe(false);
  });
});

describe("Novelty Gate prompt calibration", () => {
  it("renders novelty-baseline.md with senior idiomatic standard and no unresolved placeholders", () => {
    const rendered = renderTemplate(loadPromptTemplate("novelty-baseline.md"), {
      primaryLanguage: "go",
      problemStatement: "Publish an updated float64 setting concurrently.",
    });
    expect(rendered).toContain("idiomatic, production-grade solution");
    expect(rendered).toContain("senior engineer in go");
    expect(rendered).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
  });

  it("renders novelty-judge.md with Strict Novelty Calibration and Penalty Rule", () => {
    const rendered = renderTemplate(loadPromptTemplate("novelty-judge.md"), {
      problemStatement: "Concurrent float64 setting update",
      blindBaseline: "Use atomic.Uint64 with math.Float64bits",
      title: "Atomic float reset",
      category: "concurrency",
      naiveApproach: "Mutex",
      repoApproach: "math.Float64bits",
      tradeOffs: "Single scalar only",
      whenToApply: "Independent scalar",
      antiTriggers: "Multi-field atomic update",
      transferableRule: "Normalize sentinel before atomic store",
    });
    expect(rendered).toContain("Strict Novelty Calibration");
    expect(rendered).toContain("Penalty Rule");
    expect(rendered).not.toMatch(/\{\{[a-zA-Z0-9_]+\}\}/);
  });
});
