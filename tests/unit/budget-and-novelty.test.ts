import { describe, expect, it } from "bun:test";
import { BudgetExceededError, BudgetLedger } from "../../src/core/budget";
import { loadPromptTemplate, renderTemplate } from "../../src/core/prompts";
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

describe("BudgetLedger reservations (parallel calls)", () => {
  // openai:gpt-4o-mini pricing: $0.15/M input, $0.60/M output.
  // maxOutputTokens 1_000_000 makes each call's estimate ~$0.60.
  const MODEL = "openai:gpt-4o-mini";
  const EST_TOKENS = 1_000_000;

  it("rejects the second reservation when combined in-flight estimates exceed the cap", async () => {
    const ledger = new BudgetLedger(1.0);
    let releaseFirst!: () => void;
    const firstCallGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    // Mirrors executeCodexCall: reserve synchronously, await the subprocess, then settle.
    const runCall = async () => {
      const reservation = ledger.reserve(MODEL, "prompt", EST_TOKENS);
      await firstCallGate;
      return reservation.settle("novelty_judge", MODEL, 0, 0, 1);
    };

    const first = runCall(); // reserves ~$0.60 synchronously, then awaits
    expect(ledger.getTotalCostUsd()).toBe(0);
    expect(() => ledger.reserve(MODEL, "prompt", EST_TOKENS)).toThrow(BudgetExceededError);
    releaseFirst();
    await first;
    expect(ledger.getReservedUsd()).toBe(0);
  });

  it("settles a reservation against actual usage and frees the unused estimate", () => {
    const ledger = new BudgetLedger(1.0);
    const reservation = ledger.reserve(MODEL, "prompt", EST_TOKENS);
    const entry = reservation.settle("novelty_judge", MODEL, 0, 0, 1);
    expect(entry.costUsd).toBe(0);
    expect(ledger.getTotalCostUsd()).toBe(0);
    expect(ledger.getReservedUsd()).toBe(0);
    // Full capacity is available again after settling below the estimate.
    expect(() => ledger.reserve(MODEL, "prompt", EST_TOKENS)).not.toThrow();
  });

  it("releases a failed call's reservation without leaking capacity", () => {
    const ledger = new BudgetLedger(1.0);
    const reservation = ledger.reserve(MODEL, "prompt", EST_TOKENS);
    reservation.release();
    reservation.release(); // idempotent
    expect(ledger.getTotalCostUsd()).toBe(0);
    expect(ledger.getReservedUsd()).toBe(0);
    expect(() => ledger.reserve(MODEL, "prompt", EST_TOKENS)).not.toThrow();
  });

  it("counts outstanding reservations in assertWithinBudget", () => {
    const ledger = new BudgetLedger(1.0);
    ledger.reserve(MODEL, "prompt", EST_TOKENS);
    expect(() => ledger.assertWithinBudget(MODEL, "prompt", EST_TOKENS)).toThrow(BudgetExceededError);
  });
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
