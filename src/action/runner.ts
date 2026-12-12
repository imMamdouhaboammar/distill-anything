import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * Pure input/output plumbing for the GitHub Action wrapper (action.yml).
 * The action passes inputs through DISTILL_* env vars; this module maps them
 * to CLI argv and derives action outputs from distill-report.json.
 */

export interface ActionInputs {
  target: string;
  outputDir: string;
  name?: string;
  subpath?: string;
  mode: "fresh" | "update";
  deep: boolean;
  clustered: boolean;
  thoroughNovelty: boolean;
  maxBudget?: string;
  model?: string;
  judgeModel?: string;
  reasoning?: string;
  judgeReasoning?: string;
  minNovelty?: string;
  publish: boolean;
  publishRepo?: string;
  extraArgs: string[];
  failOnZeroPatterns: boolean;
}

function envString(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function envBoolean(env: Record<string, string | undefined>, key: string): boolean {
  return envString(env, key)?.toLowerCase() === "true";
}

export function parseActionInputs(env: Record<string, string | undefined>): ActionInputs {
  const mode = envString(env, "DISTILL_MODE") ?? "fresh";
  if (mode !== "fresh" && mode !== "update") {
    throw new Error(`Invalid mode "${mode}": expected "fresh" or "update".`);
  }
  const extra = envString(env, "DISTILL_EXTRA_ARGS");
  const inputs: ActionInputs = {
    target: envString(env, "DISTILL_TARGET") ?? ".",
    outputDir: envString(env, "DISTILL_OUTPUT_DIR") ?? ".claude/skills",
    mode,
    deep: envBoolean(env, "DISTILL_DEEP"),
    clustered: envBoolean(env, "DISTILL_CLUSTERED"),
    thoroughNovelty: envBoolean(env, "DISTILL_THOROUGH_NOVELTY"),
    publish: envBoolean(env, "DISTILL_PUBLISH"),
    extraArgs: extra ? extra.split(/\s+/) : [],
    failOnZeroPatterns: envBoolean(env, "DISTILL_FAIL_ON_ZERO"),
  };
  const name = envString(env, "DISTILL_NAME");
  if (name) inputs.name = name;
  const subpath = envString(env, "DISTILL_SUBPATH");
  if (subpath) inputs.subpath = subpath;
  const maxBudget = envString(env, "DISTILL_MAX_BUDGET");
  if (maxBudget) inputs.maxBudget = maxBudget;
  const model = envString(env, "DISTILL_MODEL");
  if (model) inputs.model = model;
  const judgeModel = envString(env, "DISTILL_JUDGE_MODEL");
  if (judgeModel) inputs.judgeModel = judgeModel;
  const reasoning = envString(env, "DISTILL_REASONING");
  if (reasoning) inputs.reasoning = reasoning;
  const judgeReasoning = envString(env, "DISTILL_JUDGE_REASONING");
  if (judgeReasoning) inputs.judgeReasoning = judgeReasoning;
  const minNovelty = envString(env, "DISTILL_MIN_NOVELTY");
  if (minNovelty) inputs.minNovelty = minNovelty;
  const publishRepo = envString(env, "DISTILL_PUBLISH_REPO");
  if (publishRepo) inputs.publishRepo = publishRepo;
  return inputs;
}

export function buildDistillArgs(inputs: ActionInputs): string[] {
  if (inputs.mode === "update" && (inputs.deep || inputs.clustered)) {
    throw new Error(
      "mode=update is incompatible with deep/clustered (the CLI rejects --deep/--clustered with --update).",
    );
  }
  const args: string[] = [inputs.target, "--out", inputs.outputDir];
  if (inputs.name) args.push("--name", inputs.name);
  if (inputs.subpath && inputs.subpath !== ".") args.push("--subpath", inputs.subpath);
  if (inputs.mode === "update") args.push("--update");
  if (inputs.deep) args.push("--deep");
  if (inputs.clustered) args.push("--clustered");
  if (inputs.thoroughNovelty) args.push("--thorough-novelty");
  if (inputs.maxBudget) args.push("--max-budget", inputs.maxBudget);
  if (inputs.model) args.push("--model", inputs.model);
  if (inputs.judgeModel) args.push("--judge-model", inputs.judgeModel);
  if (inputs.reasoning) args.push("--reasoning", inputs.reasoning);
  if (inputs.judgeReasoning) args.push("--judge-reasoning", inputs.judgeReasoning);
  if (inputs.minNovelty) args.push("--min-novelty", inputs.minNovelty);
  args.push(inputs.publish ? "--publish" : "--no-publish");
  if (inputs.publishRepo) args.push("--publish-repo", inputs.publishRepo);
  args.push(...inputs.extraArgs);
  return args;
}

// Only the fields the action consumes; the full report contract lives in
// src/schemas/report.ts and is enforced by the CLI that wrote the file.
const ReportOutputsSchema = z.object({
  outputPath: z.string().min(1),
  patternsKept: z.number().int().nonnegative(),
  patternsDropped: z.array(z.unknown()).optional().default([]),
});

export interface ActionOutputs {
  patternsKept: number;
  patternsDropped: number;
  skillPath: string;
  reportPath: string;
  changed: boolean;
  summary: string;
}

export function outputsFromReport(reportText: string, reportPath: string): ActionOutputs {
  const parsed = ReportOutputsSchema.parse(JSON.parse(reportText));
  const patternsDropped = parsed.patternsDropped.length;
  return {
    patternsKept: parsed.patternsKept,
    patternsDropped,
    skillPath: parsed.outputPath,
    reportPath,
    changed: parsed.patternsKept > 0,
    summary:
      `Kept ${parsed.patternsKept} pattern(s), dropped ${patternsDropped}; ` +
      `skill at ${parsed.outputPath}.`,
  };
}

/** Locate <outputDir>/<slug>/distill-report.json (newest when several exist). */
export function findReportPath(outputDir: string): string | undefined {
  if (!existsSync(outputDir)) return undefined;
  let newest: string | undefined;
  let newestMtime = -1;
  for (const entry of readdirSync(outputDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(outputDir, entry.name, "distill-report.json");
    if (!existsSync(candidate)) continue;
    const mtime = statSync(candidate).mtimeMs;
    if (mtime > newestMtime) {
      newest = candidate;
      newestMtime = mtime;
    }
  }
  return newest;
}

/**
 * CLI exit codes (README): 0 = compiled, 4 = zero patterns survived (report
 * still written). Anything else, or a missing report, fails the action.
 */
export function exitDisposition(
  exitCode: number,
  reportFound: boolean,
  failOnZeroPatterns: boolean,
): { ok: boolean; reason: string } {
  if (!reportFound) {
    return { ok: false, reason: `distill exited ${exitCode} without writing distill-report.json.` };
  }
  if (exitCode === 0) return { ok: true, reason: "Skill compiled and verified." };
  if (exitCode === 4) {
    return failOnZeroPatterns
      ? { ok: false, reason: "Zero patterns survived the novelty gate (fail-on-zero-patterns is set)." }
      : { ok: true, reason: "Zero patterns survived the novelty gate; report recorded." };
  }
  return { ok: false, reason: `distill failed with exit code ${exitCode}.` };
}
