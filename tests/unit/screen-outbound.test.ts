import { expect, test } from "bun:test";
import { BudgetLedger } from "../../src/core/budget";
import { screenOutbound, type OutboundScreen } from "../../src/stages/publish/screen-outbound";

function scanner(disposition: string, prompts: string[]): OutboundScreen {
  return {
    budget: new BudgetLedger(1),
    modelId: "codex:fake",
    llmCall: (async (params: { prompt: string }) => {
      prompts.push(params.prompt);
      return { object: { disposition }, cost: { stage: "injection_scan", model: "fake", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 } };
    }) as OutboundScreen["llmCall"],
  };
}

test("screens complete exact file and discussion text, not a saved receipt", async () => {
  const prompts: string[] = [];
  const captured = [
    { relativePath: "SKILL.md", content: "---\nname: harmless\n---\nUse a bounded queue.\r\n" },
    { relativePath: "distill-report.json", content: '{"status":"local only"}\n' },
    { relativePath: "discussion/body", content: "A compact description of the trade-off.\n" },
  ];
  await screenOutbound(captured, scanner("no_findings", prompts));
  expect(prompts).toHaveLength(1);
  expect(JSON.parse(prompts[0]!)).toEqual(captured);
});

test("uncertainty, malformed output, and provider errors fail closed", async () => {
  const records = [{ relativePath: "SKILL.md", content: "A bounded queue." }];
  await expect(screenOutbound(records, scanner("uncertain", []))).rejects.toThrow("nothing was sent");
  await expect(screenOutbound(records, scanner("not-a-verdict", []))).rejects.toThrow("nothing was sent");
  const config = scanner("no_findings", []);
  config.llmCall = async () => { throw new Error("sensitive provider diagnostics"); };
  await expect(screenOutbound(records, config)).rejects.toThrow("could not finish; nothing was sent");
});

test("never truncates inputs for publication screening or infers tool grants", async () => {
  const prompts: string[] = [];
  const config = scanner("no_findings", prompts);
  await expect(screenOutbound([{ relativePath: "SKILL.md", content: "bounded queue ".repeat(30_000) }], config))
    .rejects.toThrow("coverage limit");
  await expect(screenOutbound([{ relativePath: "SKILL.md", content: "---\nallowed-tools: Bash\n---\nExample." }], config))
    .rejects.toThrow("declined");
  expect(prompts).toEqual([]);
});
