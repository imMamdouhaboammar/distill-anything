import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../../src/cli/args";
import { executeMcpTool } from "../../src/mcp/server";
import {
  aggregateTelemetry,
  appendTelemetryEvent,
  buildOptimizeProposals,
  optimizeSkill,
  readTelemetryEvents,
  recommendThreshold,
  recordSurfacingEvents,
  type PatternStats,
} from "../../src/telemetry/telemetry";
import { DistillReportSchema, type DistillReport } from "../../src/schemas/report";
import type { TelemetryEvent } from "../../src/schemas/telemetry";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "distill-telemetry-"));
}

function ev(
  type: TelemetryEvent["type"],
  patternId: string,
  skill = "demo-skill",
  ts = "2026-12-12T00:00:00.000Z",
): TelemetryEvent {
  return { type, patternId, skill, ts };
}

function statsFor(overrides: Partial<PatternStats>): PatternStats {
  return {
    patternId: "p1",
    skill: "demo-skill",
    surfaced: 0,
    applied: 0,
    ignored: 0,
    outcomes: 0,
    applicationRate: null,
    overrideRate: null,
    ...overrides,
  };
}

function fakeReport(audits: Array<{ patternId: string; noveltyScore: number; tier?: "full" | "micro" | "latent" }>): DistillReport {
  return DistillReportSchema.parse({
    version: "1.0",
    profile: {
      repoName: "demo",
      source: "local",
      skillSlug: "demo-skill",
      primaryLanguage: "TypeScript",
      languages: [{ language: "TypeScript", fileCount: 10, loc: 1000, sharePercent: 100 }],
      commitSha: null,
      worktreeStatus: "clean",
      subpath: ".",
      analyzedAt: "2026-12-12T00:00:00.000Z",
      totalFilesScanned: 10,
      skippedOversizedFiles: [],
      maturity: {
        classification: "production",
        hasCiWorkflows: true,
        hasBenchmarks: false,
        hasStrictTyping: true,
        testToSourceRatio: 0.5,
        experimentalMarkersPerKloc: 0,
      },
    },
    outputPath: "/tmp/demo-skill",
    minNovelty: 3,
    totalCandidatesExtracted: audits.length,
    groundingFailures: 0,
    patternsKept: audits.length,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0,
    skillIndexTokens: 100,
    keptNoveltyAudits: audits.map((a) => ({
      patternId: a.patternId,
      audit: {
        noveltyScore: a.noveltyScore,
        transferabilityScore: 4,
        antiTriggerQuality: "adequate" as const,
        verdict: "keep" as const,
        reasoning: "fixture reasoning long enough to satisfy the schema minimum",
        ...(a.tier ? { escalation: { tier: a.tier, constraintsUsed: true, probeStage: "hint" as const } } : {}),
      },
    })),
    transferableRules: audits.map((a) => ({ patternId: a.patternId, rule: `rule for ${a.patternId}` })),
  });
}

describe("telemetry store", () => {
  test("append/read round-trips events and skips malformed lines", () => {
    const path = join(tempDir(), "nested", "telemetry.jsonl");
    appendTelemetryEvent(path, ev("pattern_surfaced", "p1"));
    appendTelemetryEvent(path, ev("pattern_applied", "p1"));
    writeFileSync(path, `${readFileSync(path, "utf8")}not json\n{"type":"bogus"}\n`);
    const { events, malformedLines } = readTelemetryEvents(path);
    expect(events).toHaveLength(2);
    expect(events[0]?.type).toBe("pattern_surfaced");
    expect(events[1]?.type).toBe("pattern_applied");
    expect(malformedLines).toBe(2);
  });

  test("missing telemetry file reads as empty", () => {
    const { events, malformedLines } = readTelemetryEvents(join(tempDir(), "absent.jsonl"));
    expect(events).toEqual([]);
    expect(malformedLines).toBe(0);
  });

  test("recordSurfacingEvents appends one surfaced event per kept pattern", () => {
    const path = join(tempDir(), "telemetry.jsonl");
    recordSurfacingEvents(path, "demo-skill", ["p1", "p2"]);
    const { events } = readTelemetryEvents(path);
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.type === "pattern_surfaced" && e.skill === "demo-skill")).toBe(true);
  });
});

