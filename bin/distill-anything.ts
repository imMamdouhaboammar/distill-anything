#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { CommanderError } from "commander";
import { ZodError } from "zod";
import { runGuardPreview } from "../src/guards/preview";
import { runLocalTelemetry } from "../src/telemetry/local";
import { parseCliArgs, type CliOptions } from "../src/cli/args";
import { Reporter } from "../src/cli/reporter";
import { resolveConfigRecovery, resolveNonTtyDefaults, runInteractiveSetup } from "../src/cli/setup";
import { BudgetExceededError, BudgetLedger } from "../src/core/budget";
import { CodexNotFoundError, discoverCodex, type CodexDiscoveryResult } from "../src/core/codex-discovery";
import { loadConfig, saveConfig, type DistillConfig, type ReasoningEffort } from "../src/core/config";
import { InvalidModelError, MissingApiKeyError, parseModelId, validateApiKeys } from "../src/core/llm";
import { ingestRepository, toKebabSlug, type IngestResult } from "../src/stages/01-ingest";
import { buildSignalBundle, resolveSignalBudgets } from "../src/stages/02-signals/bundler";
import { collectPatternEvolution } from "../src/stages/02-signals/git-evolution";
import type { BattleScar } from "../src/schemas/signal-bundle";
import { GroundingFailureError, minePatterns, type MiningResult } from "../src/stages/03-miner/extract";
import { extractPatternsFromFindings } from "../src/stages/03-miner/from-findings";
import { runNoveltyGate } from "../src/stages/04-novelty/judge";
import { renderPatternFile } from "../src/stages/05-compiler/render-pattern";
import { writeCompiledArtifact } from "../src/stages/05-compiler/write-patterns";
import { renderSkillIndex } from "../src/stages/05-compiler/render-skill";
import { aggregateMergedMaturity, MergeInputError, MergeNoGroundedPatternsError, mergeSkills } from "../src/stages/06-merge/synthesize";
import { formatOrgScanTable, scanOrganization } from "../src/stages/org-scan/scanner";
import {
  DEFAULT_AWESOME_REPO,
  PublishError,
  inspectPublishArtifact,
  type PublishSnapshot,
  publishSkillToAwesomeRepo,
  resolvePublishSettings,
} from "../src/stages/publish/publisher";
import { buildDiscussionContent, DiscussError, openSkillDiscussion } from "../src/stages/publish/discuss";
import { screenOutbound, type OutboundScreen } from "../src/stages/publish/screen-outbound";
import { runIncrementalUpdate } from "../src/stages/update/incremental";
import { buildPatternEvalSuite, partitionByEvalGate, runEvalGateIfEnabled, type EvalGateOutcome } from "../src/eval/gate";
import { runEvalRepairLoop } from "../src/eval/repair";
import { skippedNoveltyAudit, type VerifiedPattern } from "../src/schemas/novelty";
import type { PatternEvolution } from "../src/schemas/git-evolution";
import type { RepoProfile } from "../src/schemas/repo-profile";
import { collectKeptNoveltyAudits, collectPatternEvolutionEntries, type DistillReport, type DroppedPatternLog, type EvalGateReport, type EvalRepairRecord, type GitHistoryReport, type GroundingMode, type SignalBudgetsReport } from "../src/schemas/report";

function buildUngroundedProfile(findingsFile: string, nameOverride?: string): RepoProfile {
  const base = basename(findingsFile, extname(findingsFile));
  const skillSlug = nameOverride ?? toKebabSlug(base);
  return {
    source: "ungrounded_notes",
    repoName: nameOverride ?? base,
    skillSlug,
    commitSha: null,
    subpath: ".",
    analyzedAt: new Date().toISOString(),
    primaryLanguage: "typescript",
    languages: [{ language: "unknown", fileCount: 0, loc: 0, sharePercent: 100 }],
    totalFilesScanned: 0,
    skippedOversizedFiles: [],
    maturity: {
      classification: "hybrid",
      hasCiWorkflows: false,
      hasBenchmarks: false,
      hasStrictTyping: false,
      testToSourceRatio: 0,
      experimentalMarkersPerKloc: 0,
    },
  };
}

function toCodexModelId(modelName: string): string {
  return modelName.includes(":") ? modelName : `codex:${modelName}`;
}

