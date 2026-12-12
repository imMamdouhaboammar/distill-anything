import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callTextLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { countTokens } from "../../core/tokens";

const MIN_BASELINE_TOKENS = 60;

/** Varied angles for independent blind baselines; every framing stays blind to the pattern. */
export type BaselineFraming = "direct" | "simplest" | "hardened";
export const BASELINE_FRAMINGS: readonly BaselineFraming[] = ["direct", "simplest", "hardened"];

export class StubBaselineError extends Error {
  constructor(tokenCount: number) {
    super(
      `Novelty baseline generation returned a stub (${tokenCount} tokens < ${MIN_BASELINE_TOKENS} minimum) even after retry.`,
    );
    this.name = "StubBaselineError";
  }
}

/**
 * Generates a blind baseline solution from the problemStatement, language,
 * and (optionally) the repo's operating constraints. Constraints are
 * solution-free context: the baseline stays blind to the pattern itself.
 * The hint variant adds one abstract architectural direction for the
 * hint-drop probe (issue #187).
 */
export async function generateBlindBaseline(params: {
  primaryLanguage: string;
  problemStatement: string;
  judgeModelId: string;
  judgeReasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  framing?: BaselineFraming;
  operatingConstraints?: string[] | undefined;
  hint?: string | undefined;
  llmCall?: typeof callTextLlm;
}): Promise<string> {
  const framing = params.framing ?? "direct";
  const constraints = (params.operatingConstraints ?? []).map((c) => c.trim()).filter((c) => c.length > 0);
  const template = loadPromptTemplate("novelty-baseline.md");
  const prompt = renderTemplate(template, {
    primaryLanguage: params.primaryLanguage,
    problemStatement: params.problemStatement,
    operatingConstraints: constraints.length > 0 ? constraints.map((c) => `- ${c}`).join("\n") : undefined,
    hint: params.hint?.trim() ? params.hint.trim() : undefined,
    framingSimplest: framing === "simplest" ? "yes" : undefined,
    framingHardened: framing === "hardened" ? "yes" : undefined,
  });
  const invoke = params.llmCall ?? callTextLlm;

  for (const maxOutputTokens of [1200, 1600]) {
    const { text } = await invoke({
      stage: "novelty_baseline",
      modelId: params.judgeModelId,
      reasoningEffort: params.judgeReasoningEffort,
      codexPath: params.codexPath,
      prompt,
      maxOutputTokens,
      budget: params.budget,
    });
    const tokens = countTokens(text.trim());
    if (tokens >= MIN_BASELINE_TOKENS) {
      return text;
    }
    if (maxOutputTokens === 1600) {
      throw new StubBaselineError(tokens);
    }
  }

  throw new StubBaselineError(0);
}

export interface BlindBaseline {
  framing: BaselineFraming;
  text: string;
}

/**
 * Generates one blind baseline per framing so novelty is judged against
 * several independent attempts instead of a single sample whose variance
 * would become score variance.
 */
export async function generateBlindBaselines(params: {
  primaryLanguage: string;
  problemStatement: string;
  judgeModelId: string;
  judgeReasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  operatingConstraints?: string[] | undefined;
  llmCall?: typeof callTextLlm;
}): Promise<BlindBaseline[]> {
  const baselines: BlindBaseline[] = [];
  for (const framing of BASELINE_FRAMINGS) {
    const text = await generateBlindBaseline({ ...params, framing });
    baselines.push({ framing, text });
  }
  return baselines;
}