describe("telemetry aggregation", () => {
  test("computes counts and rates per pattern and per skill", () => {
    const events: TelemetryEvent[] = [
      ev("pattern_surfaced", "p1"),
      ev("pattern_surfaced", "p1"),
      ev("pattern_surfaced", "p1"),
      ev("pattern_applied", "p1"),
      ev("pattern_ignored", "p1"),
      ev("pattern_ignored", "p1"),
      ev("pattern_surfaced", "p2"),
    ];
    const agg = aggregateTelemetry(events);
    const p1 = agg.patterns.find((p) => p.patternId === "p1");
    const p2 = agg.patterns.find((p) => p.patternId === "p2");
    expect(p1?.surfaced).toBe(3);
    expect(p1?.applied).toBe(1);
    expect(p1?.ignored).toBe(2);
    expect(p1?.outcomes).toBe(3);
    expect(p1?.applicationRate).toBeCloseTo(1 / 3);
    expect(p1?.overrideRate).toBeCloseTo(2 / 3);
    expect(p2?.applicationRate).toBeNull();
    expect(agg.skills).toHaveLength(1);
    expect(agg.skills[0]?.surfaced).toBe(4);
    expect(agg.skills[0]?.outcomes).toBe(3);
    expect(agg.totalOutcomes).toBe(3);
  });
});

describe("optimize proposals", () => {
  test("proposes pruning patterns with high override rates", () => {
    const stats = [statsFor({ surfaced: 30, applied: 2, ignored: 18, outcomes: 20, applicationRate: 0.1, overrideRate: 0.9 })];
    const proposals = buildOptimizeProposals(stats);
    expect(proposals.some((p) => p.kind === "prune_candidate" && p.patternId === "p1")).toBe(true);
  });

  test("proposes tightening anti-triggers for often-surfaced rarely-applied patterns", () => {
    // Loaded 40 times, applied once, few recorded outcomes: not a prune case
    // (override evidence is thin), but the trigger is clearly too broad.
    const stats = [statsFor({ patternId: "p9", surfaced: 40, applied: 1, ignored: 2, outcomes: 3, applicationRate: 1 / 3, overrideRate: 2 / 3 })];
    const proposals = buildOptimizeProposals(stats);
    expect(proposals.some((p) => p.kind === "tighten_anti_triggers" && p.patternId === "p9")).toBe(true);
    expect(proposals.some((p) => p.kind === "prune_candidate")).toBe(false);
  });

  test("flags report patterns that never surfaced", () => {
    const report = fakeReport([{ patternId: "p1", noveltyScore: 4 }, { patternId: "ghost", noveltyScore: 5 }]);
    const stats = [statsFor({ surfaced: 5, applied: 4, ignored: 1, outcomes: 5, applicationRate: 0.8, overrideRate: 0.2 })];
    const proposals = buildOptimizeProposals(stats, report);
    expect(proposals.some((p) => p.kind === "never_loaded" && p.patternId === "ghost")).toBe(true);
    expect(proposals.some((p) => p.patternId === "p1")).toBe(false);
  });

  test("small samples produce no proposals", () => {
    const stats = [statsFor({ surfaced: 3, applied: 0, ignored: 3, outcomes: 3, applicationRate: 0, overrideRate: 1 })];
    expect(buildOptimizeProposals(stats)).toEqual([]);
  });
});

describe("threshold recommendation (advisory only)", () => {
  test("insufficient data below the minimum sample", () => {
    const report = fakeReport([{ patternId: "p1", noveltyScore: 3 }]);
    const stats = [statsFor({ applied: 1, ignored: 4, outcomes: 5, applicationRate: 0.2, overrideRate: 0.8 })];
    const rec = recommendThreshold(stats, report);
    expect(rec.verdict).toBe("insufficient_data");
    expect(rec.message).toContain("insufficient data");
  });

  test("suggests raising minNovelty when threshold-level patterns rarely apply", () => {
    const report = fakeReport([
      { patternId: "low", noveltyScore: 3 },
      { patternId: "high", noveltyScore: 5 },
    ]);
    const stats = [
      statsFor({ patternId: "low", applied: 2, ignored: 15, outcomes: 17, applicationRate: 2 / 17, overrideRate: 15 / 17 }),
      statsFor({ patternId: "high", applied: 11, ignored: 7, outcomes: 18, applicationRate: 11 / 18, overrideRate: 7 / 18 }),
    ];
    const rec = recommendThreshold(stats, report);
    expect(rec.verdict).toBe("consider_raising");
    expect(rec.message).toContain("minNovelty");
    expect(rec.atThreshold.outcomes).toBe(17);
    expect(rec.aboveThreshold.outcomes).toBe(18);
  });

  test("no change suggested when threshold-level patterns apply as well as higher ones", () => {
    const report = fakeReport([
      { patternId: "low", noveltyScore: 3 },
      { patternId: "high", noveltyScore: 4 },
    ]);
    const stats = [
      statsFor({ patternId: "low", applied: 12, ignored: 8, outcomes: 20, applicationRate: 0.6, overrideRate: 0.4 }),
      statsFor({ patternId: "high", applied: 10, ignored: 10, outcomes: 20, applicationRate: 0.5, overrideRate: 0.5 }),
    ];
    const rec = recommendThreshold(stats, report);
    expect(rec.verdict).toBe("no_change");
  });

  test("every recommendation carries the attribution caveat", () => {
    const report = fakeReport([{ patternId: "p1", noveltyScore: 3 }]);
    const rec = recommendThreshold([], report);
    expect(rec.caveat).toContain("does not prove");
  });
});

