import { DrillDownFetchOutputSchema, type DrillDownRequest } from "../../schemas/drilldown";
import type { DrillDownReport } from "../../schemas/report";
import type { RepoSkeleton, SignalBundle } from "../../schemas/signal-bundle";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { fenceForSnippet } from "../../core/fences";
import { countTokens } from "../../core/tokens";
import type { DiscoveredFile } from "../01-ingest";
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
  const files = bundle.files.map((f) => `- ${f.path} (${f.bucket}, ${f.tokenCount} tokens${f.truncated ? ", truncated" : ""})`).join("\n");
  return `Files already in the signal bundle:\n${files}\n\nCommits in bundle: ${bundle.commits.length}`;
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
  /** Immutable text already filtered and bounded by ingestion. */
  discoveredFiles: readonly DiscoveredFile[];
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

  if (!skeleton?.files.length || params.discoveredFiles.length === 0) {
    return { section: "", report: { rounds: 0, requests: [] } };
  }

  const eligible = new Map(params.discoveredFiles.map((file) => [file.relPath, file.content]));
  const skeletonByPath = new Map(skeleton.files.filter((file) => eligible.has(file.path)).map((file) => [file.path, file]));
  if (skeletonByPath.size === 0) return { section: "", report: { rounds: 0, requests: [] } };
  const eligibleSkeleton = { ...skeleton, files: [...skeletonByPath.values()] };
  const systemPrompt = loadPromptTemplate("miner-drilldown-system.md");
  const userTemplate = loadPromptTemplate("miner-drilldown-user.md");
  const invokeLlm = params.llmCall ?? callStructuredLlm;

  for (let round = 0; round < caps.maxRounds; round++) {
    if (spentTokens >= caps.totalTokens) break;
    roundsRun += 1;
    const prompt = renderTemplate(userTemplate, {
      repoName: params.bundle.profile.repoName,
      primaryLanguage: params.bundle.profile.primaryLanguage,
      skeletonSection: renderSkeleton(eligibleSkeleton),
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

    const metadata = skeletonByPath.get(request.filePath);
    const source = eligible.get(request.filePath);
    if (!metadata || source === undefined) return base;
    const lines = source.replace(/\r\n/g, "\n").split("\n");

    let startLine = 1;
    let maxEndLine = lines.length;
    if (request.symbol) {
      const matches = metadata.symbols.filter((symbol) => symbol.name === request.symbol);
      if (matches.length !== 1) return base;
      const symbol = matches[0]!;
      startLine = symbol.startLine;
      const indent = (line: string) => (line.match(/^\s*/)?.[0] ?? "").replace(/\t/g, "        ").length;
      const anchorIndent = indent(lines[startLine - 1] ?? "");
      const next = metadata.symbols.find((candidate) =>
        candidate.startLine > startLine && indent(lines[candidate.startLine - 1] ?? "") <= anchorIndent);
      if (next) maxEndLine = Math.min(maxEndLine, next.startLine - 1);
    }

    const remaining = Math.min(caps.perFetchTokens, caps.totalTokens - spentTokens);
    if (remaining <= 0 || startLine > lines.length) return { ...base, status: "over_budget" };
    const fit = fitRange(lines, startLine, maxEndLine, remaining);
    let end = fit.endLine;
    let block = "";
    let tokens = 0;
    while (end >= startLine) {
      const rendered = formatRange(lines, startLine, end);
      const fence = fenceForSnippet(rendered);
      block = `### Fetched: ${JSON.stringify(request.filePath)} (lines ${startLine}-${end})\n` +
        fence + metadata.language + "\n" + rendered + "\n" + fence;
      tokens = countTokens(block + "\n\n");
      if (tokens <= remaining) break;
      end--;
    }
    if (end < startLine) return { ...base, status: "over_budget" };
    fetchedBlocks.push(block);
    fetchedKeys.add(key);
    spentTokens += tokens;
    return { ...base, status: "fetched", tokens };
  }
}
