import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BudgetLedger } from "../../src/core/budget";
import { callStructuredLlm } from "../../src/core/llm";
import { IncrementalUpdateOutputSchema } from "../../src/stages/update/incremental";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "distill-anything-optional-fields-"));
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
 * Builds a fake `codex` executable that replays a canned structured response:
 * it copies the --output-schema file it receives to a capture path (so tests can
 * assert on the exact wire schema) and writes the canned response to the -o path.
 */
function makeFakeCodex(dir: string, response: unknown): { codexPath: string; schemaCapturePath: string } {
  const responsePath = join(dir, "response.json");
  const schemaCapturePath = join(dir, "wire-schema.json");
  writeFileSync(responsePath, JSON.stringify(response), "utf8");
  const script = [
    "#!/bin/sh",
    'out=""',
    'schema=""',
    'prev=""',
    'for arg in "$@"; do',
    '  if [ "$prev" = "-o" ]; then out="$arg"; fi',
    '  if [ "$prev" = "--output-schema" ]; then schema="$arg"; fi',
    '  prev="$arg"',
    "done",
    `if [ -n "$schema" ]; then cp "$schema" "${schemaCapturePath}"; fi`,
    `cp "${responsePath}" "$out"`,
    'echo \'{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":8}}\'',
    "exit 0",
    "",
  ].join("\n");
  const codexPath = join(dir, "codex");
  writeFileSync(codexPath, script, "utf8");
  chmodSync(codexPath, 0o755);
  return { codexPath, schemaCapturePath };
}

function asRecord(node: unknown): Record<string, unknown> {
  if (typeof node !== "object" || node === null || Array.isArray(node)) {
    throw new Error(`expected a JSON schema object, got: ${JSON.stringify(node)}`);
  }
  return node as Record<string, unknown>;
}

function admitsNull(node: unknown): boolean {
  const obj = asRecord(node);
  const type = obj.type;
  if (type === "null") return true;
  if (Array.isArray(type) && type.includes("null")) return true;
  if (Array.isArray(obj.enum) && obj.enum.includes(null)) return true;
  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = obj[key];
    if (Array.isArray(variants) && variants.some((v) => admitsNull(v))) return true;
  }
  return false;
}

function propertiesOf(node: unknown): Record<string, unknown> {
  return asRecord(asRecord(node).properties);
}

function arrayItemsOf(node: unknown): unknown {
  const wrapper = asRecord(node);
  const variants = Array.isArray(wrapper.anyOf) ? wrapper.anyOf : [wrapper];
  const array = variants.map(asRecord).find((variant) => variant.type === "array");
  if (!array) throw new Error("Expected an array variant on the wire");
  return array.items;
}

function requiredOf(node: unknown): string[] {
  const required = asRecord(node).required;
  if (!Array.isArray(required)) return [];
  return required.filter((entry): entry is string => typeof entry === "string");
}

const DecisionSchema = z.object({
  patternId: z.string().min(1),
  reason: z.string().min(1),
  replacementNote: z.object({ text: z.string().min(1) }).optional(),
  priority: z.number().int().optional(),
  mode: z.enum(["keep", "drop"]).optional(),
  nickname: z.string().nullable().optional(),
});

async function runDecisionCall(response: unknown): Promise<{
  object: z.infer<typeof DecisionSchema>;
  wireSchema: Record<string, unknown>;
}> {
  const dir = makeTempDir();
  const { codexPath, schemaCapturePath } = makeFakeCodex(dir, response);
  const { object } = await callStructuredLlm({
    stage: "incremental_updater",
    modelId: "codex:gpt-5.4",
    codexPath,
    prompt: "Decide the fate of the pattern.",
    schema: DecisionSchema,
    maxOutputTokens: 1024,
    budget: new BudgetLedger(10),
  });
  const wireSchema = asRecord(JSON.parse(readFileSync(schemaCapturePath, "utf8")));
  return { object, wireSchema };
}

