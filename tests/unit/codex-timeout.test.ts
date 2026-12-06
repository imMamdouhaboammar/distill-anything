import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { BudgetLedger } from "../../src/core/budget";
import { callStructuredLlm, callTextLlm } from "../../src/core/llm";

const fixtureDir = mkdtempSync(join(tmpdir(), "distill-codex-fixture-"));
const fakeCodex = join(fixtureDir, process.platform === "win32" ? "fake-codex.exe" : "fake-codex");
const priorTimeout = process.env.DISTILL_CODEX_TIMEOUT_MS;

beforeAll(() => {
  const build = Bun.spawnSync([
    process.execPath,
    "build",
    "--compile",
    resolve("tests/fixtures/fake-codex.ts"),
    "--outfile",
    fakeCodex,
  ]);
  if (build.exitCode !== 0) throw new Error(new TextDecoder().decode(build.stderr));
}, 30_000);

afterEach(() => {
  if (priorTimeout === undefined) delete process.env.DISTILL_CODEX_TIMEOUT_MS;
  else process.env.DISTILL_CODEX_TIMEOUT_MS = priorTimeout;
});

afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

function markerEntries(path: string): { pid: number; outputPath: string; startedAt: number }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { pid: number; outputPath: string; startedAt: number });
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("call did not respect its deadline")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("Codex process lifecycle", () => {
  it("terminates a stalled call once, reports a timeout, and removes its temporary output", async () => {
    process.env.DISTILL_CODEX_TIMEOUT_MS = "500";
    const marker = join(fixtureDir, "hang.jsonl");
    const budget = new BudgetLedger(10);
    const call = callTextLlm({
      stage: "miner",
      modelId: "codex:default",
      codexPath: fakeCodex,
      prompt: JSON.stringify({ mode: "hang", marker }),
      maxOutputTokens: 100,
      budget,
    });
    try {
      await expect(within(call, 2_000)).rejects.toMatchObject({ name: "CodexTimeoutError" });
      const entries = markerEntries(marker);
      expect(entries).toHaveLength(1);
      expect(budget.getReservedUsd()).toBe(0);
      expect(budget.getEntries()[0]?.estimated).toBe(true);
      expect(isRunning(entries[0]!.pid)).toBe(false);
      expect(existsSync(dirname(entries[0]!.outputPath))).toBe(false);
    } finally {
      for (const entry of markerEntries(marker)) {
        if (isRunning(entry.pid)) process.kill(entry.pid, "SIGKILL");
      }
      await call.catch(() => {});
    }
  }, 10_000);

  it("preserves successful structured output and token usage", async () => {
    const marker = join(fixtureDir, "success.jsonl");
    const budget = new BudgetLedger(10);
    const result = await callStructuredLlm({
      stage: "miner",
      modelId: "codex:default",
      codexPath: fakeCodex,
      prompt: JSON.stringify({ mode: "success", marker }),
      maxOutputTokens: 100,
      budget,
      schema: z.object({ answer: z.string() }),
    });
    expect(result.object).toEqual({ answer: "ok" });
    expect(result.cost.inputTokens).toBe(9);
    expect(result.cost.outputTokens).toBe(4);
    expect(budget.getEntries()).toHaveLength(1);
    expect(existsSync(dirname(markerEntries(marker)[0]!.outputPath))).toBe(false);
  });

  it("preserves nonzero exit errors without retrying a non-retryable failure", async () => {
    const marker = join(fixtureDir, "error.jsonl");
    await expect(callTextLlm({
      stage: "miner",
      modelId: "codex:default",
      codexPath: fakeCodex,
      prompt: JSON.stringify({ mode: "error", marker }),
      maxOutputTokens: 100,
      budget: new BudgetLedger(10),
    })).rejects.toThrow("codex exec failed (exit 19): fixture failure");
    expect(markerEntries(marker)).toHaveLength(1);
    expect(existsSync(dirname(markerEntries(marker)[0]!.outputPath))).toBe(false);
  });

  it("rechecks the budget and preserves retries for transient failures", async () => {
    process.env.DISTILL_CODEX_TIMEOUT_MS = "5000";
    const marker = join(fixtureDir, "retry.jsonl");
    class CountingBudget extends BudgetLedger {
      checks = 0;
      override assertWithinBudget(modelId: string, prompt: string, maxOutputTokens: number): number {
        this.checks++;
        return super.assertWithinBudget(modelId, prompt, maxOutputTokens);
      }
    }
    const budget = new CountingBudget(10);
    const result = await callTextLlm({
      stage: "miner",
      modelId: "codex:default",
      codexPath: fakeCodex,
      prompt: JSON.stringify({ mode: "retry", marker }),
      maxOutputTokens: 100,
      budget,
    });
    expect(result.text).toBe('{"answer":"ok"}');
    expect(markerEntries(marker)).toHaveLength(2);
    expect(budget.checks).toBe(2);
    expect(budget.getEntries()).toHaveLength(2);
    expect(budget.getEntries()[0]?.estimated).toBe(true);
  }, 10_000);

  it("uses one deadline across a retry and a stalled second attempt", async () => {
    const timeoutMs = 2_500;
    process.env.DISTILL_CODEX_TIMEOUT_MS = String(timeoutMs);
    const marker = join(fixtureDir, "retry-hang.jsonl");
    const call = callTextLlm({
      stage: "miner",
      modelId: "codex:default",
      codexPath: fakeCodex,
      prompt: JSON.stringify({ mode: "retry-hang", marker }),
      maxOutputTokens: 100,
      budget: new BudgetLedger(10),
    });
    try {
      await expect(within(call, 6_000)).rejects.toMatchObject({ name: "CodexTimeoutError", timeoutMs });
      const entries = markerEntries(marker);
      expect(entries).toHaveLength(2);
      expect(Date.now() - entries[1]!.startedAt).toBeLessThan(timeoutMs - 200);
      for (const entry of entries) {
        expect(isRunning(entry.pid)).toBe(false);
        expect(existsSync(dirname(entry.outputPath))).toBe(false);
      }
    } finally {
      for (const entry of markerEntries(marker)) {
        if (isRunning(entry.pid)) process.kill(entry.pid, "SIGKILL");
      }
      await call.catch(() => {});
    }
  }, 10_000);

  it("rejects invalid deadline settings before launching a process", async () => {
    const marker = join(fixtureDir, "invalid.jsonl");
    for (const value of ["", "0", "-1", "1.5", "no", "2147483648"]) {
      process.env.DISTILL_CODEX_TIMEOUT_MS = value;
      await expect(callTextLlm({
        stage: "miner",
        modelId: "codex:default",
        codexPath: fakeCodex,
        prompt: JSON.stringify({ mode: "success", marker }),
        maxOutputTokens: 100,
        budget: new BudgetLedger(10),
      })).rejects.toThrow("DISTILL_CODEX_TIMEOUT_MS must be an integer");
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps concurrent timed-out calls and their temporary outputs separate", async () => {
    process.env.DISTILL_CODEX_TIMEOUT_MS = "600";
    const markers = [join(fixtureDir, "concurrent-a.jsonl"), join(fixtureDir, "concurrent-b.jsonl")];
    const settled = Promise.allSettled(markers.map((marker) => callTextLlm({
      stage: "miner",
      modelId: "codex:default",
      codexPath: fakeCodex,
      prompt: JSON.stringify({ mode: "hang", marker }),
      maxOutputTokens: 100,
      budget: new BudgetLedger(10),
    })));
    try {
      const results = await within(settled, 3_000);
      const entries = markers.map((marker) => markerEntries(marker));
      for (const result of results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect(result.reason).toMatchObject({ name: "CodexTimeoutError" });
      }
      expect(entries[0]).toHaveLength(1);
      expect(entries[1]).toHaveLength(1);
      expect(entries[0]![0]!.pid).not.toBe(entries[1]![0]!.pid);
      expect(entries[0]![0]!.outputPath).not.toBe(entries[1]![0]!.outputPath);
      for (const entry of entries.flat()) {
        expect(isRunning(entry.pid)).toBe(false);
        expect(existsSync(dirname(entry.outputPath))).toBe(false);
      }
    } finally {
      for (const entry of markers.flatMap(markerEntries)) {
        if (isRunning(entry.pid)) process.kill(entry.pid, "SIGKILL");
      }
      await settled;
    }
  }, 10_000);

  it("prevents concurrent subprocess dispatch from oversubscribing a shared ledger", async () => {
    const budget = new BudgetLedger(0.001);
    const first = join(fixtureDir, "ledger-first.jsonl");
    const second = join(fixtureDir, "ledger-second.jsonl");
    const run = (marker: string) => callTextLlm({
      stage: "novelty_judge",
      modelId: "codex:default",
      codexPath: fakeCodex,
      prompt: JSON.stringify({ mode: "success", marker }),
      maxOutputTokens: 120,
      budget,
    });
    const result = run(first);
    await expect(run(second)).rejects.toHaveProperty("name", "BudgetExceededError");
    await result;
    expect(existsSync(second)).toBe(false);
    expect(budget.getReservedUsd()).toBe(0);
  });

  it("does not start a child when the budget cannot cover the call", async () => {
    const marker = join(fixtureDir, "budget.jsonl");
    await expect(callTextLlm({
      stage: "miner",
      modelId: "codex:default",
      codexPath: fakeCodex,
      prompt: JSON.stringify({ mode: "success", marker }),
      maxOutputTokens: 100,
      budget: new BudgetLedger(0),
    })).rejects.toMatchObject({ name: "BudgetExceededError" });
    expect(existsSync(marker)).toBe(false);
  });
});
