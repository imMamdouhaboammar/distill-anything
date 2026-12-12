import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DistillReportSchema, type DistillReport } from "../schemas/report";
import { TelemetryEventSchema, type TelemetryEvent } from "../schemas/telemetry";

/**
 * Pattern telemetry + advisory optimization.
 *
 * Everything here is read-only with respect to skills and configuration:
 * proposals and threshold recommendations are text for a human to act on.
 * Nothing in this module writes config, edits a skill, or changes a gate.
 * An override does not prove a pattern wrong — outcomes are weak signals
 * (task mix, harness behavior, and recorder diligence all confound them),
 * so every recommendation carries sample sizes and that caveat.
 */

export const ATTRIBUTION_CAVEAT =
  "Attribution caveat: an override does not prove the pattern wrong. Outcomes are confounded by task mix, harness behavior, and recorder diligence; treat proposals as advisory and review before acting.";

/** Minimum recorded outcomes before any threshold recommendation is offered. */
export const MIN_OUTCOMES_FOR_RECOMMENDATION = 30;
/** Minimum outcomes per score bucket for the bucket comparison. */
export const MIN_BUCKET_OUTCOMES = 15;
/** Minimum outcomes before a prune proposal is offered. */
export const MIN_OUTCOMES_FOR_PRUNE = 10;
/** Override rate at/above which a pattern becomes a prune candidate. */
export const PRUNE_OVERRIDE_RATE = 0.6;
/** Surfacings at/above which a rarely-applied pattern suggests broad triggers. */
export const TIGHTEN_MIN_SURFACED = 20;
/** Applied-per-surfacing below which triggers look too broad. */
export const TIGHTEN_MAX_APPLIED_PER_SURFACED = 0.15;

/**
 * Default telemetry location: ~/.distill-anything/telemetry.jsonl.
 * Home-scoped on purpose — skills get published and shared, usage data is
 * personal and stays out of skill directories. Override with the
 * DISTILL_TELEMETRY_PATH environment variable or an explicit path argument.
 */
export function defaultTelemetryPath(): string {
  const override = process.env.DISTILL_TELEMETRY_PATH;
  if (override && override.length > 0) return override;
  return join(homedir(), ".distill-anything", "telemetry.jsonl");
}

