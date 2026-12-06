import { renameSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import type { CodexDiscoveryResult, CodexModelInfo } from "../core/codex-discovery";
import {
  ReasoningEffortSchema,
  getConfigPath,
  loadConfig,
  saveConfig,
  type DistillConfig,
  type ReasoningEffort,
} from "../core/config";

export const CODEX_STANDARD_MODELS = [
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-5.4",
] as const;

export const SUPPORTED_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

function normalizeModelChoice(raw: string): string {
  return raw.startsWith("codex:") ? raw.slice("codex:".length) : raw;
}

export function resolveLatestFlagshipModel(discovery?: {
  flagshipModel?: string | undefined;
  availableModels: CodexModelInfo[];
}): string {
  return discovery?.flagshipModel ?? discovery?.availableModels[0]?.slug ?? CODEX_STANDARD_MODELS[0];
}

export interface ModelEffortSupport {
  /** True when discovery provided usable capability metadata for the model. */
  known: boolean;
  /** Efforts the model may use; the full global list when capabilities are unknown. */
  efforts: readonly ReasoningEffort[];
}

export function getModelEffortSupport(
  modelSlug: string,
  availableModels: CodexModelInfo[],
): ModelEffortSupport {
  const info = availableModels.find((m) => m.slug === modelSlug);
  if (!info || info.supportedReasoningLevels.length === 0) {
    return { known: false, efforts: SUPPORTED_REASONING_EFFORTS };
  }
  const filtered = SUPPORTED_REASONING_EFFORTS.filter((e) => info.supportedReasoningLevels.includes(e));
  return filtered.length > 0
    ? { known: true, efforts: filtered }
    : { known: false, efforts: SUPPORTED_REASONING_EFFORTS };
}

function getEffortsForModel(modelSlug: string, availableModels: CodexModelInfo[]): readonly ReasoningEffort[] {
  return getModelEffortSupport(modelSlug, availableModels).efforts;
}

/** Parses a textual effort selection for a model; undefined when the text is not a valid effort or known capabilities exclude it. */
export function parseEffortForModel(
  raw: string,
  modelSlug: string,
  availableModels: CodexModelInfo[],
): ReasoningEffort | undefined {
  const parsed = ReasoningEffortSchema.safeParse(raw.trim());
  if (!parsed.success) return undefined;
  return getModelEffortSupport(modelSlug, availableModels).efforts.includes(parsed.data)
    ? parsed.data
    : undefined;
}

/** Resolves a default effort for a model, falling back to the first supported effort when known capabilities exclude the preferred one. */
export function resolveDefaultEffortForModel(
  preferred: ReasoningEffort,
  modelSlug: string,
  availableModels: CodexModelInfo[],
): ReasoningEffort {
  const { efforts } = getModelEffortSupport(modelSlug, availableModels);
  return efforts.includes(preferred) ? preferred : efforts[0]!;
}

export function resolveNonTtyDefaults(
  discovery?: {
    flagshipModel?: string | undefined;
    availableModels: CodexModelInfo[];
  },
): {
  model: string;
  reasoningEffort: ReasoningEffort;
  judgeModel: string;
  judgeReasoningEffort: ReasoningEffort;
} {
  const envModel = process.env.DISTILL_MODEL?.trim();
  const model = envModel ? normalizeModelChoice(envModel) : resolveLatestFlagshipModel(discovery);

  const envReasoning = process.env.DISTILL_REASONING?.trim();
  const parsedReasoning = ReasoningEffortSchema.safeParse(envReasoning);
  const preferredReasoning: ReasoningEffort = parsedReasoning.success ? parsedReasoning.data : "medium";
  const availableModels = discovery?.availableModels ?? [];
  const reasoningEffort = resolveDefaultEffortForModel(preferredReasoning, model, availableModels);

  return {
    model,
    reasoningEffort,
    judgeModel: model,
    judgeReasoningEffort: resolveDefaultEffortForModel("low", model, availableModels),
  };
}

export type ConfigRecoveryResult =
  | { action: "proceed"; existing: DistillConfig | null; backupPath?: string }
  | { action: "abort" };

// The config command is the repair path for a broken saved config, so it must
// not die on loadConfig's throw: warn, ask, and only touch the file after the
// user confirms (the invalid file is moved to a .bak backup first).
export async function resolveConfigRecovery(deps: {
  ask: (question: string) => Promise<string>;
  warn: (message: string) => void;
  configPath?: string;
}): Promise<ConfigRecoveryResult> {
  const configPath = deps.configPath ?? getConfigPath();
  let existing: DistillConfig | null;
  try {
    existing = loadConfig(configPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.warn(`Saved configuration at ${configPath} is invalid (${detail}).`);
    const answer = (
      await deps.ask(
        "Repair it now? The invalid file is backed up first, then interactive setup writes a fresh validated config. [y/N]: ",
      )
    )
      .trim()
      .toLowerCase();
    if (answer !== "y" && answer !== "yes") return { action: "abort" };
    const backupPath = `${configPath}.bak`;
    renameSync(configPath, backupPath);
    return { action: "proceed", existing: null, backupPath };
  }
  return { action: "proceed", existing };
}

export async function runInteractiveSetup(
  discovery: CodexDiscoveryResult,
  existingConfig?: DistillConfig | null,
  configPath?: string,
): Promise<DistillConfig> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });

  try {
    console.error(`\n[distill-anything] Codex CLI detected: ${discovery.codexPath} (v${discovery.version})`);

    const flagshipModel = resolveLatestFlagshipModel(discovery);
    const flagshipInfo = discovery.availableModels.find((m) => m.slug === flagshipModel);
    const parsedTomlEffort = ReasoningEffortSchema.safeParse(discovery.tomlReasoningEffort);
    const parsedFlagshipEffort = ReasoningEffortSchema.safeParse(flagshipInfo?.defaultReasoningLevel);
    const preferredReasoning: ReasoningEffort =
      existingConfig?.reasoningEffort ??
      (parsedTomlEffort.success
        ? parsedTomlEffort.data
        : parsedFlagshipEffort.success
          ? parsedFlagshipEffort.data
          : "medium");
    const defaultReasoning = resolveDefaultEffortForModel(
      preferredReasoning,
      flagshipModel,
      discovery.availableModels,
    );

    const permissionAnswer = (
      await rl.question(
        `\nUse latest Codex CLI flagship model "${flagshipModel}" with "${defaultReasoning}" thinking effort by default? [Y/n]: `,
      )
    )
      .trim()
      .toLowerCase();

    let selectedModel = flagshipModel;
    let reasoningEffort: ReasoningEffort = defaultReasoning;

    if (permissionAnswer === "n" || permissionAnswer === "no") {
      // Build model menu prioritizing the flagship trio (gpt-6.2-sol, gpt-6.1-terra, gpt-6-luna),
      // then remaining models from Codex models_cache.json, highlighting config.toml default if present.
      const tomlDefault = discovery.tomlDefaultModel;
      const discoveredSlugs = discovery.availableModels.map((m) => m.slug);
      const baseModels: string[] = [];
      for (const slug of [...CODEX_STANDARD_MODELS.slice(0, 3), ...discoveredSlugs, ...CODEX_STANDARD_MODELS.slice(3)]) {
        if (!baseModels.includes(slug)) {
          baseModels.push(slug);
        }
      }
      if (tomlDefault && !baseModels.includes(tomlDefault)) {
        baseModels.unshift(tomlDefault);
      }

      const defaultModel = existingConfig?.model ?? tomlDefault ?? baseModels[0]!;
      console.error("\nSelect Codex CLI model:");
      baseModels.forEach((m, i) => {
        const tags: string[] = [];
        if (m === flagshipModel) tags.push("latest flagship");
        if (m === tomlDefault) tags.push("codex config.toml default");
        if (m === existingConfig?.model) tags.push("current");
        const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
        console.error(`  ${i + 1}) ${m}${suffix}`);
      });
      const customIdx = baseModels.length + 1;
      console.error(`  ${customIdx}) Custom model ID`);

      const defaultIdx = Math.max(1, baseModels.indexOf(defaultModel) + 1);
      const modelAnswer = (await rl.question(`Choice [${defaultIdx}]: `)).trim();
      selectedModel = defaultModel;
      if (modelAnswer) {
        const num = Number.parseInt(modelAnswer, 10);
        if (num === customIdx) {
          const custom = (await rl.question("Enter custom Codex model ID: ")).trim();
          if (custom) selectedModel = normalizeModelChoice(custom);
        } else if (num >= 1 && num <= baseModels.length) {
          selectedModel = baseModels[num - 1]!;
        } else {
          selectedModel = normalizeModelChoice(modelAnswer);
        }
      }

      // Thinking effort selection for the chosen model
      const allowedEfforts = getEffortsForModel(selectedModel, discovery.availableModels);
      const fallbackEffort = resolveDefaultEffortForModel(
        defaultReasoning,
        selectedModel,
        discovery.availableModels,
      );

      console.error(`\nSelect thinking effort for ${selectedModel}:`);
      allowedEfforts.forEach((effort, i) => {
        const tag = effort === fallbackEffort ? " (default)" : "";
        console.error(`  ${i + 1}) ${effort}${tag}`);
      });
      const defaultEffortIdx = allowedEfforts.indexOf(fallbackEffort) + 1;
      const effortAnswer = (await rl.question(`Choice [${defaultEffortIdx}]: `)).trim();
      reasoningEffort = fallbackEffort;
      if (effortAnswer) {
        const num = Number.parseInt(effortAnswer, 10);
        if (num >= 1 && num <= allowedEfforts.length) {
          reasoningEffort = allowedEfforts[num - 1]!;
        } else {
          const parsedEffort = parseEffortForModel(effortAnswer, selectedModel, discovery.availableModels);
          if (parsedEffort) {
            reasoningEffort = parsedEffort;
          } else {
            console.error(
              `  Ignoring unsupported effort "${effortAnswer}" for ${selectedModel}; using "${fallbackEffort}".`,
            );
          }
        }
      }
    }

    // Judge model & thinking effort selection
    const defaultJudgeEffort = resolveDefaultEffortForModel("low", selectedModel, discovery.availableModels);
    const sameJudgeAnswer = (
      await rl.question(
        `\nUse same model (${selectedModel}) with "${defaultJudgeEffort}" thinking effort for Novelty Gate judge? (recommended for speed/cost) [Y/n]: `,
      )
    )
      .trim()
      .toLowerCase();

    let judgeModel = selectedModel;
    let judgeReasoningEffort: ReasoningEffort = defaultJudgeEffort;

    if (sameJudgeAnswer === "n" || sameJudgeAnswer === "no") {
      const customJudge = (
        await rl.question(`Enter judge model ID [${existingConfig?.judgeModel ?? selectedModel}]: `)
      ).trim();
      if (customJudge) {
        judgeModel = normalizeModelChoice(customJudge);
      } else if (existingConfig?.judgeModel) {
        judgeModel = existingConfig.judgeModel;
      }

      const judgeAllowedEfforts = getEffortsForModel(judgeModel, discovery.availableModels);
      const judgeFallbackEffort = resolveDefaultEffortForModel("low", judgeModel, discovery.availableModels);
      judgeReasoningEffort = judgeFallbackEffort;
      console.error(`\nSelect judge thinking effort for ${judgeModel}:`);
      judgeAllowedEfforts.forEach((effort, i) => {
        const tag = effort === judgeFallbackEffort ? " (default)" : "";
        console.error(`  ${i + 1}) ${effort}${tag}`);
      });
      const judgeDefaultIdx = judgeAllowedEfforts.indexOf(judgeFallbackEffort) + 1;
      const judgeEffortAnswer = (await rl.question(`Choice [${judgeDefaultIdx}]: `)).trim();
      if (judgeEffortAnswer) {
        const num = Number.parseInt(judgeEffortAnswer, 10);
        if (num >= 1 && num <= judgeAllowedEfforts.length) {
          judgeReasoningEffort = judgeAllowedEfforts[num - 1]!;
        } else {
          const parsedJudgeEffort = parseEffortForModel(judgeEffortAnswer, judgeModel, discovery.availableModels);
          if (parsedJudgeEffort) {
            judgeReasoningEffort = parsedJudgeEffort;
          } else {
            console.error(
              `  Ignoring unsupported effort "${judgeEffortAnswer}" for ${judgeModel}; using "${judgeFallbackEffort}".`,
            );
          }
        }
      }
    }

    const config: DistillConfig = {
      provider: "codex",
      codexPath: discovery.codexPath,
      model: selectedModel,
      reasoningEffort,
      judgeModel,
      judgeReasoningEffort,
      updatedAt: new Date().toISOString(),
    };
    if (existingConfig?.publishRepo) config.publishRepo = existingConfig.publishRepo;
    if (existingConfig?.publishBranch) config.publishBranch = existingConfig.publishBranch;
    if (existingConfig?.autoPublish !== undefined) config.autoPublish = existingConfig.autoPublish;

    saveConfig(config, configPath);
    console.error(`[distill-anything] Saved configuration -> ${configPath ?? "~/.config/distill-anything/config.json"}\n`);
    return config;
  } finally {
    rl.close();
  }
}
