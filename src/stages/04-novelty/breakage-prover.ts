import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import {
  BreakageProverOutputSchema,
  type BreakageCase,
} from "../../schemas/breakage-proof";
import type { CandidatePattern } from "../../schemas/pattern";
import type { SignalFile } from "../../schemas/signal-bundle";

/** One edge-case test file's evidence as shown to the prover. */
export interface EdgeCaseTestEvidence {
  path: string;
  excerpt: string;
}

const MAX_TEST_FILES = 6;
const MAX_EXCERPT_CHARS = 2000;

/** Collects bounded edge-case test evidence from the signal bundle. */
export function edgeCaseTestEvidence(files: SignalFile[]): EdgeCaseTestEvidence[] {
  return files
    .filter((f) => f.bucket === "edge_case_test")
    .slice(0, MAX_TEST_FILES)
    .map((f) => ({
      path: f.path,
      excerpt:
        f.numberedContent.length > MAX_EXCERPT_CHARS
          ? `${f.numberedContent.slice(0, MAX_EXCERPT_CHARS)}\n… [truncated]`
          : f.numberedContent,
    }));
}

/**
 * Deterministic corroboration check: the named test must exist in the
 * bundle's edge-case tests — matched by path, file name, or test name
 * appearing in the excerpt. Never fabricates a match.
 */
export function verifyCorroboration(name: string, tests: EdgeCaseTestEvidence[]): boolean {
  const needle = name.trim();
  if (needle.length < 5) return false;
  return tests.some((t) => {
    const base = t.path.split("/").pop() ?? t.path;
    return (
      t.path === needle ||
      t.path.endsWith(`/${needle}`) ||
      base === needle ||
      [...t.excerpt.matchAll(/\b(?:test|it)(?:\.(?:skip|only))?\s*\(\s*(["'`])([^"'`\r\n]+)\1/g)].some((match) => match[2] === needle)
      || [...t.excerpt.matchAll(/\bdef\s+(test_\w+)\s*\(/g)].some((match) => match[1] === needle)
    );
  });
}

export interface BreakageProofResult {
  proven: boolean;
  breakageCase?: BreakageCase;
  /** Prover reasoning; becomes the drop reason when proof fails. */
  reason: string;
}

/** Structured-call seam for the prover, injectable in tests like the judge's. */
export type BreakageProverLlm = (
  params: Parameters<typeof callStructuredLlm<typeof BreakageProverOutputSchema>>[0],
) => ReturnType<typeof callStructuredLlm<typeof BreakageProverOutputSchema>>;

function buildProverPrompt(params: {
  pattern: CandidatePattern;
  baselines: string;
  operatingConstraints: string[];
  edgeCaseTests: EdgeCaseTestEvidence[];
}): string {
  const { pattern } = params;
  const citedExcerpts = pattern.citations
    .map((c) => `--- ${c.filePath}:${c.startLine}-${c.endLine} ---\n${c.verbatimSnippet}`)
    .join("\n\n");
  const edgeCaseTests =
    params.edgeCaseTests.length > 0
      ? params.edgeCaseTests.map((t) => `--- ${t.path} ---\n${t.excerpt}`).join("\n\n")
      : undefined;
  return renderTemplate(loadPromptTemplate("breakage-prover.md"), {
    problemStatement: pattern.problemStatement,
    operatingConstraints:
      params.operatingConstraints.length > 0
        ? params.operatingConstraints.map((c) => `- ${c}`).join("\n")
        : "(none stated — only correctness invariants qualify)",
    blindBaselines: params.baselines,
    title: pattern.title,
    category: pattern.category,
    naiveApproach: pattern.naiveApproach,
    repoApproach: pattern.repoApproach,
    tradeOffs: pattern.tradeOffs.join("; "),
    whenToApply: pattern.whenToApply.join("; "),
    antiTriggers: pattern.antiTriggers.join("; "),
    transferableRule: pattern.transferableRule,
    citedExcerpts,
    edgeCaseTests,
  });
}

/**
 * Counterfactual breakage proof (issue #188): one structured call per
 * novelty-passing pattern. The prover sees the same evidence set as the
 * judge (baselines, pattern, cited excerpts) plus operating constraints
 * and edge-case test evidence. No statable case → proof fails.
 */
export async function proveBreakageCase(params: {
  pattern: CandidatePattern;
  baselines: string;
  operatingConstraints: string[];
  edgeCaseTests: EdgeCaseTestEvidence[];
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: BreakageProverLlm | undefined;
}): Promise<BreakageProofResult> {
  const invokeLlm: BreakageProverLlm = params.llmCall ?? callStructuredLlm;
  const { object } = await invokeLlm({
    stage: "breakage_prover",
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    codexPath: params.codexPath,
    prompt: buildProverPrompt(params),
    schema: BreakageProverOutputSchema,
    maxOutputTokens: 500,
    budget: params.budget,
  });

  if (!object.hasBreakageCase) {
    return { proven: false, reason: object.reasoning };
  }

  const scenario = object.scenario.trim();
  const violatedInvariant = object.violatedInvariant.trim();
  if (scenario.length < 20 || !violatedInvariant) {
    return { proven: false, reason: "The proposed case lacks a concrete scenario or a violated invariant." };
  }
  if (object.kind === "resource_budget"
    && !params.operatingConstraints.some((constraint) => constraint.trim() === violatedInvariant)) {
    return { proven: false, reason: "The proposed resource budget is not a stated operating constraint." };
  }
  const corroboratingTest = object.corroboratingTest?.trim();
  const breakageCase: BreakageCase = {
    kind: object.kind,
    scenario,
    violatedInvariant,
    ...(corroboratingTest ? { corroboratingTest } : {}),
    corroboration: !corroboratingTest
      ? "none"
      : verifyCorroboration(corroboratingTest, params.edgeCaseTests)
        ? "reference_found"
        : "unverified",
  };
  return { proven: true, breakageCase, reason: object.reasoning };
}