async function maybeOpenDiscussion(params: {
  snapshot: PublishSnapshot;
  screen: OutboundScreen;
  skillDir: string;
  cliDiscuss?: boolean | undefined;
  cliTarget?: "auto" | "source" | "awesome" | undefined;
  awesomeRepo?: string | undefined;
  awesomeBranch?: string | undefined;
  published?: boolean | undefined;
  reporter: Reporter;
}): Promise<void> {
  if (!params.cliDiscuss) return;
  try {
    const content = buildDiscussionContent({
      skillDir: params.skillDir,
      snapshot: params.snapshot,
      awesomeRepo: params.awesomeRepo,
      awesomeBranch: params.awesomeBranch,
      published: params.published,
    });
    await screenOutbound(discussionRecords(content), params.screen);
    const res = openSkillDiscussion({
      skillDir: params.skillDir,
      content,
      target: params.cliTarget ?? "auto",
      awesomeRepo: params.awesomeRepo,
      awesomeBranch: params.awesomeBranch,
      published: params.published,
    });
    params.reporter.info(`Opened GitHub Discussion -> ${res.url} (mentions: ${res.mentionedOwners.join(", ") || "none"})`);
  } catch (err) {
    params.reporter.warn(
      `Auto-discuss failed (local skill preserved): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function tryLoadConfig(reporter?: Reporter): DistillConfig | null {
  try {
    return loadConfig();
  } catch (err) {
    reporter?.warn(
      `Saved config is invalid (${err instanceof Error ? err.message : String(err)}); ignoring it.`,
    );
    return null;
  }
}

interface AutoPublishOutcome {
  /** Effective destination resolved once from CLI > env > saved config > default. */
  repo: string | undefined;
  branch: string;
  /** True only when the skill is present at repo@branch after this run. */
  published: boolean;
}

function maybeAutoPublish(params: {
  skillDir: string;
  cliPublish?: boolean | undefined;
  settings: ReturnType<typeof resolvePublishSettings>;
  snapshot: PublishSnapshot;
  reporter: Reporter;
}): AutoPublishOutcome {
  const { settings } = params;
  const outcome: AutoPublishOutcome = {
    repo: settings.repo,
    branch: settings.branch,
    published: false,
  };
  if (!settings.shouldPublish || !settings.repo) {
    if (params.cliPublish === true && !settings.repo) {
      params.reporter.warn(
        "Skipping publish: no publish repository configured. Run `distill-anything publish <skill-dir> --repo <owner/repo> --set-default`.",
      );
    }
    return outcome;
  }

  try {
    params.reporter.info(`Publishing skill to ${settings.repo} (${settings.branch})...`);
    const res = publishSkillToAwesomeRepo({
      skillDir: params.skillDir,
      repo: settings.repo,
      branch: settings.branch,
      snapshot: params.snapshot,
    });
    if (res.status === "published") {
      outcome.published = true;
      params.reporter.info(
        `Published ${res.skillSlug} -> ${res.repo} (${res.commitSha?.slice(0, 7) ?? "pushed"})`,
      );
    } else if (res.status === "up_to_date") {
      outcome.published = true;
      params.reporter.info(`${res.skillSlug} is already up to date in ${res.repo}.`);
    }
  } catch (err) {
    params.reporter.warn(
      `Auto-publish failed (local skill preserved): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return outcome;
}

interface ExecutionConfig {
  effectiveModel: string;
  effectiveJudgeModel: string;
  effectiveReasoning: ReasoningEffort | undefined;
  effectiveJudgeReasoning: ReasoningEffort | undefined;
  codexPath: string | undefined;
}

function discussionRecords(content: ReturnType<typeof buildDiscussionContent>) {
  return [
    { relativePath: "discussion/title", content: content.title },
    { relativePath: "discussion/body", content: content.body },
  ];
}

function standaloneScreen(config: DistillConfig | null): OutboundScreen {
  return {
    modelId: toCodexModelId(config?.judgeModel ?? config?.model ?? "default"),
    reasoningEffort: config?.judgeReasoningEffort ?? "low",
    budget: new BudgetLedger(0.50),
  };
}

async function publishAndDiscuss(params: {
  exec: ExecutionConfig;
  budget: BudgetLedger;
  skillDir: string;
  publish?: boolean | undefined;
  publishRepo?: string | undefined;
  discuss?: boolean | undefined;
  discussTarget?: "auto" | "source" | "awesome" | undefined;
  reporter: Reporter;
}): Promise<void> {
  const settings = resolvePublishSettings({
    cliPublish: params.publish, cliRepo: params.publishRepo, config: tryLoadConfig(),
  });
  if (!settings.shouldPublish && !params.discuss) {
    if (params.publish === true && !settings.repo) params.reporter.warn("No publish repository configured.");
    return;
  }
  const screen: OutboundScreen = {
    modelId: params.exec.effectiveJudgeModel,
    reasoningEffort: params.exec.effectiveJudgeReasoning,
    codexPath: params.exec.codexPath,
    budget: params.budget,
  };
  let snapshot: PublishSnapshot;
  try {
    snapshot = inspectPublishArtifact(params.skillDir);
    await screenOutbound(snapshot.files, screen);
  } catch (err) {
    params.reporter.warn(err instanceof PublishError ? err.message : "Publication screening could not finish; nothing was sent.");
    return;
  }
  const outcome = maybeAutoPublish({
    skillDir: params.skillDir, cliPublish: params.publish, settings, snapshot, reporter: params.reporter,
  });
  await maybeOpenDiscussion({
    skillDir: params.skillDir,
    snapshot,
    screen,
    cliDiscuss: params.discuss,
    cliTarget: params.discussTarget,
    awesomeRepo: outcome.repo ?? params.publishRepo,
    awesomeBranch: outcome.branch,
    published: outcome.published,
    reporter: params.reporter,
  });
}

async function handleConfigMode(reporter: Reporter, json: boolean): Promise<number> {
  let discovery: CodexDiscoveryResult;
  try {
    discovery = discoverCodex();
  } catch (err) {
    if (err instanceof CodexNotFoundError) {
      reporter.error(err.message);
      return 2;
    }
    throw err;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    reporter.error("`distill-anything config` requires an interactive terminal (TTY).");
    return 2;
  }

  const recovery = await resolveConfigRecovery({
    warn: (message) => reporter.warn(message),
    ask: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return (await rl.question(question)).trim();
      } finally {
        rl.close();
      }
    },
  });
  if (recovery.action === "abort") {
    reporter.error("Saved configuration left unchanged. Fix or delete the file, then re-run `distill-anything config`.");
    return 1;
  }
  if (recovery.backupPath) {
    reporter.info(`Backed up the invalid configuration to ${recovery.backupPath}.`);
  }
  const saved = await runInteractiveSetup(discovery, recovery.existing);
  if (json) {
    console.log(JSON.stringify(saved, null, 2));
  }
  return 0;
}

