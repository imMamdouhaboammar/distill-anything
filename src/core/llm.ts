import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { BudgetLedger } from "./budget";
import { countTokens } from "./tokens";
import { findCodexExecutable } from "./codex-discovery";
import type { ReasoningEffort } from "./config";
import type { StageCost } from "../schemas/report";

export class MissingApiKeyError extends Error {
  constructor(
    public readonly provider: string,
    public readonly envVar: string,
  ) {
    super(`Missing runtime for provider "${provider}". Ensure ${envVar} is available.`);
    this.name = "MissingApiKeyError";
  }
}

export class OutputTokenLimitExceededError extends Error {
  constructor(
    public readonly modelId: string,
    public readonly maxOutputTokens: number,
    public readonly actualOutputTokens: number,
  ) {
    super(
      `Codex call for "${modelId}" produced ${actualOutputTokens} output tokens, exceeding the ${maxOutputTokens}-token bound used for budget admission. The Codex CLI exposes no supported output-token limit, so the bound is enforced after execution from reported usage; the actual usage has been recorded in the budget ledger.`,
    );
    this.name = "OutputTokenLimitExceededError";
  }
}

export class InvalidModelError extends Error {
  constructor(modelId: string) {
    super(
      `Invalid model specifier "${modelId}". distill-anything uses Codex CLI exclusively; expected "codex:<model>" (e.g. "codex:gpt-6.2-sol").`,
    );
    this.name = "InvalidModelError";
  }
}

export function parseModelId(modelId: string): { provider: "codex"; modelName: string } {
  const idx = modelId.indexOf(":");
  if (idx <= 0 || idx === modelId.length - 1) {
    throw new InvalidModelError(modelId);
  }
  const provider = modelId.slice(0, idx);
  if (provider !== "codex") {
    throw new InvalidModelError(modelId);
  }
  return {
    provider: "codex",
    modelName: modelId.slice(idx + 1),
  };
}

export function validateApiKeys(modelIds: string[]): void {
  for (const id of modelIds) {
    parseModelId(id);
    if (!findCodexExecutable()) {
      throw new MissingApiKeyError("codex", "codex CLI in PATH or DISTILL_CODEX_PATH");
    }
  }
}

interface CodexUsage { inputTokens: number; outputTokens: number }

class CodexCallError extends Error {
  constructor(message: string, public readonly usage: CodexUsage | undefined) {
    super(message);
    this.name = "CodexCallError";
  }
}

export class CodexTimeoutError extends CodexCallError {
  constructor(public readonly timeoutMs: number, usage?: CodexUsage, public readonly dispatched = true) {
    super(`Codex execution exceeded its ${timeoutMs} ms deadline`, usage);
    this.name = "CodexTimeoutError";
  }
}

