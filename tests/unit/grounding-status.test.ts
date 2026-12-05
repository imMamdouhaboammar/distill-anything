import { describe, expect, it, mock } from "bun:test";
import { BudgetLedger } from "../../src/core/budget";
import type { CandidatePattern } from "../../src/schemas/pattern";
import { renderPatternFile } from "../../src/stages/05-compiler/render-pattern";

// Mock the LLM boundary so the novelty gate runs deterministically offline.
mock.module("../../src/core/llm", () => ({
  callStructuredLlm: async () => ({
    object: {
      noveltyScore: 5,
      transferabilityScore: 4,
      antiTriggerQuality: "strict",
      verdict: "keep",
      reasoning: "Distinct mechanism the blind baseline missed entirely.",
    },
  }),
}));

mock.module("../../src/stages/04-novelty/baseline", () => ({
  generateBlindBaseline: async () => "Baseline uses a coarse-grained async mutex.",
}));

const { runNoveltyGate } = await import("../../src/stages/04-novelty/judge");

const candidate: CandidatePattern = {
  id: "sharded-epoch-slots",
  title: "Sharded Atomic Slots With Epoch Reclamation",
  category: "concurrency",
  maturityTag: "production_proven",
  evidenceStatus: "seen_explicit",
  problemStatement: "High contention on shared state causes tail-latency spikes under concurrent load.",
  naiveApproach: "Wrapping every operation in a coarse-grained async mutex serializes all callers.",
  repoApproach: "Uses partitioned atomic slots with epoch reclamation to avoid lock contention on hot paths.",
  tradeOffs: ["Increases memory footprint per shard", "More complex debugging when invariants fail"],
  whenToApply: ["When profiling shows lock wait time dominating worker CPU under concurrent load"],
  antiTriggers: ["Do not apply when concurrency is low and simple sequential async suffices"],
  citations: [
    {
      filePath: "src/core/slots.ts",
      startLine: 10,
      endLine: 16,
      verbatimSnippet: "export function claim(slot: Slot): boolean {\n  return slot.epoch === currentEpoch;\n}",
    },
  ],
  transferableRule: "Partition hot state by shard key and reclaim epochs lazily to eliminate global lock contention.",
};

async function runGate(groundingVerified: boolean) {
  return runNoveltyGate({
    patterns: [candidate],
    primaryLanguage: "typescript",
    judgeModelId: "codex:default",
    budget: new BudgetLedger(10),
    groundingVerified,
  });
}

describe("grounding status survives the novelty gate", () => {
  it("keeps ungrounded patterns unverified and labels their citations unverified", async () => {
    const { kept, dropped } = await runGate(false);
    expect(dropped).toHaveLength(0);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.groundingVerified).toBe(false);

    const { markdown } = renderPatternFile(kept[0]!, "typescript");
    expect(markdown).toContain("## Unverified Source Evidence");
    expect(markdown).not.toContain("## Verified Source Evidence");
  });

  it("keeps disk-verified patterns verified and labels their citations verified", async () => {
    const { kept, dropped } = await runGate(true);
    expect(dropped).toHaveLength(0);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.groundingVerified).toBe(true);

    const { markdown } = renderPatternFile(kept[0]!, "typescript");
    expect(markdown).toContain("## Verified Source Evidence");
    expect(markdown).not.toContain("## Unverified Source Evidence");
  });
});