export function appendTelemetryEvent(path: string, event: TelemetryEvent): void {
  const validated = TelemetryEventSchema.parse(event);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(validated)}\n`);
}

export function readTelemetryEvents(path: string): { events: TelemetryEvent[]; malformedLines: number } {
  if (!existsSync(path)) return { events: [], malformedLines: 0 };
  const events: TelemetryEvent[] = [];
  let malformedLines = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      events.push(TelemetryEventSchema.parse(JSON.parse(line)));
    } catch {
      malformedLines += 1;
    }
  }
  return { events, malformedLines };
}

/** Append one pattern_surfaced event per kept pattern (opt-in via --telemetry). */
export function recordSurfacingEvents(path: string, skill: string, patternIds: string[]): void {
  const ts = new Date().toISOString();
  for (const patternId of patternIds) {
    appendTelemetryEvent(path, { type: "pattern_surfaced", patternId, skill, ts });
  }
}

export interface PatternStats {
  patternId: string;
  skill: string;
  surfaced: number;
  applied: number;
  ignored: number;
  outcomes: number;
  /** applied / outcomes; null when no outcomes recorded. */
  applicationRate: number | null;
  /** ignored / outcomes; null when no outcomes recorded. */
  overrideRate: number | null;
}

export interface SkillStats {
  skill: string;
  surfaced: number;
  applied: number;
  ignored: number;
  outcomes: number;
  applicationRate: number | null;
  overrideRate: number | null;
}

export interface TelemetryAggregate {
  patterns: PatternStats[];
  skills: SkillStats[];
  totalEvents: number;
  totalOutcomes: number;
}

function rate(numerator: number, outcomes: number): number | null {
  return outcomes > 0 ? numerator / outcomes : null;
}

export function aggregateTelemetry(events: TelemetryEvent[]): TelemetryAggregate {
  const byPattern = new Map<string, PatternStats>();
  for (const event of events) {
    const key = `${event.skill}\u0000${event.patternId}`;
    let stats = byPattern.get(key);
    if (!stats) {
      stats = {
        patternId: event.patternId,
        skill: event.skill,
        surfaced: 0,
        applied: 0,
        ignored: 0,
        outcomes: 0,
        applicationRate: null,
        overrideRate: null,
      };
      byPattern.set(key, stats);
    }
    if (event.type === "pattern_surfaced") stats.surfaced += 1;
    else if (event.type === "pattern_applied") stats.applied += 1;
    else stats.ignored += 1;
  }
  const patterns = [...byPattern.values()];
  for (const stats of patterns) {
    stats.outcomes = stats.applied + stats.ignored;
    stats.applicationRate = rate(stats.applied, stats.outcomes);
    stats.overrideRate = rate(stats.ignored, stats.outcomes);
  }
  patterns.sort((a, b) => a.skill.localeCompare(b.skill) || a.patternId.localeCompare(b.patternId));

  const bySkill = new Map<string, SkillStats>();
  for (const stats of patterns) {
    let skill = bySkill.get(stats.skill);
    if (!skill) {
      skill = { skill: stats.skill, surfaced: 0, applied: 0, ignored: 0, outcomes: 0, applicationRate: null, overrideRate: null };
      bySkill.set(stats.skill, skill);
    }
    skill.surfaced += stats.surfaced;
    skill.applied += stats.applied;
    skill.ignored += stats.ignored;
  }
  const skills = [...bySkill.values()];
  for (const skill of skills) {
    skill.outcomes = skill.applied + skill.ignored;
    skill.applicationRate = rate(skill.applied, skill.outcomes);
    skill.overrideRate = rate(skill.ignored, skill.outcomes);
  }
  skills.sort((a, b) => a.skill.localeCompare(b.skill));

  return {
    patterns,
    skills,
    totalEvents: events.length,
    totalOutcomes: patterns.reduce((sum, p) => sum + p.outcomes, 0),
  };
}

export type ProposalKind = "prune_candidate" | "tighten_anti_triggers" | "never_loaded";

export interface OptimizeProposal {
  kind: ProposalKind;
  patternId: string;
  skill: string;
  rationale: string;
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function buildOptimizeProposals(stats: PatternStats[], report?: DistillReport): OptimizeProposal[] {
  const proposals: OptimizeProposal[] = [];
  for (const s of stats) {
    if (s.outcomes >= MIN_OUTCOMES_FOR_PRUNE && s.overrideRate !== null && s.overrideRate >= PRUNE_OVERRIDE_RATE) {
      proposals.push({
        kind: "prune_candidate",
        patternId: s.patternId,
        skill: s.skill,
        rationale: `overridden in ${s.ignored}/${s.outcomes} recorded outcomes (${pct(s.overrideRate)}); consider pruning or rewriting`,
      });
    } else if (
      s.surfaced >= TIGHTEN_MIN_SURFACED &&
      s.applied / s.surfaced < TIGHTEN_MAX_APPLIED_PER_SURFACED
    ) {
      proposals.push({
        kind: "tighten_anti_triggers",
        patternId: s.patternId,
        skill: s.skill,
        rationale: `surfaced ${s.surfaced} times but applied only ${s.applied}; triggers look too broad — consider tightening anti-triggers`,
      });
    }
  }
  if (report) {
    const surfacedIds = new Set(stats.filter((s) => s.surfaced > 0).map((s) => s.patternId));
    const keptIds = new Set<string>();
    for (const audit of report.keptNoveltyAudits ?? []) keptIds.add(audit.patternId);
    for (const rule of report.transferableRules ?? []) keptIds.add(rule.patternId);
    for (const patternId of [...keptIds].sort()) {
      if (!surfacedIds.has(patternId)) {
        proposals.push({
          kind: "never_loaded",
          patternId,
          skill: report.profile.skillSlug,
          rationale: "kept by the distill run but never recorded as surfaced; check trigger wording or whether the skill is being loaded at all",
        });
      }
    }
  }
  return proposals;
}

export interface ScoreBucket {
  outcomes: number;
  applied: number;
  applicationRate: number | null;
}

export type ThresholdVerdict = "insufficient_data" | "consider_raising" | "no_change" | "inconclusive";

export interface ThresholdRecommendation {
  verdict: ThresholdVerdict;
  message: string;
  caveat: string;
  minNovelty: number;
  atThreshold: ScoreBucket;
  aboveThreshold: ScoreBucket;
  /** Application rate per escalation tier, when tiers are recorded. */
  tiers: Record<string, ScoreBucket>;
}

/**
 * Advisory-only correlation of recorded outcomes with novelty scores from a
 * distill report. This NEVER writes configuration or changes defaults; a
 * human decides whether to act.
 */
export function recommendThreshold(stats: PatternStats[], report: DistillReport): ThresholdRecommendation {
  const minNovelty = report.minNovelty ?? 3;
  const scoreByPattern = new Map<string, number>();
  const tierByPattern = new Map<string, string>();
  for (const audit of report.keptNoveltyAudits ?? []) {
    scoreByPattern.set(audit.patternId, audit.audit.noveltyScore);
    if (audit.audit.escalation) tierByPattern.set(audit.patternId, audit.audit.escalation.tier);
  }

  const bucket = (): ScoreBucket => ({ outcomes: 0, applied: 0, applicationRate: null });
  const atThreshold = bucket();
  const aboveThreshold = bucket();
  const tiers: Record<string, ScoreBucket> = {};
  let joinedOutcomes = 0;
  for (const s of stats) {
    const score = scoreByPattern.get(s.patternId);
    if (score === undefined || s.outcomes === 0) continue;
    joinedOutcomes += s.outcomes;
    const target = score <= minNovelty ? atThreshold : aboveThreshold;
    target.outcomes += s.outcomes;
    target.applied += s.applied;
    const tier = tierByPattern.get(s.patternId);
    if (tier) {
      const tierBucket = tiers[tier] ?? bucket();
      tierBucket.outcomes += s.outcomes;
      tierBucket.applied += s.applied;
      tiers[tier] = tierBucket;
    }
  }
  for (const b of [atThreshold, aboveThreshold, ...Object.values(tiers)]) {
    b.applicationRate = rate(b.applied, b.outcomes);
  }

  const base = { caveat: ATTRIBUTION_CAVEAT, minNovelty, atThreshold, aboveThreshold, tiers };
  if (
    joinedOutcomes < MIN_OUTCOMES_FOR_RECOMMENDATION ||
    atThreshold.outcomes < MIN_BUCKET_OUTCOMES ||
    aboveThreshold.outcomes < MIN_BUCKET_OUTCOMES
  ) {
    return {
      ...base,
      verdict: "insufficient_data",
      message: `insufficient data for a threshold recommendation: ${joinedOutcomes} outcomes joined to novelty scores (need >= ${MIN_OUTCOMES_FOR_RECOMMENDATION} total and >= ${MIN_BUCKET_OUTCOMES} per bucket; at-threshold n=${atThreshold.outcomes}, above-threshold n=${aboveThreshold.outcomes})`,
    };
  }

  const atRate = atThreshold.applicationRate ?? 0;
  const aboveRate = aboveThreshold.applicationRate ?? 0;
  if (atRate < 0.5 * aboveRate && aboveRate >= 0.4) {
    return {
      ...base,
      verdict: "consider_raising",
      message: `patterns scoring ${minNovelty} applied at ${pct(atRate)} (n=${atThreshold.outcomes}) vs ${pct(aboveRate)} for scores above ${minNovelty} (n=${aboveThreshold.outcomes}) — consider raising minNovelty to ${minNovelty + 1} for future distill runs`,
    };
  }
  if (atRate >= aboveRate) {
    return {
      ...base,
      verdict: "no_change",
      message: `patterns scoring ${minNovelty} applied at ${pct(atRate)} (n=${atThreshold.outcomes}), at least as well as higher scores (${pct(aboveRate)}, n=${aboveThreshold.outcomes}) — no threshold change suggested`,
    };
  }
  return {
    ...base,
    verdict: "inconclusive",
    message: `patterns scoring ${minNovelty} applied at ${pct(atRate)} (n=${atThreshold.outcomes}) vs ${pct(aboveRate)} above (n=${aboveThreshold.outcomes}) — gap is not decisive; collect more outcomes before changing minNovelty`,
  };
}

export interface OptimizeResult {
  skillDir: string;
  telemetryPath: string;
  events: number;
  malformedLines: number;
  aggregate: TelemetryAggregate;
  proposals: OptimizeProposal[];
  recommendation: ThresholdRecommendation | null;
  caveat: string;
  note?: string;
}

/**
 * Read-only optimization analysis for one skill directory. Reads the skill's
 * distill-report.json when present (for never-loaded flags and the threshold
 * correlation) and the local telemetry file. Writes nothing.
 */
export function optimizeSkill(skillDir: string, telemetryPath: string = defaultTelemetryPath()): OptimizeResult {
  const { events, malformedLines } = readTelemetryEvents(telemetryPath);
  const aggregate = aggregateTelemetry(events);

  let report: DistillReport | undefined;
  const reportPath = join(skillDir, "distill-report.json");
  if (existsSync(reportPath)) {
    try {
      report = DistillReportSchema.parse(JSON.parse(readFileSync(reportPath, "utf8")));
    } catch {
      report = undefined;
    }
  }

  const skillSlug = report?.profile.skillSlug;
  const scopedStats = skillSlug ? aggregate.patterns.filter((p) => p.skill === skillSlug) : aggregate.patterns;
  const proposals = buildOptimizeProposals(scopedStats, report);
  const recommendation = report ? recommendThreshold(scopedStats, report) : null;

  const result: OptimizeResult = {
    skillDir,
    telemetryPath,
    events: events.length,
    malformedLines,
    aggregate,
    proposals,
    recommendation,
    caveat: ATTRIBUTION_CAVEAT,
  };
  if (events.length === 0) {
    result.note = "no telemetry recorded for this skill yet; nothing to optimize (record outcomes via the record_pattern_outcome MCP tool or distill with --telemetry)";
  }
  return result;
}
