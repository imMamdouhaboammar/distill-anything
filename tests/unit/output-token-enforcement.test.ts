import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedger } from "../../src/core/budget";
import { OutputTokenLimitExceededError, buildCodexExecArgs, callTextLlm } from "../../src/core/llm";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "distill-anything-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Fake `codex` executable: writes a fixed answer to the -o file and reports fixed usage. */
function writeFakeCodex(dir: string, outputTokens: number): string {
  const scriptPath = join(dir, "codex");
  const lines = [
    "#!/bin/sh",
    "cat > /dev/null",
    'out=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "-o" ]; then out="$a"; fi',
    '  prev="$a"',
    "done",
    'printf \'fake answer\' > "$out"',
    `echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":${outputTokens}}}'`,
    "exit 0",
  ];
  writeFileSync(scriptPath, lines.join("\n"), { mode: 0o755 });
  return scriptPath;
}

describe("Codex output-token bound enforcement", () => {
  it("surfaces usage beyond maxOutputTokens instead of silently accepting it", async () => {
    const dir = makeTempDir();
    const codexPath = writeFakeCodex(dir, 5000);
    const budget = new BudgetLedger(100);

    let caught: unknown;
    try {
      await callTextLlm({
        stage: "miner",
        modelId: "codex:gpt-5",
        codexPath,
        prompt: "extract patterns",
        maxOutputTokens: 100,
        budget,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OutputTokenLimitExceededError);
    if (caught instanceof OutputTokenLimitExceededError) {
      expect(caught.maxOutputTokens).toBe(100);
      expect(caught.actualOutputTokens).toBe(5000);
    }
    // Best-effort accounting: the actual usage is still recorded in the ledger.
    const entries = budget.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.outputTokens).toBe(5000);
    expect(budget.getTotalCostUsd()).toBeGreaterThan(0);
  });

  it("accepts usage within maxOutputTokens and records it", async () => {
    const dir = makeTempDir();
    const codexPath = writeFakeCodex(dir, 50);
    const budget = new BudgetLedger(100);

    const { text, cost } = await callTextLlm({
      stage: "miner",
      modelId: "codex:gpt-5",
      codexPath,
      prompt: "extract patterns",
      maxOutputTokens: 100,
      budget,
    });

    expect(text).toBe("fake answer");
    expect(cost.outputTokens).toBe(50);
    expect(budget.getEntries()).toHaveLength(1);
  });

  it("does not add an unsupported output-limit flag to the codex exec args", () => {
    const args = buildCodexExecArgs({ modelName: "gpt-5", outPath: "/tmp/out.txt" });
    for (const arg of args) {
      expect(arg.toLowerCase()).not.toContain("output-token");
      expect(arg.toLowerCase()).not.toContain("max-output");
    }
  });
});