describe("Codex structured output optional-field semantics (issue #72)", () => {
  it("encodes optional wire fields as nullable while keeping every key required", async () => {
    const { wireSchema } = await runDecisionCall({ patternId: "p-1", reason: "still valid" });
    const props = propertiesOf(wireSchema);

    // Strict Codex schemas list every property in required...
    expect(requiredOf(wireSchema).sort()).toEqual(Object.keys(props).sort());
    expect(wireSchema.additionalProperties).toBe(false);

    // ...but fields that were optional in Zod must admit null on the wire,
    // while genuinely required fields must not.
    expect(admitsNull(props.patternId)).toBe(false);
    expect(admitsNull(props.reason)).toBe(false);
    expect(admitsNull(props.replacementNote)).toBe(true);
    expect(admitsNull(props.priority)).toBe(true);
    expect(admitsNull(props.mode)).toBe(true);
    expect(props.mode).toEqual({ anyOf: [{ type: "string", enum: ["keep", "drop"] }, { type: "null" }] });
    expect(admitsNull(props.nickname)).toBe(true);
  });

  it("normalizes null optional fields to absent before Zod validation", async () => {
    const { object } = await runDecisionCall({
      patternId: "p-1",
      reason: "superseded",
      replacementNote: null,
      priority: null,
      mode: null,
      nickname: null,
    });
    expect(object.patternId).toBe("p-1");
    expect(object.replacementNote).toBeUndefined();
    expect(object.priority).toBeUndefined();
    expect(object.mode).toBeUndefined();
    // nickname is genuinely nullable in Zod, so its null is a real value, not an omission.
    expect(object.nickname).toBeNull();
  });

  it("accepts responses that omit optional fields entirely", async () => {
    const { object } = await runDecisionCall({ patternId: "p-1", reason: "still valid" });
    expect(object).toEqual({ patternId: "p-1", reason: "still valid" });
  });

  it("preserves present optional field values", async () => {
    const { object } = await runDecisionCall({
      patternId: "p-1",
      reason: "promoted",
      replacementNote: { text: "use the bounded queue instead" },
      priority: 3,
      mode: "keep",
      nickname: "queue",
    });
    expect(object.replacementNote).toEqual({ text: "use the bounded queue instead" });
    expect(object.priority).toBe(3);
    expect(object.mode).toBe("keep");
    expect(object.nickname).toBe("queue");
  });

  it("still rejects a response that omits a genuinely required field", async () => {
    await expect(runDecisionCall({ patternId: "p-1" })).rejects.toThrow();
  });

  it("still rejects null for a genuinely required field", async () => {
    await expect(runDecisionCall({ patternId: "p-1", reason: null })).rejects.toThrow();
  });
});

const replacementPattern = {
  id: "bounded-retry-queue",
  title: "Bounded retry queue with jitter",
  category: "error_resilience",
  maturityTag: "production_proven",
  evidenceStatus: "seen_explicit",
  problemStatement: "Unbounded retries amplify outages when a downstream dependency is already saturated.",
  naiveApproach: "Retry immediately in a tight loop until the call succeeds, regardless of load.",
  repoApproach:
    "A bounded queue holds pending retries with exponential backoff and jitter, capping in-flight attempts and shedding load past a fixed depth.",
  tradeOffs: ["Adds latency for requests that would have succeeded on an immediate retry.", "Queue depth must be tuned per dependency."],
  whenToApply: ["Calls fan out to a shared dependency with strict rate limits."],
  antiTriggers: ["The operation is idempotent and cheap with no shared bottleneck.", "Latency budget is tighter than one backoff interval."],
  citations: [
    {
      filePath: "src/queue.ts",
      startLine: 10,
      endLine: 24,
      commitSha: null,
      verbatimSnippet: "const queue = new BoundedQueue({ maxDepth: 64 });",
    },
  ],
  transferableRule: "Bound retry queues and add jitter whenever retries target a shared dependency.",
};