const MAX_TIMEOUT_MS = 2_147_483_647;
function codexTimeoutMs(): number {
  const raw = process.env.DISTILL_CODEX_TIMEOUT_MS;
  if (raw === undefined) return 15 * 60 * 1000;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new RangeError(`DISTILL_CODEX_TIMEOUT_MS must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

function isRetryableError(error: unknown): boolean {
  return error instanceof CodexCallError && !(error instanceof CodexTimeoutError) &&
    /rate limit|\b(?:429|500|502|503|504)\b|timeout|overloaded/i.test(error.message);
}

function usageFromJsonl(stdout: string): CodexUsage | undefined {
  let usage: CodexUsage | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      const event: unknown = JSON.parse(line);
      const parsed = CodexUsageEventSchema.safeParse(event);
      if (parsed.success) {
        usage = { inputTokens: parsed.data.usage.input_tokens, outputTokens: parsed.data.usage.output_tokens };
      }
    } catch {
      // Normal CLI diagnostics are not usage events.
    }
  }
  return usage;
}

const CodexUsageEventSchema = z.object({
  type: z.literal("turn.completed"),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
});

async function captureTail(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>; releaseLock(): void },
  target: { text: string },
  maxChars: number,
): Promise<void> {
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      target.text = (target.text + decoder.decode(value, { stream: !done })).slice(-maxChars);
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

const JsonRecordSchema = z.record(z.string(), z.unknown());

function sanitizeSchemaForCodex(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchemaForCodex);
  const parsedObj = JsonRecordSchema.safeParse(node);
  if (!parsedObj.success) return node;
  const { $schema: _metaSchema, default: _runtimeDefault, ...obj } = parsedObj.data;
  for (const keyword of ["items", "anyOf", "allOf", "oneOf"] as const) {
    if (obj[keyword] !== undefined) obj[keyword] = sanitizeSchemaForCodex(obj[keyword]);
  }
  const propsParsed = JsonRecordSchema.safeParse(obj.properties);
  if (obj.type === "object" || propsParsed.success) {
    obj.additionalProperties = false;
    if (propsParsed.success) {
      const originallyRequired = new Set(Array.isArray(obj.required) ? obj.required : []);
      obj.properties = Object.fromEntries(
        Object.entries(propsParsed.data).map(([key, schema]) => {
          const wire = sanitizeSchemaForCodex(schema);
          // A null branch admits null without weakening enum/const constraints on present values.
          return [key, originallyRequired.has(key) ? wire : { anyOf: [wire, { type: "null" }] }];
        }),
      );
      obj.required = Object.keys(propsParsed.data);
    }
  }
  return obj;
}

/** Convert wire-only nulls back to absent values; the original Zod schema decides whether null is real data. */
function normalizeCodexValue(value: unknown, schema: z.ZodTypeAny): unknown {
  if (value === null || value === undefined) return value;
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
    return normalizeCodexValue(value, schema.unwrap());
  }
  if (schema instanceof z.ZodDefault) return normalizeCodexValue(value, schema.removeDefault());
  if (schema instanceof z.ZodArray && Array.isArray(value)) {
    return value.map((item) => normalizeCodexValue(item, schema.element));
  }
  if (schema instanceof z.ZodObject && typeof value === "object" && !Array.isArray(value)) {
    const fields: Record<string, z.ZodTypeAny> = schema.shape;
    const entries: Array<[string, unknown]> = [];
    for (const [key, entry] of Object.entries(value)) {
      const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (entry === null && field?.isOptional() && !field.isNullable()) continue;
      entries.push([key, field ? normalizeCodexValue(entry, field) : entry]);
    }
    return Object.fromEntries(entries);
  }
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    for (const variant of schema.options as z.ZodTypeAny[]) {
      const normalized = normalizeCodexValue(value, variant);
      if (variant.safeParse(normalized).success) return normalized;
    }
  }
  return value;
}

export function buildCodexExecArgs(params: {
  modelName: string;
  reasoningEffort?: ReasoningEffort | undefined;
  outPath: string;
  schemaPath?: string | undefined;
  cdDir?: string | undefined;
}): string[] {
  const args = [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    "--cd",
    params.cdDir ?? tmpdir(),
    "--json",
    "-o",
    params.outPath,
  ];
  if (params.modelName !== "default") {
    args.push("-m", params.modelName);
  }
  if (params.reasoningEffort) {
    args.push("-c", `model_reasoning_effort=${params.reasoningEffort}`);
  }
  if (params.schemaPath) {
    args.push("--output-schema", params.schemaPath);
  }
  args.push("-");
  return args;
}

async function runCodexCli(params: {
  modelName: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  system?: string | undefined;
  prompt: string;
  jsonSchema?: Record<string, unknown> | undefined;
  deadline: number;
  timeoutMs: number;
}): Promise<{ text: string; usage: CodexUsage | undefined }> {
  const dir = mkdtempSync(join(tmpdir(), "distill-anything-codex-"));
  try {
    const outPath = join(dir, "out.txt");
    let schemaPath: string | undefined;
    if (params.jsonSchema) {
      schemaPath = join(dir, "schema.json");
      writeFileSync(schemaPath, JSON.stringify(sanitizeSchemaForCodex(params.jsonSchema)), "utf8");
    }
    const args = buildCodexExecArgs({
      modelName: params.modelName,
      reasoningEffort: params.reasoningEffort,
      outPath,
      schemaPath,
    });
    const codexBin = params.codexPath ?? findCodexExecutable() ?? "codex";

    const fullPrompt = params.system ? `${params.system}\n\n---\n\n${params.prompt}` : params.prompt;
    const remaining = params.deadline - performance.now();
    if (remaining <= 0) throw new CodexTimeoutError(params.timeoutMs, undefined, false);
    const proc = Bun.spawn([codexBin, ...args], {
      stdin: new Response(fullPrompt),
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = { text: "" };
    const stderr = { text: "" };
    const outReader = proc.stdout.getReader();
    const errReader = proc.stderr.getReader();
    const outDone = captureTail(outReader, stdout, 1_048_576);
    const errDone = captureTail(errReader, stderr, 65_536);
    const completion = Promise.all([proc.exited, outDone, errDone]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let exitCode: number;
    try {
      [exitCode] = await Promise.race([
        completion,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new CodexTimeoutError(params.timeoutMs)),
            Math.max(0, Math.ceil(params.deadline - performance.now())),
          );
        }),
      ]);
    } catch (error) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill("SIGKILL"); } catch { /* It may have exited just before the signal. */ }
      }
      // Cancel both readers so inherited pipe handles do not hold up deadline cleanup.
      await Promise.allSettled([outReader.cancel(), errReader.cancel(), completion, proc.exited]);
      const usage = usageFromJsonl(stdout.text);
      if (error instanceof CodexTimeoutError) throw new CodexTimeoutError(params.timeoutMs, usage);
      throw new CodexCallError(`Failed to read Codex output: ${String(error)}`, usage);
    } finally {
      clearTimeout(timer);
    }

    const usage = usageFromJsonl(stdout.text);
    if (exitCode !== 0) {
      throw new CodexCallError(`codex exec failed (exit ${exitCode}): ${stderr.text.trim() || stdout.text.trim()}`, usage);
    }
    try {
      return { text: readFileSync(outPath, "utf8").trim(), usage };
    } catch (error) {
      throw new CodexCallError(`Codex did not write a readable output file: ${String(error)}`, usage);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface BaseLlmCallParams {
  stage: StageCost["stage"];
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  system?: string;
  prompt: string;
  /**
   * Admission bound for budget estimation only: the Codex CLI exposes no
   * supported output-token limit flag, so this cannot cap generation itself.
   * executeCodexCall enforces it after execution by comparing the reported
   * usage and throwing OutputTokenLimitExceededError on overshoot.
   */
  maxOutputTokens: number;
  budget: BudgetLedger;
}

async function executeCodexCall(
  params: BaseLlmCallParams & { jsonSchema?: Record<string, unknown> },
): Promise<{ text: string; cost: StageCost }> {
  const combinedPrompt = `${params.system ?? ""}\n${params.prompt}`;
  const { modelName } = parseModelId(params.modelId);
  const timeoutMs = codexTimeoutMs();
  const deadline = performance.now() + timeoutMs;
  const estimatedInput = countTokens(combinedPrompt);

  for (let attempt = 0; ; attempt += 1) {
    if (performance.now() >= deadline) throw new CodexTimeoutError(timeoutMs);
    const reservation = params.budget.reserve(params.modelId, combinedPrompt, params.maxOutputTokens);
    const started = Date.now();
    try {
      const { text, usage } = await runCodexCli({
        modelName,
        reasoningEffort: params.reasoningEffort,
        codexPath: params.codexPath,
        system: params.system,
        prompt: params.prompt,
        jsonSchema: params.jsonSchema,
        deadline,
        timeoutMs,
      });
      const outputTokens = usage?.outputTokens ?? countTokens(text);
      const cost = reservation.settle(
        params.stage, params.modelId, usage?.inputTokens ?? estimatedInput,
        usage ? outputTokens : Math.max(outputTokens, params.maxOutputTokens), Date.now() - started, !usage,
      );
      if (outputTokens > params.maxOutputTokens) {
        throw new OutputTokenLimitExceededError(params.modelId, params.maxOutputTokens, outputTokens);
      }
      return { text, cost };
    } catch (error) {
      if (error instanceof CodexCallError && !(error instanceof CodexTimeoutError && !error.dispatched)) {
        const usage = error.usage;
        reservation.settle(params.stage, params.modelId, usage?.inputTokens ?? estimatedInput,
          usage?.outputTokens ?? params.maxOutputTokens, Date.now() - started, !usage);
      }
      if (attempt >= 2 || !isRetryableError(error)) throw error;
      const baseMs = 500 * 2 ** attempt;
      const delay = baseMs + Math.floor(Math.random() * baseMs);
      if (performance.now() + delay >= deadline) throw error;
      await Bun.sleep(delay);
    } finally {
      reservation.release();
    }
  }
}

export class StructuredParseError extends Error {
  constructor(
    public readonly stage: StageCost["stage"],
    public readonly attempts: number,
    cause: unknown,
  ) {
    super(
      `Structured output for stage "${stage}" failed JSON/schema validation after ${attempts} attempts: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "StructuredParseError";
    this.cause = cause;
  }
}