describe("optimizeSkill", () => {
  test("no-telemetry skill is a no-op", () => {
    const dir = tempDir();
    const result = optimizeSkill(dir, join(dir, "absent.jsonl"));
    expect(result.events).toBe(0);
    expect(result.proposals).toEqual([]);
    expect(result.note).toContain("no telemetry");
  });

  test("optimize never writes config or skill files", () => {
    const dir = tempDir();
    const report = fakeReport([{ patternId: "p1", noveltyScore: 3 }]);
    writeFileSync(join(dir, "distill-report.json"), JSON.stringify(report));
    writeFileSync(join(dir, "SKILL.md"), "# demo\n");
    const telemetryPath = join(dir, "telemetry.jsonl");
    for (let i = 0; i < 20; i++) appendTelemetryEvent(telemetryPath, ev("pattern_ignored", "p1"));
    const before = readdirSync(dir).sort();
    const reportBefore = readFileSync(join(dir, "distill-report.json"), "utf8");
    const telemetryBefore = readFileSync(telemetryPath, "utf8");
    const result = optimizeSkill(dir, telemetryPath);
    expect(result.proposals.some((p) => p.kind === "prune_candidate")).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(readFileSync(join(dir, "distill-report.json"), "utf8")).toBe(reportBefore);
    expect(readFileSync(telemetryPath, "utf8")).toBe(telemetryBefore);
  });
});

describe("MCP telemetry tools", () => {
  test("record_pattern_outcome appends an outcome event", async () => {
    const telemetryPath = join(tempDir(), "telemetry.jsonl");
    const res = await executeMcpTool("record_pattern_outcome", {
      skill: "demo-skill",
      patternId: "p1",
      outcome: "applied",
      telemetryPath,
    });
    expect(res.isError).toBeUndefined();
    const { events } = readTelemetryEvents(telemetryPath);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("pattern_applied");
  });

  test("record_pattern_outcome rejects unknown outcomes", async () => {
    const res = await executeMcpTool("record_pattern_outcome", {
      skill: "demo-skill",
      patternId: "p1",
      outcome: "maybe",
      telemetryPath: join(tempDir(), "telemetry.jsonl"),
    });
    expect(res.isError).toBe(true);
  });

  test("pattern_stats aggregates recorded outcomes", async () => {
    const telemetryPath = join(tempDir(), "telemetry.jsonl");
    appendTelemetryEvent(telemetryPath, ev("pattern_applied", "p1"));
    appendTelemetryEvent(telemetryPath, ev("pattern_ignored", "p1"));
    const res = await executeMcpTool("pattern_stats", { telemetryPath });
    expect(res.isError).toBeUndefined();
    const payload = JSON.parse(res.content[0]?.text ?? "{}") as { totalOutcomes?: number };
    expect(payload.totalOutcomes).toBe(2);
  });
});

describe("CLI surface", () => {
  test("optimize subcommand parses", () => {
    const opts = parseCliArgs(["bun", "distill-anything", "optimize", "/tmp/skill", "--json"]);
    expect(opts.mode).toBe("optimize");
    if (opts.mode === "optimize") expect(opts.skillDir).toBe("/tmp/skill");
  });

  test("--telemetry flag parses on repo mode", () => {
    const opts = parseCliArgs(["bun", "distill-anything", "https://github.com/a/b", "--telemetry"]);
    expect(opts.mode).toBe("repo");
    if (opts.mode === "repo") expect(opts.telemetry).toBe(true);
  });

  test("telemetry defaults off", () => {
    const opts = parseCliArgs(["bun", "distill-anything", "https://github.com/a/b"]);
    if (opts.mode === "repo") expect(opts.telemetry).toBe(false);
    expect(existsSync(join(tempDir(), "nothing"))).toBe(false);
  });
});