async function handleScanOrgMode(
  options: Extract<CliOptions, { mode: "scan-org" }>,
  reporter: Reporter,
): Promise<number> {
  try {
    const report = await scanOrganization({
      org: options.org,
      limit: options.limit,
      lang: options.lang,
      minStars: options.minStars,
      maxSizeMb: options.maxSizeMb,
      includeForks: options.includeForks,
      includeArchived: options.includeArchived,
      concurrency: options.concurrency,
      onWarn: (msg) => reporter.warn(msg),
      onInfo: (msg) => reporter.info(msg),
    });

    if (options.out) {
      const outPath = resolve(options.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(report, null, 2));
      reporter.info(`Saved OrgScanReport -> ${outPath}`);
    }

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatOrgScanTable(report));
    }
    return 0;
  } catch (err) {
    reporter.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

async function handlePublishMode(
  options: Extract<CliOptions, { mode: "publish" }>,
  reporter: Reporter,
): Promise<number> {
  const savedConfig = tryLoadConfig();
  if (options.setDefault && !savedConfig) {
    reporter.error(
      "--set-default requires an existing configuration, but none was found. Run `distill-anything config` first, then re-run publish with --set-default.",
    );
    return 1;
  }
  const targetRepo =
    options.repo ?? process.env.DISTILL_PUBLISH_REPO?.trim() ?? savedConfig?.publishRepo ?? DEFAULT_AWESOME_REPO;
  const targetBranch =
    options.branch ?? process.env.DISTILL_PUBLISH_BRANCH?.trim() ?? savedConfig?.publishBranch ?? "main";

  try {
    const snapshot = inspectPublishArtifact(options.skillDir);
    const screen = standaloneScreen(savedConfig);
    await screenOutbound(snapshot.files, screen);
    const result = publishSkillToAwesomeRepo({
      skillDir: options.skillDir,
      snapshot,
      repo: targetRepo,
      branch: targetBranch,
    });

    if (options.setDefault && savedConfig) {
      saveConfig({
        ...savedConfig,
        publishRepo: targetRepo,
        publishBranch: targetBranch,
        autoPublish: true,
        updatedAt: new Date().toISOString(),
      });
    }

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.status === "published") {
      reporter.info(
        `Published ${result.skillSlug} (${result.patternsKept} patterns) -> ${result.repo} (${result.commitSha?.slice(0, 7) ?? "pushed"})`,
      );
    } else {
      reporter.info(`${result.skillSlug} is already up to date in ${result.repo}.`);
    }
    await maybeOpenDiscussion({
      skillDir: options.skillDir,
      snapshot,
      screen,
      cliDiscuss: options.discuss,
      cliTarget: options.discussTarget,
      awesomeRepo: targetRepo,
      awesomeBranch: result.branch,
      published: true,
      reporter,
    });
    return 0;
  } catch (err) {
    if (err instanceof PublishError || err instanceof ZodError) {
      reporter.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
    throw err;
  }
}

async function handleDiscussMode(
  options: Extract<CliOptions, { mode: "discuss" }>,
  reporter: Reporter,
): Promise<number> {
  const savedConfig = tryLoadConfig();
  const awesomeRepo =
    options.awesomeRepo ?? process.env.DISTILL_PUBLISH_REPO?.trim() ?? savedConfig?.publishRepo ?? DEFAULT_AWESOME_REPO;
  try {
    const snapshot = inspectPublishArtifact(options.skillDir);
    const content = buildDiscussionContent({ skillDir: options.skillDir, awesomeRepo, snapshot });
    if (!options.dryRun) {
      await screenOutbound([...snapshot.files, ...discussionRecords(content)], standaloneScreen(savedConfig));
    }
    const result = openSkillDiscussion({
      skillDir: options.skillDir,
      content,
      target: options.target,
      targetRepo: options.repo,
      category: options.category,
      awesomeRepo,
      dryRun: options.dryRun,
      openBrowser: options.open,
    });
    if (options.json) {
      console.log(JSON.stringify(options.dryRun ? { ...result, url: undefined } : result, null, 2));
    } else if (result.status === "created") {
      reporter.info(`Opened GitHub Discussion #${result.discussionNumber ?? "?"} -> ${result.url}`);
    } else if (result.status === "browser_opened") {
      reporter.info(`Opened pre-filled New Discussion in browser -> ${result.url}`);
    } else {
      reporter.info(`[dry-run] Target: ${result.targetRepo} | Mentions: ${result.mentionedOwners.join(", ") || "none"}`);
      reporter.info(`[dry-run] Title: ${result.title}`);

    }
    return 0;
  } catch (err) {
    if (err instanceof DiscussError || err instanceof PublishError || err instanceof ZodError) {
      reporter.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
    throw err;
  }
}

async function resolveExecutionConfig(
  options: Extract<CliOptions, { mode: "merge" | "repo" | "from-findings" }>,
  reporter: Reporter,
): Promise<{ ok: true; exec: ExecutionConfig } | { ok: false; code: number }> {
  const isDryRun = options.mode === "repo" && options.dryRun;
  const exec: ExecutionConfig = {
    effectiveModel: options.model,
    effectiveJudgeModel: options.mode === "merge" ? options.model : options.judgeModel,
    effectiveReasoning: options.reasoning,
    effectiveJudgeReasoning: options.mode === "merge" ? undefined : options.judgeReasoning,
    codexPath: undefined,
  };
  if (isDryRun) {
    // Dry-run only previews cost: read the saved model from disk (no Codex
    // discovery or authentication) so the estimate prices the model a real
    // run would select, unless --model was passed explicitly.
    const savedConfig = tryLoadConfig(reporter);
    if (savedConfig && !options.modelExplicit) {
      exec.effectiveModel = toCodexModelId(savedConfig.model);
    }
    return { ok: true, exec };
  }

  let savedConfig = tryLoadConfig(reporter);
  // The judge model is also the eval gate's judge, so it must resolve and
  // validate whenever the gate is enabled, even with --skip-novelty.
  const usesJudgeModel =
    options.mode !== "merge" && (!options.skipNovelty || options.evalGate !== "off");
  const needsCodex =
    (options.mode !== "merge" && options.reconfigure) ||
    !options.modelExplicit ||
    options.model.startsWith("codex:") ||
    (usesJudgeModel && (!options.judgeModelExplicit || options.judgeModel.startsWith("codex:")));

  if (needsCodex) {
    let discovery: CodexDiscoveryResult;
    try {
      discovery = discoverCodex();
      exec.codexPath = discovery.codexPath;
    } catch (err) {
      if (err instanceof CodexNotFoundError) {
        reporter.error(err.message);
        return { ok: false, code: 2 };
      }
      throw err;
    }

    if ((options.mode !== "merge" && options.reconfigure) || (!savedConfig && !options.modelExplicit)) {
      if (process.stdin.isTTY && process.stdout.isTTY && !options.json) {
        savedConfig = await runInteractiveSetup(discovery, savedConfig);
      } else if (!savedConfig) {
        const defaults = resolveNonTtyDefaults(discovery);
        exec.effectiveModel = toCodexModelId(defaults.model);
        exec.effectiveReasoning = exec.effectiveReasoning ?? defaults.reasoningEffort;
        if (options.mode !== "merge" && !options.judgeModelExplicit) {
          exec.effectiveJudgeModel = toCodexModelId(defaults.judgeModel);
        }
        exec.effectiveJudgeReasoning = exec.effectiveJudgeReasoning ?? defaults.judgeReasoningEffort;
        console.error(
          `[distill-anything] No config file found and non-interactive mode detected; using latest Codex flagship defaults (model=${defaults.model}, reasoning=${exec.effectiveReasoning}). Run "distill-anything config" to customize.`,
        );
      }
    }

    if (savedConfig) {
      if (!options.modelExplicit) exec.effectiveModel = toCodexModelId(savedConfig.model);
      exec.effectiveReasoning = exec.effectiveReasoning ?? savedConfig.reasoningEffort;
      if (options.mode !== "merge" && !options.judgeModelExplicit) {
        exec.effectiveJudgeModel = toCodexModelId(savedConfig.judgeModel ?? savedConfig.model);
      }
      exec.effectiveJudgeReasoning = exec.effectiveJudgeReasoning ?? savedConfig.judgeReasoningEffort ?? "low";
      if (exec.effectiveModel.startsWith("codex:")) {
        const modelLabel = parseModelId(exec.effectiveModel).modelName;
        console.error(
          `[distill-anything] Using Codex CLI (${discovery.version}) · model=${modelLabel} · reasoning=${exec.effectiveReasoning}`,
        );
      }
    }
  }

  try {
    const modelsToCheck =
      options.mode === "merge" || !usesJudgeModel
        ? [exec.effectiveModel]
        : [exec.effectiveModel, exec.effectiveJudgeModel];
    validateApiKeys(modelsToCheck);
  } catch (err) {
    if (err instanceof MissingApiKeyError || err instanceof InvalidModelError) {
      reporter.error(err.message);
      return { ok: false, code: 2 };
    }
    throw err;
  }

  return { ok: true, exec };
}

function writeMergedArtifacts(
  options: Extract<CliOptions, { mode: "merge" }>,
  merged: Awaited<ReturnType<typeof mergeSkills>>,
  exec: ExecutionConfig,
  budget: BudgetLedger,
): { outSkillDir: string; report: DistillReport } {
  const outSkillDir = resolve(options.out, options.name);
  const patternsDir = join(outSkillDir, "references/patterns");
  mkdirSync(patternsDir, { recursive: true });
  for (const p of merged.compiledPatterns) {
    writeFileSync(join(patternsDir, p.filename), p.markdown);
  }
  writeFileSync(join(outSkillDir, "SKILL.md"), merged.skillMd);

  const totalCandidates = merged.loadedSkills.reduce((s, sk) => s + sk.patterns.length, 0);
  const report: DistillReport = {
    version: "1.0",
    tool: "distill-anything",
    provider: parseModelId(exec.effectiveModel).provider,
    profile: {
      source: `merged:${merged.loadedSkills.map((s) => s.report.profile.skillSlug).join(",")}`,
      repoName: options.name,
      skillSlug: options.name,
      commitSha: null,
      subpath: ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage: merged.loadedSkills[0]?.report.profile.primaryLanguage ?? "unknown",
      languages: [{ language: "multi", fileCount: merged.compiledPatterns.length, loc: 0, sharePercent: 100 }],
      totalFilesScanned: merged.loadedSkills.length,
      skippedOversizedFiles: [],
      maturity: aggregateMergedMaturity(merged.loadedSkills.map((s) => s.report.profile.maturity)),
    },
    outputPath: outSkillDir,
    groundingMode: merged.groundingMode,
    totalCandidatesExtracted: totalCandidates,
    groundingFailures: 0,
    patternsKept: merged.compiledPatterns.length,
    patternsDropped: merged.droppedPatterns,
    ...(merged.mergeTensions.length > 0 ? { mergeTensions: merged.mergeTensions } : {}),
    noveltyGateSkipped: true,
    routingIndex: merged.routingIndex,
    mergedFrom: merged.loadedSkills.map((s) => ({
      skillSlug: s.report.profile.skillSlug,
      repoName: s.report.profile.repoName,
      source: s.report.profile.source,
      commitSha: s.report.profile.commitSha,
      maturity: s.report.profile.maturity,
      ...(s.report.profile.worktreeStatus ? { worktreeStatus: s.report.profile.worktreeStatus } : {}),
    })),
    costs: budget.getEntries(),
    totalCostUsd: Number(budget.getTotalCostUsd().toFixed(6)),
    skillIndexTokens: merged.skillIndexTokens,
  };
  writeFileSync(join(outSkillDir, "distill-report.json"), JSON.stringify(report, null, 2));
  return { outSkillDir, report };
}

async function handleMergeMode(
  options: Extract<CliOptions, { mode: "merge" }>,
  exec: ExecutionConfig,
  budget: BudgetLedger,
  reporter: Reporter,
): Promise<number> {
  try {
    reporter.info(`Merging skills into "${options.name}"...`);
    const merged = await mergeSkills({
      skillDirs: options.skillDirs,
      outputSlug: options.name,
      maxPatterns: options.maxPatterns,
      modelId: exec.effectiveModel,
      reasoningEffort: exec.effectiveReasoning,
      codexPath: exec.codexPath,
      budget,
    });
    const { outSkillDir, report } = writeMergedArtifacts(options, merged, exec, budget);
    reporter.printReport(report);
    await publishAndDiscuss({
      exec,
      budget,
      skillDir: outSkillDir,
      publish: options.publish,
      publishRepo: options.publishRepo,
      discuss: options.discuss,
      discussTarget: options.discussTarget,
      reporter,
    });
    return 0;
  } catch (err) {
    if (err instanceof MergeInputError) {
      reporter.error(err.message);
      return 2;
    }
    if (err instanceof MergeNoGroundedPatternsError) {
      reporter.error(err.message);
      return 4;
    }
    if (err instanceof BudgetExceededError) {
      reporter.error(err.message);
      return 3;
    }
    reporter.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

async function runRepoIncrementalUpdate(
  options: Extract<CliOptions, { mode: "repo" }>,
  ingest: IngestResult,
  exec: ExecutionConfig,
  budget: BudgetLedger,
  reporter: Reporter,
): Promise<number | null> {
  if (!options.update || options.dryRun) return null;
  const inc = await runIncrementalUpdate({
    repoRoot: ingest.repoRoot,
    analysisRoot: ingest.analysisRoot,
    outDir: options.out,
    skillSlug: ingest.profile.skillSlug,
    headSha: ingest.profile.commitSha,
    source: ingest.profile.source,
    modelId: exec.effectiveModel,
    judgeModelId: exec.effectiveJudgeModel,
    reasoningEffort: exec.effectiveReasoning,
    judgeReasoningEffort: exec.effectiveJudgeReasoning,
    codexPath: exec.codexPath,
    budget,
    minNovelty: options.minNovelty,
    skipNovelty: options.skipNovelty,
    thoroughNovelty: options.thoroughNovelty,
    skipBreakageProof: options.noBreakageProof,
  });

  if (inc.status === "up_to_date") {
    reporter.info(`No new commits since ${inc.headSha.slice(0, 8)}.`);
    if (options.json) {
      console.log(JSON.stringify({ status: "up_to_date", headSha: inc.headSha }, null, 2));
    }
    return 0;
  }
  if (inc.status === "docs_only") {
    reporter.info(
      `Only docs/CI/lockfiles changed (${inc.fromSha.slice(0, 8)}..${inc.toSha.slice(0, 8)}); updated lastCommitSha with zero LLM calls.`,
    );
    if (options.json) console.log(JSON.stringify(inc.report, null, 2));
    return 0;
  }
  if (inc.status === "updated") {
    reporter.info(
      `Incremental update complete (${inc.fromSha.slice(0, 8)}..${inc.toSha.slice(0, 8)}): promoted=${inc.promoted}, added=${inc.added}, deprecated=${inc.deprecated}`,
    );
    reporter.printReport(inc.report);
    await publishAndDiscuss({
      exec,
      budget,
      skillDir: resolve(options.out, ingest.profile.skillSlug),
      publish: options.publish,
      publishRepo: options.publishRepo,
      discuss: options.discuss,
      discussTarget: options.discussTarget,
      reporter,
    });
    return 0;
  }
  if (inc.status === "baseline_mismatch" || inc.status === "unsafe_worktree") {
    reporter.error(inc.reason);
    return 2;
  }
  reporter.warn(`${inc.reason}; falling back to full distillation run.`);
  return null;
}

async function runNoveltyFilter(params: {
  mined: MiningResult;
  primaryLanguage: string;
  groundingMode: GroundingMode;
  options: Extract<CliOptions, { mode: "repo" | "from-findings" }>;
  exec: ExecutionConfig;
  budget: BudgetLedger;
  reporter: Reporter;
  evolutionByPatternId?: ReadonlyMap<string, PatternEvolution> | undefined;
}): Promise<{ kept: VerifiedPattern[]; dropped: DroppedPatternLog[]; breakageProofSkipped: boolean }> {
  if (params.options.skipNovelty) {
    params.reporter.warn("Skipping Stage 4 Novelty Gate (--skip-novelty). Output marked unverified.");
    const kept = params.mined.groundedPatterns.map((p) => {
      const evolution = params.evolutionByPatternId?.get(p.id);
      return {
        pattern: p,
        groundingVerified: params.groundingMode === "verified_disk",
        blindBaselineSummary: "Skipped via --skip-novelty",
        audit: skippedNoveltyAudit(),
        ...(evolution ? { evolution } : {}),
      };
    });
    return { kept, dropped: [...params.mined.droppedByGrounder, ...params.mined.droppedBySemanticGrounder], breakageProofSkipped: true };
  }

  params.reporter.info(
    `Running Novelty Gate across ${params.mined.groundedPatterns.length} patterns (min-novelty=${params.options.minNovelty})...`,
  );
  const novelty = await runNoveltyGate({
    patterns: params.mined.groundedPatterns,
    primaryLanguage: params.primaryLanguage,
    judgeModelId: params.exec.effectiveJudgeModel,
    judgeReasoningEffort: params.exec.effectiveJudgeReasoning,
    codexPath: params.exec.codexPath,
    budget: params.budget,
    minNovelty: params.options.minNovelty,
    groundingVerified: params.groundingMode === "verified_disk",
    thorough: params.options.thoroughNovelty,
    constraintProbe: params.options.constraintProbe,
    evolutionByPatternId: params.evolutionByPatternId,
    operatingConstraints: params.mined.operatingConstraints,
    edgeCaseTests: params.mined.edgeCaseTests,
    skipBreakageProof: params.options.noBreakageProof,
  });
  return {
    kept: novelty.kept,
    breakageProofSkipped: novelty.breakageProofSkipped,
    dropped: [...params.mined.droppedByGrounder, ...params.mined.droppedBySemanticGrounder, ...novelty.dropped],
  };
}

function writeDistillReport(params: {
  outSkillDir: string;
  providerName: string;
  profile: RepoProfile;
  groundingMode: GroundingMode;
  minNovelty: number;
  mined: MiningResult;
  patternsKept: number;
  dropped: DroppedPatternLog[];
  budget: BudgetLedger;
  skillIndexTokens: number;
  partialOverlapPatterns?: DistillReport["partialOverlapPatterns"];
  keptPatterns?: VerifiedPattern[];
  noveltyGateSkipped?: boolean;
  breakageProofSkipped?: boolean;
  evalGate?: EvalGateReport | undefined;
  evalRepairs?: EvalRepairRecord[] | undefined;
  signalBudgets?: SignalBudgetsReport;
  gitHistory?: GitHistoryReport;
  battleScars?: BattleScar[];
  graveyardScannedDepth?: number;
  routingIndex?: DistillReport["routingIndex"];
}): DistillReport {
  const report: DistillReport = {
    version: "1.0",
    tool: "distill-anything",
    provider: params.providerName,
    profile: params.profile,
    outputPath: params.outSkillDir,
    groundingMode: params.groundingMode,
    ...(params.signalBudgets ? { signalBudgets: params.signalBudgets } : {}),
    ...(params.gitHistory ? { gitHistory: params.gitHistory } : {}),
    minNovelty: params.minNovelty,
    noveltyGateSkipped: params.noveltyGateSkipped ?? false,
    semanticGroundingSkipped: params.mined.semanticGroundingSkipped,
    breakageProofSkipped: params.breakageProofSkipped ?? false,
    ...(params.mined.semanticGroundingNotes.length > 0
      ? { semanticGroundingNotes: params.mined.semanticGroundingNotes }
      : {}),
    totalCandidatesExtracted: params.mined.totalCandidatesExtracted,
    groundingFailures: params.mined.groundingFailures,
    patternsKept: params.patternsKept,
    patternsDropped: params.dropped,
    evidenceCounts: {
      source: (params.keptPatterns ?? []).filter(({ pattern }) => pattern.evidenceClass !== "test").length,
      test: (params.keptPatterns ?? []).filter(({ pattern }) => pattern.evidenceClass === "test").length,
      corroborated: (params.keptPatterns ?? []).filter(({ pattern }) => params.mined.testCorroborations.includes(pattern.id)).length,
    },
    ...(params.mined.testMiningSkippedForBudget ? { testMiningSkippedForBudget: true } : {}),
    operatingConstraints: params.mined.operatingConstraints,
    transferableRules: (params.keptPatterns ?? []).map(({ pattern }) => ({
      patternId: pattern.id,
      rule: pattern.transferableRule,
    })),
    costs: params.budget.getEntries(),
    totalCostUsd: Number(params.budget.getTotalCostUsd().toFixed(6)),
    skillIndexTokens: params.skillIndexTokens,
  };
  if (params.partialOverlapPatterns && params.partialOverlapPatterns.length > 0) {
    report.partialOverlapPatterns = params.partialOverlapPatterns;
  }
  if (params.evalGate) {
    report.evalGate = params.evalGate;
  }
  if (params.evalRepairs && params.evalRepairs.length > 0) {
    report.evalRepairs = params.evalRepairs;
  }
  if (params.routingIndex) {
    report.routingIndex = params.routingIndex;
  }
  if (params.mined.clusters) {
    report.clusters = params.mined.clusters;
  }
  if (params.mined.drillDown) {
    report.drillDown = params.mined.drillDown;
  }
  if (params.mined.invariantsDetected) {
    report.invariantsDetected = params.mined.invariantsDetected;
  }
  if (params.battleScars && params.battleScars.length > 0) {
    report.battleScars = params.battleScars;
  }
  if (params.graveyardScannedDepth !== undefined) {
    report.graveyardScannedDepth = params.graveyardScannedDepth;
  }
  if (params.mined.corridors && params.mined.corridors.length > 0) {
    report.corridors = params.mined.corridors;
  }
  const keptNoveltyAudits = collectKeptNoveltyAudits(params.keptPatterns ?? []);
  if (keptNoveltyAudits.length > 0) report.keptNoveltyAudits = keptNoveltyAudits;
  const patternEvolution = collectPatternEvolutionEntries(params.keptPatterns ?? []);
  if (patternEvolution.length > 0) report.patternEvolution = patternEvolution;
  if (params.mined.docConflicts && params.mined.docConflicts.length > 0) {
    report.docConflicts = params.mined.docConflicts;
  }
  if (params.mined.docClaimStats) {
    report.docClaimsChecked = params.mined.docClaimStats.claimsChecked;
    report.docClaimsUnverifiable = params.mined.docClaimStats.unverifiable;
  }
  if (params.mined.docConflictsSkippedForBudget) {
    report.docConflictsSkippedForBudget = true;
  }
  writeFileSync(join(params.outSkillDir, "distill-report.json"), JSON.stringify(report, null, 2));
  return report;
}

type MiningStageResult =
  | { earlyExitCode: number; ingest: IngestResult | undefined }
  | {
      earlyExitCode?: undefined;
      ingest: IngestResult | undefined;
      profile: RepoProfile;
      mined: MiningResult;
      groundingMode: GroundingMode;
      signalBudgets?: SignalBudgetsReport;
      gitHistory?: GitHistoryReport;
      battleScars?: BattleScar[];
      graveyardScannedDepth?: number;
    };

async function runRepoOrFindingsMining(
  options: Extract<CliOptions, { mode: "repo" | "from-findings" }>,
  exec: ExecutionConfig,
  budget: BudgetLedger,
  reporter: Reporter,
  onIngest?: (ingest: IngestResult) => void,
): Promise<MiningStageResult> {
  if (options.mode === "repo") {
    reporter.info(`Ingesting ${options.source}...`);
    const ingest = await ingestRepository({
      source: options.source,
      subpath: options.subpath,
      gitDepth: options.gitDepth,
      noGit: options.noGit,
      nameOverride: options.name,
      outputRoot: options.out,
    });
    // Transfer cleanup ownership immediately: if a later stage rejects, the
    // caller's finally still holds the handle and can clean up the clone.
    onIngest?.(ingest);
    if (!ingest.isGitRepo) {
      reporter.warn("Git history unavailable or --no-git specified; running in degraded mode without commit mining.");
    }
    const incCode = await runRepoIncrementalUpdate(options, ingest, exec, budget, reporter);
    if (incCode !== null) {
      return { ingest, earlyExitCode: incCode };
    }
    reporter.info("Extracting deterministic signals (AST + Git + Tests)...");
    const budgets = resolveSignalBudgets(options.deep);
    const bundle = await buildSignalBundle({
      ingest,
      maxFiles: options.maxFiles,
      maxCommits: options.maxCommits,
      gitDepth: options.gitDepth,
      budgets,
      includeSkeleton: options.drillDown,
      includeInvariants: options.deep,
      includeCorridors: options.deep,
    });
    if (options.dryRun) {
      reporter.printDryRun(bundle, exec.effectiveModel, budget, options.testMining);
      return { ingest, earlyExitCode: 0 };
    }
    reporter.info(`Mining patterns with ${exec.effectiveModel}...`);
    const mined = await minePatterns({
      bundle,
      analysisRoot: ingest.analysisRoot,
      modelId: exec.effectiveModel,
      reasoningEffort: exec.effectiveReasoning,
      codexPath: exec.codexPath,
      budget,
      clustered: options.clustered,
      drillDown: options.drillDown,
      drillDownFiles: ingest.files,
      skipSemanticGrounding: options.noSemanticGrounding,
      skipTestMining: !options.testMining,
      skipDocConflicts: !options.docConflicts,
    });
    return {
      ingest,
      profile: bundle.profile,
      mined,
      groundingMode: "verified_disk",
      signalBudgets: { ...budgets, maxFiles: options.maxFiles },
      ...(bundle.gitHistory ? { gitHistory: bundle.gitHistory } : {}),
      ...(bundle.battleScars ? { battleScars: bundle.battleScars } : {}),
      ...(bundle.graveyardScannedDepth !== undefined
        ? { graveyardScannedDepth: bundle.graveyardScannedDepth }
        : {}),
    };
  }

  let ingest: IngestResult | undefined;
  if (options.repo) {
    reporter.info(`Resolving repository ${options.repo} for grounding...`);
    ingest = await ingestRepository({
      source: options.repo,
      subpath: options.subpath,
      gitDepth: options.gitDepth,
      noGit: options.noGit,
      nameOverride: options.name,
      outputRoot: options.out,
    });
    onIngest?.(ingest);
  }
  const profile = ingest ? ingest.profile : buildUngroundedProfile(options.findingsFile, options.name);
  const groundingMode: GroundingMode = options.allowUngrounded ? "ungrounded_notes" : "verified_disk";
  if (groundingMode === "ungrounded_notes") {
    reporter.warn("Running in --allow-ungrounded mode; citations are not verified against disk.");
  }
  reporter.info(`Structuring findings from ${options.findingsFile} with ${exec.effectiveModel}...`);
  const mined = await extractPatternsFromFindings({
    findingsFile: options.findingsFile,
    repoName: profile.repoName,
    primaryLanguage: profile.primaryLanguage,
    analysisRoot: ingest?.analysisRoot,
    allowUngrounded: options.allowUngrounded,
    modelId: exec.effectiveModel,
    reasoningEffort: exec.effectiveReasoning,
    codexPath: exec.codexPath,
    budget,
    skipSemanticGrounding: options.noSemanticGrounding,
  });
  return { ingest, profile, mined, groundingMode };
}

function renderSkillFiles(params: {
  profile: RepoProfile;
  groundingMode: GroundingMode;
  options: Extract<CliOptions, { mode: "repo" | "from-findings" }>;
  mined: MiningResult;
  kept: VerifiedPattern[];
  battleScars?: BattleScar[];
}): {
  files: Array<{ filename: string; markdown: string }>;
  skillMd: string;
  skillIndexTokens: number;
  routingIndex: NonNullable<DistillReport["routingIndex"]>;
  partialOverlapPatterns: DistillReport["partialOverlapPatterns"];
} {
  const files = params.kept.map((vp, idx) => ({
    filename: `${String(idx + 1).padStart(2, "0")}-${vp.pattern.id}.md`,
    markdown: renderPatternFile(vp, params.profile.primaryLanguage).markdown,
  }));

  const { markdown: skillMd, tokenCount: skillIndexTokens, routingIndex } = renderSkillIndex({
    profile: params.profile,
    operatingConstraints: params.mined.operatingConstraints,
    patterns: params.kept,
    docConflicts: params.mined.docConflicts,
    ...(params.battleScars ? { battleScars: params.battleScars } : {}),
    unverified: params.options.skipNovelty,
    groundingMode: params.groundingMode,
    semanticGroundingSkipped: params.mined.semanticGroundingSkipped,
  });

  const partialOverlapPatterns = params.kept
    .filter((vp) => vp.audit.noveltyScore === 3)
    .map((vp) => ({
      patternId: vp.pattern.id,
      title: vp.pattern.title,
      noveltyScore: 3,
      note: "Partial Baseline Overlap (3/5) — retained under min-novelty=3; verify value against your target model",
    }));

  return { files, skillMd, skillIndexTokens, routingIndex, partialOverlapPatterns };
}

function compileAndWriteSkill(params: {
  outSkillDir: string;
  providerName: string;
  profile: RepoProfile;
  groundingMode: GroundingMode;
  options: Extract<CliOptions, { mode: "repo" | "from-findings" }>;
  mined: MiningResult;
  kept: VerifiedPattern[];
  dropped: DroppedPatternLog[];
  budget: BudgetLedger;
  evalGate?: EvalGateReport | undefined;
  evalRepairs?: EvalRepairRecord[] | undefined;
  breakageProofSkipped?: boolean;
  signalBudgets?: SignalBudgetsReport;
  gitHistory?: GitHistoryReport;
  battleScars?: BattleScar[];
  graveyardScannedDepth?: number;
}): DistillReport {
  const { files, skillMd, skillIndexTokens, routingIndex, partialOverlapPatterns } = renderSkillFiles(params);

  return writeCompiledArtifact({
    skillDir: params.outSkillDir,
    files,
    writeMetadata: () => {
      writeFileSync(join(params.outSkillDir, "SKILL.md"), skillMd);
      return writeDistillReport({
        outSkillDir: params.outSkillDir,
        providerName: params.providerName,
        profile: params.profile,
        groundingMode: params.groundingMode,
        minNovelty: params.options.minNovelty,
        mined: params.mined,
        patternsKept: params.kept.length,
        dropped: params.dropped,
        budget: params.budget,
        skillIndexTokens,
        partialOverlapPatterns,
        keptPatterns: params.kept,
        noveltyGateSkipped: params.kept.some((vp) => vp.audit.status === "skipped"),
        ...(params.breakageProofSkipped !== undefined ? { breakageProofSkipped: params.breakageProofSkipped } : {}),
        evalGate: params.evalGate,
        evalRepairs: params.evalRepairs,
        routingIndex,
        ...(params.signalBudgets ? { signalBudgets: params.signalBudgets } : {}),
        ...(params.gitHistory ? { gitHistory: params.gitHistory } : {}),
        ...(params.battleScars ? { battleScars: params.battleScars } : {}),
        ...(params.graveyardScannedDepth !== undefined
          ? { graveyardScannedDepth: params.graveyardScannedDepth }
          : {}),
      });
    },
  });
}

/**
 * Stages the candidate skill in a temp directory so the eval runner can load
 * it from disk, then runs the gate. The real output directory is only written
 * after gating, so a strict all-lose outcome leaves any existing skill
 * untouched and flows into the zero-patterns path.
 */
async function runStagedEvalGate(params: {
  profile: RepoProfile;
  groundingMode: GroundingMode;
  options: Extract<CliOptions, { mode: "repo" | "from-findings" }>;
  mined: MiningResult;
  kept: VerifiedPattern[];
  suite?: ReturnType<typeof buildPatternEvalSuite> | undefined;
  battleScars?: BattleScar[];
  exec: ExecutionConfig;
  budget: BudgetLedger;
  reporter: Reporter;
}): Promise<EvalGateOutcome | undefined> {
  const { files, skillMd } = renderSkillFiles(params);
  const stagingDir = mkdtempSync(join(tmpdir(), "distill-eval-gate-"));
  try {
    const patternsDir = join(stagingDir, "references/patterns");
    mkdirSync(patternsDir, { recursive: true });
    for (const file of files) writeFileSync(join(patternsDir, file.filename), file.markdown);
    writeFileSync(join(stagingDir, "SKILL.md"), skillMd);
    params.reporter.info(
      `Running A/B eval gate (${params.options.evalGate}) across ${params.kept.length} patterns...`,
    );
    return await runEvalGateIfEnabled({
      mode: params.options.evalGate,
      skillDir: stagingDir,
      skillName: params.profile.skillSlug,
      kept: params.kept,
      suite: params.suite,
      primaryLanguage: params.profile.primaryLanguage,
      targetModelId: params.exec.effectiveModel,
      judgeModelId: params.exec.effectiveJudgeModel,
      targetReasoning: params.exec.effectiveReasoning,
      judgeReasoning: params.exec.effectiveJudgeReasoning,
      codexPath: params.exec.codexPath,
      budget: params.budget,
    });
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

async function handleDistillMode(
  options: Extract<CliOptions, { mode: "repo" | "from-findings" }>,
  exec: ExecutionConfig,
  budget: BudgetLedger,
  reporter: Reporter,
): Promise<number> {
  let ingest: IngestResult | undefined;

  try {
    const stage = await runRepoOrFindingsMining(options, exec, budget, reporter, (acquired) => {
      ingest = acquired;
    });
    ingest = stage.ingest;
    if (stage.earlyExitCode !== undefined) return stage.earlyExitCode;

    const evolutionByPatternId = ingest?.isGitRepo
      ? collectPatternEvolution({
          patterns: stage.mined.groundedPatterns,
          repoRoot: ingest.repoRoot,
          analysisRoot: ingest.analysisRoot,
          revision: ingest.profile.commitSha,
        })
      : undefined;

    const { kept, dropped, breakageProofSkipped } = await runNoveltyFilter({
      mined: stage.mined,
      primaryLanguage: stage.profile.primaryLanguage,
      groundingMode: stage.groundingMode,
      options,
      exec,
      budget,
      reporter,
      evolutionByPatternId,
    });

    // Eval gate runs before the final compile: the candidate skill is staged
    // in a temp dir for the runner, and strict-mode losers never reach the
    // output directory.
    let finalKept = kept;
    let finalDropped = dropped;
    let evalGateReport: EvalGateReport | undefined;
    let evalRepairs: EvalRepairRecord[] | undefined;
    if (kept.length > 0 && options.evalGate !== "off") {
      const stageEval = {
        profile: stage.profile,
        groundingMode: stage.groundingMode,
        options,
        mined: stage.mined,
        ...(stage.battleScars ? { battleScars: stage.battleScars } : {}),
        exec,
        budget,
        reporter,
      };
      const suite = buildPatternEvalSuite(stage.profile.skillSlug, kept, stage.profile.primaryLanguage);
      let outcome = await runStagedEvalGate({ ...stageEval, kept, suite });
      if (outcome && options.evalRepair && outcome.loserIds.length > 0) {
        const repaired = await runEvalRepairLoop({
          kept,
          outcome,
          skillName: stage.profile.skillSlug,
          primaryLanguage: stage.profile.primaryLanguage,
          stageAndEval: async (candidateKept) => {
            const reeval = await runStagedEvalGate({ ...stageEval, kept: candidateKept, suite });
            if (!reeval) throw new Error("Eval repair could not re-evaluate the candidate skill.");
            return reeval;
          },
          checkTokenCaps: (candidateKept) => {
            try {
              renderSkillFiles({ profile: stage.profile, groundingMode: stage.groundingMode, options, mined: stage.mined, kept: candidateKept });
              return { ok: true as const };
            } catch (err) {
              return { ok: false as const, reason: err instanceof Error ? err.message : String(err) };
            }
          },
          ...(stage.groundingMode === "verified_disk" && ingest?.analysisRoot ? { analysisRoot: ingest.analysisRoot } : {}),
          modelId: exec.effectiveModel,
          reasoningEffort: exec.effectiveReasoning,
          codexPath: exec.codexPath,
          budget,
        });
        finalKept = repaired.kept;
        outcome = repaired.outcome;
        evalRepairs = repaired.repairs;
        for (const repair of repaired.repairs) {
          if (repair.outcome === "repaired") {
            reporter.info(`Eval repair rewrote "${repair.patternId}" (round ${repair.rounds}); it now passes the gate.`);
          } else {
            reporter.warn(`Eval repair could not save "${repair.patternId}" (${repair.outcome}); original wording kept.`);
          }
        }
      }
      evalGateReport = outcome?.report;
      if (outcome && options.evalGate === "strict") {
        const partitioned = partitionByEvalGate(finalKept, outcome);
        finalKept = partitioned.survivors;
        finalDropped = [...dropped, ...partitioned.dropped];
        if (partitioned.dropped.length > 0) {
          reporter.warn(
            `Eval gate (strict) dropped ${partitioned.dropped.length} pattern(s) with failed or lower-scoring treatment.`,
          );
          if (finalKept.length > 0) {
            const survivors = new Set(finalKept.map(({ pattern }) => pattern.id));
            const retest = await runStagedEvalGate({
              ...stageEval, kept: finalKept, suite: { ...suite, tasks: suite.tasks.filter((task) => survivors.has(task.patternId ?? task.id)) },
            });
            if (!retest) throw new Error("Strict eval could not verify the revised skill.");
            evalGateReport = { ...outcome.report, survivorRetest: retest.report.results };
            if (retest.loserIds.length > 0) {
              finalDropped.push(...finalKept.map(({ pattern }): DroppedPatternLog => ({
                patternId: pattern.id,
                title: pattern.title,
                stage: "eval_gate",
                reason: "Strict re-evaluation did not approve the revised skill as a whole.",
              })));
              finalKept = [];
            }
          }
        }
      }
    }

    const outSkillDir = resolve(options.out, stage.profile.skillSlug);
    mkdirSync(outSkillDir, { recursive: true });
    const providerName = parseModelId(exec.effectiveModel).provider;

    if (finalKept.length === 0) {
      if (existsSync(join(outSkillDir, "SKILL.md"))) {
        reporter.error("Zero patterns passed verification. Existing skill left unchanged.");
        return 4;
      }
      writeDistillReport({
        outSkillDir,
        providerName,
        profile: stage.profile,
        groundingMode: stage.groundingMode,
        minNovelty: options.minNovelty,
        mined: stage.mined,
        patternsKept: 0,
        noveltyGateSkipped: options.skipNovelty,
        dropped: finalDropped,
        breakageProofSkipped,
        budget,
        skillIndexTokens: 0,
        evalGate: evalGateReport,
        evalRepairs,
        ...(stage.signalBudgets ? { signalBudgets: stage.signalBudgets } : {}),
        ...(stage.gitHistory ? { gitHistory: stage.gitHistory } : {}),
        ...(stage.battleScars ? { battleScars: stage.battleScars } : {}),
        ...(stage.graveyardScannedDepth !== undefined
          ? { graveyardScannedDepth: stage.graveyardScannedDepth }
          : {}),
      });
      reporter.error("Zero patterns passed verification. Wrote distill-report.json.");
      return 4;
    }

    const report = compileAndWriteSkill({
      outSkillDir,
      providerName,
      profile: stage.profile,
      groundingMode: stage.groundingMode,
      options,
      mined: stage.mined,
      kept: finalKept,
      dropped: finalDropped,
      breakageProofSkipped,
      budget,
      evalGate: evalGateReport,
      evalRepairs,
      ...(stage.signalBudgets ? { signalBudgets: stage.signalBudgets } : {}),
      ...(stage.gitHistory ? { gitHistory: stage.gitHistory } : {}),
      ...(stage.battleScars ? { battleScars: stage.battleScars } : {}),
      ...(stage.graveyardScannedDepth !== undefined
        ? { graveyardScannedDepth: stage.graveyardScannedDepth }
        : {}),
    });

    reporter.printReport(report);
    await publishAndDiscuss({
      exec,
      budget,
      skillDir: outSkillDir,
      publish: options.publish,
      publishRepo: options.publishRepo,
      discuss: options.discuss,
      discussTarget: options.discussTarget,
      reporter,
    });
    return 0;
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      reporter.error(err.message);
      return 3;
    }
    if (err instanceof GroundingFailureError) {
      reporter.error(err.message);
      return 5;
    }
    reporter.error(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    ingest?.cleanup();
  }
}

async function main(): Promise<number> {

  if (process.argv[2] === "guard-preview") {
    if (process.argv[3] === "--help") {
      console.log('Usage: distill-anything guard-preview < examples.json');
      return 0;
    }
    if (process.argv.length !== 3) return 2;
    try { return await runGuardPreview(); }
    catch { console.error("[error] Guard preview requires bounded JSON syntax examples."); return 2; }
  }
  if (process.argv[2] === "telemetry") {
    try { return runLocalTelemetry(process.argv.slice(3)); }
    catch { console.error("[error] Local telemetry could not complete. Check arguments and private log permissions."); return 2; }
  }

  let options: CliOptions;
  try {
    options = parseCliArgs(process.argv);
  } catch (err) {
    if (err instanceof CommanderError && err.exitCode === 0) return 0;
    console.error(
      `[error] Invalid arguments: ${
        err instanceof ZodError
          ? err.issues.map((i) => i.message).join("; ")
          : err instanceof Error
            ? err.message
            : String(err)
      }`,
    );
    return 2;
  }

  const reporter = new Reporter(options.json);

  if (options.mode === "config") return handleConfigMode(reporter, options.json);
  if (options.mode === "scan-org") return handleScanOrgMode(options, reporter);
  if (options.mode === "publish") return handlePublishMode(options, reporter);
  if (options.mode === "discuss") return handleDiscussMode(options, reporter);

  const resolved = await resolveExecutionConfig(options, reporter);
  if (!resolved.ok) return resolved.code;

  const budget = new BudgetLedger(options.maxBudget);
  if (options.mode === "merge") return handleMergeMode(options, resolved.exec, budget, reporter);
  return handleDistillMode(options, resolved.exec, budget, reporter);
}

const code = await main();
process.exit(code);
