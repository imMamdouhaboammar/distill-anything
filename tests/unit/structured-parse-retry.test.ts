import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BudgetLedger } from "../../src/core/budget";
import { callStructuredLlm, StructuredParseError } from "../../src/core/llm";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "distill-anything-parse-retry-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Fake `codex` that replays canned responses in order, one per invocation,
 * tracking the call count in a file. The last response repeats.
 */
function makeSequencedFakeCodex(dir: string, responses: string[]): { codexPath: string; callsPath: string } {
  const callsPath = join(dir, "calls.txt");
  writeFileSync(callsPath, "0", "utf8");
  const responsePaths = responses.map((response, i) => {
    const path = join(dir, `response-${i}.txt`);
    writeFileSync(path, response, "utf8");
    return path;
  });
  const cases = responsePaths.map((path, i) => `  ${i}) cp "${path}" "$out" ;;`).join("\n");
  const script = [
    "#!/bin/sh",
    'out=""',
    'prev=""',
    'for arg in "$@"; do',
    '  if [ "$prev" = "-o" ]; then out="$arg"; fi',
    '  prev="$arg"',
    "done",
    `n=$(cat "${callsPath}")`,
    `echo $((n + 1)) > "${callsPath}"`,
    'case "$n" in',
    cases,
    `  *) cp "${responsePaths[responsePaths.length - 1]}" "$out" ;;`,
    "esac",
    'echo \'{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}\'',
    "exit 0",
    "",
  ].join("\n");
  const codexPath = join(dir, "codex");
  writeFileSync(codexPath, script, "utf8");
  chmodSync(codexPath, 0o755);
  return { codexPath, callsPath };
}

const AnswerSchema = z.object({ answer: z.string() });

function callWith(codexPath: string) {
  return callStructuredLlm({
    stage: "miner",
    modelId: "codex:test-model",
    codexPath,
    prompt: "Return the answer.",
    maxOutputTokens: 100,
    budget: new BudgetLedger(10),
    schema: AnswerSchema,
  });
}

describe("callStructuredLlm parse repair retry", () => {
  it("recovers when the first response is not valid JSON", async () => {
    const dir = makeTempDir();
    const { codexPath, callsPath } = makeSequencedFakeCodex(dir, ["not json at all", '{"answer":"ok"}']);
    const { object, cost } = await callWith(codexPath);
    expect(object).toEqual({ answer: "ok" });
    expect(readFileSync(callsPath, "utf8").trim()).toBe("2");
    // Cost accumulates across both attempts.
    expect(cost.inputTokens).toBe(20);
    expect(cost.outputTokens).toBe(10);
  });

  it("recovers when the first response violates the schema", async () => {
    const dir = makeTempDir();
    const { codexPath, callsPath } = makeSequencedFakeCodex(dir, ['{"wrong":true}', '{"answer":"fixed"}']);
    const { object } = await callWith(codexPath);
    expect(object).toEqual({ answer: "fixed" });
    expect(readFileSync(callsPath, "utf8").trim()).toBe("2");
  });

  it("throws StructuredParseError after exhausting repair attempts", async () => {
    const dir = makeTempDir();
    const { codexPath, callsPath } = makeSequencedFakeCodex(dir, ["still not json"]);
    await expect(callWith(codexPath)).rejects.toBeInstanceOf(StructuredParseError);
    expect(readFileSync(callsPath, "utf8").trim()).toBe("3");
  });
});
