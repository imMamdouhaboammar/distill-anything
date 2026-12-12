import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { DrillDownFetchOutputSchema, type DrillDownRequest } from "../../schemas/drilldown";
import type { DrillDownReport } from "../../schemas/report";
import type { RepoSkeleton, SignalBundle } from "../../schemas/signal-bundle";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { countTokens } from "../../core/tokens";
import { renderSkeleton } from "../02-signals/skeleton";

export interface DrillDownCaps {
  perFetchTokens: number;
  totalTokens: number;
  maxRounds: number;
  maxRequestsPerRound: number;
}

export const DEFAULT_DRILLDOWN_CAPS: DrillDownCaps = {
  perFetchTokens: 4_000,
  totalTokens: 16_000,
  maxRounds: 2,
  maxRequestsPerRound: 8,
};

type RequestRecord = DrillDownReport["requests"][number];

/** Reads a repo-relative file under the grounder's containment rules. */
function readContainedFile(
  analysisRoot: string,
  filePath: string,
): { ok: true; lines: string[] } | { ok: false } {
  const root = resolve(analysisRoot);
  const normalizedRoot = root.endsWith(sep) ? root : `${root}${sep}`;
  const targetPath = resolve(root, filePath);
  if (targetPath !== root && !targetPath.startsWith(normalizedRoot)) return { ok: false };
  if (!existsSync(targetPath)) return { ok: false };
  try {
    const physicalRoot = realpathSync(root);
    const physicalTarget = realpathSync(targetPath);
    const physicalPrefix = physicalRoot.endsWith(sep) ? physicalRoot : `${physicalRoot}${sep}`;
    if (!physicalTarget.startsWith(physicalPrefix)) return { ok: false };
    if (!statSync(physicalTarget).isFile()) return { ok: false };
    return { ok: true, lines: readFileSync(physicalTarget, "utf8").replace(/\r\n/g, "\n").split("\n") };
  } catch {
    return { ok: false };
  }
}

/** Numbered lines with true 1-indexed source line numbers (grounder format). */
function formatRange(lines: string[], startLine: number, endLine: number): string {
  const width = Math.max(4, String(endLine).length);
  const out: string[] = [];
  for (let n = startLine; n <= endLine; n++) {
    out.push(`${String(n).padStart(width, "0")} | ${lines[n - 1] ?? ""}`);
  }
  return out.join("\n");
}

/** Largest whole-line range starting at startLine that fits the token cap. */
function fitRange(
  lines: string[],
  startLine: number,
  maxEndLine: number,
  tokenCap: number,
): { endLine: number; tokens: number } {
  let tokens = 0;
  let endLine = startLine - 1;
  for (let n = startLine; n <= maxEndLine; n++) {
    const lineTokens = countTokens(`${String(n).padStart(4, "0")} | ${lines[n - 1] ?? ""}`) + 1;
    if (tokens + lineTokens > tokenCap) break;
    tokens += lineTokens;
    endLine = n;
  }
  return { endLine, tokens };
}

function bundleSummary(bundle: SignalBundle): string {
  const files = bundle.files.map((f) => `- ${f.path} (${f.bucket}, ${f.tokenCount} tokens)`).join("\n");
  return `Files already in the signal bundle (full content will be mined):\n${files}\n\nCommits in bundle: ${bundle.commits.length}`;
}

export interface DrillDownResult {
  /** Rendered fetched content for the miner prompt; "" when nothing fetched. */
  section: string;
  report: DrillDownReport;
}

/**
 * Two-pass drill-down: the model requests files/symbols from the repo
 * skeleton, fetches are validated and token-capped deterministically, and
 * the fetched content joins the mining context with true line numbers.
 */