describe("incremental update structured output (issue #72 blast radius)", () => {
  async function runIncrementalCall(response: unknown): Promise<{
    object: z.infer<typeof IncrementalUpdateOutputSchema>;
    wireSchema: Record<string, unknown>;
  }> {
    const dir = makeTempDir();
    const { codexPath, schemaCapturePath } = makeFakeCodex(dir, response);
    const { object } = await callStructuredLlm({
      stage: "incremental_updater",
      modelId: "codex:gpt-5.4",
      codexPath,
      prompt: "Decide promotions and deprecations.",
      schema: IncrementalUpdateOutputSchema,
      maxOutputTokens: 6144,
      budget: new BudgetLedger(10),
    });
    const wireSchema = asRecord(JSON.parse(readFileSync(schemaCapturePath, "utf8")));
    return { object, wireSchema };
  }

  it("makes replacementPattern and updatedCitation nullable on the wire only", async () => {
    const { wireSchema } = await runIncrementalCall({ promotions: [], deprecations: [], additions: [] });
    const props = propertiesOf(wireSchema);

    const promotionItems = arrayItemsOf(props.promotions);
    const promotionProps = propertiesOf(promotionItems);
    expect(requiredOf(promotionItems).sort()).toEqual(Object.keys(promotionProps).sort());
    expect(admitsNull(promotionProps.updatedCitation)).toBe(true);
    expect(admitsNull(promotionProps.patternId)).toBe(false);

    const deprecationItems = arrayItemsOf(props.deprecations);
    const deprecationProps = propertiesOf(deprecationItems);
    expect(requiredOf(deprecationItems).sort()).toEqual(Object.keys(deprecationProps).sort());
    expect(admitsNull(deprecationProps.replacementPattern)).toBe(true);
    expect(admitsNull(deprecationProps.reason)).toBe(false);
  });

  it("lets a decision omit its replacement pattern and citation update via null", async () => {
    const { object } = await runIncrementalCall({
      promotions: [{ patternId: "p-1", reason: "evidence unchanged", updatedCitation: null }],
      deprecations: [{ patternId: "p-2", reason: "no longer practiced", replacementPattern: null }],
      additions: [],
    });
    expect(object.promotions[0]?.updatedCitation).toBeUndefined();
    expect(object.deprecations[0]?.replacementPattern).toBeUndefined();
  });

  it("omits runtime defaults from the wire and restores them for absent arrays", async () => {
    const { object, wireSchema } = await runIncrementalCall({
      promotions: null,
      deprecations: null,
      additions: null,
    });
    expect(object).toEqual({ promotions: [], deprecations: [], additions: [] });
    const wireAdditions = asRecord(propertiesOf(wireSchema).additions);
    expect(admitsNull(wireAdditions)).toBe(true);
    expect(JSON.stringify(wireAdditions)).not.toContain('"default"');
  });

  it("preserves a present replacement pattern and strips only its nested null optionals", async () => {
    const { object } = await runIncrementalCall({
      promotions: [
        {
          patternId: "p-1",
          reason: "citation moved",
          updatedCitation: {
            filePath: "src/queue.ts",
            startLine: 10,
            endLine: 24,
            verbatimSnippet: "const queue = new BoundedQueue({ maxDepth: 64 });",
          },
        },
      ],
      deprecations: [{ patternId: "p-2", reason: "superseded", replacementPattern }],
      additions: [],
    });
    expect(object.promotions[0]?.updatedCitation?.filePath).toBe("src/queue.ts");
    const parsed = object.deprecations[0]?.replacementPattern;
    expect(parsed?.id).toBe("bounded-retry-queue");
    // commitSha is optional in EvidenceCitationSchema; the wire null means "absent".
    expect(parsed?.citations[0]?.commitSha).toBeUndefined();
  });
});