const MAX_PARSE_REPAIR_ATTEMPTS = 2;

function mergeStageCosts(a: StageCost, b: StageCost): StageCost {
  return {
    stage: a.stage,
    model: a.model,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: a.costUsd + b.costUsd,
    durationMs: a.durationMs + b.durationMs,
    ...(a.estimated || b.estimated ? { estimated: true } : {}),
  };
}

export async function callStructuredLlm<T extends z.ZodTypeAny>(
  params: BaseLlmCallParams & { schema: T },
): Promise<{ object: z.infer<T>; cost: StageCost }> {
  // SAFETY: zodToJsonSchema always returns a JSON Schema object for any ZodTypeAny input.
  const jsonSchema = zodToJsonSchema(params.schema, { $refStrategy: "none" }) as Record<string, unknown>;
  let prompt = params.prompt;
  let totalCost: StageCost | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_PARSE_REPAIR_ATTEMPTS; attempt += 1) {
    const { text, cost } = await executeCodexCall({ ...params, prompt, jsonSchema });
    totalCost = totalCost ? mergeStageCosts(totalCost, cost) : cost;
    try {
      const parsed = params.schema.parse(normalizeCodexValue(JSON.parse(text), params.schema));
      return { object: parsed, cost: totalCost };
    } catch (error) {
      lastError = error;
      if (attempt === MAX_PARSE_REPAIR_ATTEMPTS) break;
      const detail = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      prompt = `${params.prompt}\n\nYour previous response failed validation: ${detail}\nReturn only valid JSON matching the schema, with no extra text.`;
    }
  }
  throw new StructuredParseError(params.stage, MAX_PARSE_REPAIR_ATTEMPTS + 1, lastError);
}

export async function callTextLlm(
  params: BaseLlmCallParams,
): Promise<{ text: string; cost: StageCost }> {
  return executeCodexCall(params);
}