export async function runDrillDown(params: {
  bundle: SignalBundle;
  analysisRoot: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm | undefined;
  caps?: Partial<DrillDownCaps> | undefined;
}): Promise<DrillDownResult> {
  const caps: DrillDownCaps = { ...DEFAULT_DRILLDOWN_CAPS, ...params.caps };
  const skeleton: RepoSkeleton | undefined = params.bundle.skeleton;
  const records: RequestRecord[] = [];
  const fetchedBlocks: string[] = [];
  const fetchedKeys = new Set<string>();
  let spentTokens = 0;
  let roundsRun = 0;

  if (!skeleton) {
    return { section: "", report: { rounds: 0, requests: [] } };
  }

  const skeletonByPath = new Map(skeleton.files.map((f) => [f.path, f]));
  const systemPrompt = loadPromptTemplate("miner-drilldown-system.md");
  const userTemplate = loadPromptTemplate("miner-drilldown-user.md");
  const invokeLlm = params.llmCall ?? callStructuredLlm;

  for (let round = 0; round < caps.maxRounds; round++) {
    if (spentTokens >= caps.totalTokens) break;
    roundsRun += 1;
    const prompt = renderTemplate(userTemplate, {
      repoName: params.bundle.profile.repoName,
      primaryLanguage: params.bundle.profile.primaryLanguage,
      skeletonSection: renderSkeleton(skeleton),
      bundleSummary: bundleSummary(params.bundle),
      fetchedSection: fetchedBlocks.length > 0 ? fetchedBlocks.join("\n\n") : undefined,
      remainingBudget: String(Math.max(0, caps.totalTokens - spentTokens)),
      maxRequests: String(caps.maxRequestsPerRound),
    });
    const { object } = await invokeLlm({
      stage: "miner_drilldown",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      system: systemPrompt,
      prompt,
      schema: DrillDownFetchOutputSchema,
      maxOutputTokens: 1000,
      budget: params.budget,
    });

    if (object.requests.length === 0) break;

    for (const [index, request] of object.requests.entries()) {
      const record = fulfillRequest(request, index);
      records.push(record);
    }
  }

  return {
    section: fetchedBlocks.join("\n\n"),
    report: { rounds: roundsRun, requests: records },
  };

  function fulfillRequest(request: DrillDownRequest, indexInRound: number): RequestRecord {
    const base: RequestRecord = {
      filePath: request.filePath,
      ...(request.symbol ? { symbol: request.symbol } : {}),
      status: "rejected",
      tokens: 0,
    };
    if (indexInRound >= caps.maxRequestsPerRound) return { ...base, status: "over_budget" };

    const key = `${request.filePath}#${request.symbol ?? ""}`;
    if (fetchedKeys.has(key)) return { ...base, status: "fetched" };

    const read = readContainedFile(params.analysisRoot, request.filePath);
    if (!read.ok) return base;

    let startLine = 1;
    let maxEndLine = read.lines.length;
    if (request.symbol) {
      const skeletonFile = skeletonByPath.get(request.filePath);
      const symbolIndex = skeletonFile?.symbols.findIndex((s) => s.name === request.symbol) ?? -1;
      const symbol = symbolIndex >= 0 ? skeletonFile?.symbols[symbolIndex] : undefined;
      if (!symbol) return base;
      startLine = symbol.startLine;
      const next = skeletonFile?.symbols[symbolIndex + 1];
      if (next) maxEndLine = next.startLine - 1;
    }

    const remaining = caps.totalTokens - spentTokens;
    if (remaining <= 0) return { ...base, status: "over_budget" };
    const fit = fitRange(read.lines, startLine, maxEndLine, Math.min(caps.perFetchTokens, remaining));
    if (fit.endLine < startLine) return { ...base, status: "over_budget" };

    const language = skeletonByPath.get(request.filePath)?.language ?? "text";
    fetchedBlocks.push(
      `### Fetched: ${request.filePath} (lines ${startLine}-${fit.endLine})\n\`\`\`${language}\n${formatRange(read.lines, startLine, fit.endLine)}\n\`\`\``,
    );
    fetchedKeys.add(key);
    spentTokens += fit.tokens;
    return { ...base, status: "fetched", tokens: fit.tokens };
  }
}
