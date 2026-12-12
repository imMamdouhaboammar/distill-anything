import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  buildDistillArgs,
  exitDisposition,
  findReportPath,
  outputsFromReport,
  parseActionInputs,
} from "../../src/action/runner";

const repoRoot = join(import.meta.dir, "..", "..");

function reportText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: "1.0",
    outputPath: "/work/.claude/skills/demo",
    patternsKept: 2,
    patternsDropped: [{ patternId: "p1" }],
    ...overrides,
  });
}

describe("parseActionInputs", () => {
  it("applies action defaults when env is empty", () => {
    const inputs = parseActionInputs({});
    expect(inputs.target).toBe(".");
    expect(inputs.outputDir).toBe(".claude/skills");
    expect(inputs.mode).toBe("fresh");
    expect(inputs.deep).toBe(false);
    expect(inputs.publish).toBe(false);
    expect(inputs.extraArgs).toEqual([]);
  });

  it("parses booleans case-insensitively and trims strings", () => {
    const inputs = parseActionInputs({
      DISTILL_DEEP: "TRUE",
      DISTILL_CLUSTERED: " true ",
      DISTILL_THOROUGH_NOVELTY: "false",
      DISTILL_MODEL: " codex:gpt-x ",
      DISTILL_MODE: "update",
    });
    expect(inputs.deep).toBe(true);
    expect(inputs.clustered).toBe(true);
    expect(inputs.thoroughNovelty).toBe(false);
    expect(inputs.model).toBe("codex:gpt-x");
    expect(inputs.mode).toBe("update");
  });

  it("splits extra args on whitespace", () => {
    const inputs = parseActionInputs({ DISTILL_EXTRA_ARGS: "--max-files 80  --git-depth 300" });
    expect(inputs.extraArgs).toEqual(["--max-files", "80", "--git-depth", "300"]);
  });

  it("rejects an unknown mode", () => {
    expect(() => parseActionInputs({ DISTILL_MODE: "sideways" })).toThrow(/mode/i);
  });
});

describe("buildDistillArgs", () => {
  it("builds the minimal fresh argv with publish disabled", () => {
    const args = buildDistillArgs(parseActionInputs({}));
    expect(args).toEqual([".", "--out", ".claude/skills", "--no-publish"]);
  });

  it("maps depth, model, and budget inputs to CLI flags", () => {
    const args = buildDistillArgs(
      parseActionInputs({
        DISTILL_TARGET: "https://github.com/example/engine",
        DISTILL_OUTPUT_DIR: "skills-out",
        DISTILL_NAME: "engine",
        DISTILL_SUBPATH: "packages/core",
        DISTILL_DEEP: "true",
        DISTILL_CLUSTERED: "true",
        DISTILL_THOROUGH_NOVELTY: "true",
        DISTILL_MAX_BUDGET: "25",
        DISTILL_MODEL: "codex:gpt-x",
        DISTILL_JUDGE_MODEL: "codex:gpt-y",
        DISTILL_REASONING: "high",
        DISTILL_JUDGE_REASONING: "high",
        DISTILL_MIN_NOVELTY: "4",
      }),
    );
    expect(args).toEqual([
      "https://github.com/example/engine",
      "--out",
      "skills-out",
      "--name",
      "engine",
      "--subpath",
      "packages/core",
      "--deep",
      "--clustered",
      "--thorough-novelty",
      "--max-budget",
      "25",
      "--model",
      "codex:gpt-x",
      "--judge-model",
      "codex:gpt-y",
      "--reasoning",
      "high",
      "--judge-reasoning",
      "high",
      "--min-novelty",
      "4",
      "--no-publish",
    ]);
  });

  it("maps update mode and publish passthrough", () => {
    const args = buildDistillArgs(
      parseActionInputs({
        DISTILL_MODE: "update",
        DISTILL_PUBLISH: "true",
        DISTILL_PUBLISH_REPO: "example/awesome-distilled-skills",
        DISTILL_EXTRA_ARGS: "--max-commits 40",
      }),
    );
    expect(args).toContain("--update");
    expect(args).toContain("--publish");
    expect(args).toContain("--publish-repo");
    expect(args).toContain("example/awesome-distilled-skills");
    expect(args.slice(-2)).toEqual(["--max-commits", "40"]);
    expect(args).not.toContain("--no-publish");
  });

  it("rejects deep or clustered combined with update mode", () => {
    expect(() =>
      buildDistillArgs(parseActionInputs({ DISTILL_MODE: "update", DISTILL_DEEP: "true" })),
    ).toThrow(/update/i);
    expect(() =>
      buildDistillArgs(parseActionInputs({ DISTILL_MODE: "update", DISTILL_CLUSTERED: "true" })),
    ).toThrow(/update/i);
  });
});

describe("outputsFromReport", () => {
  it("derives outputs from a kept-patterns report", () => {
    const outputs = outputsFromReport(reportText(), "/work/.claude/skills/demo/distill-report.json");
    expect(outputs.patternsKept).toBe(2);
    expect(outputs.patternsDropped).toBe(1);
    expect(outputs.skillPath).toBe("/work/.claude/skills/demo");
    expect(outputs.reportPath).toBe("/work/.claude/skills/demo/distill-report.json");
    expect(outputs.changed).toBe(true);
    expect(outputs.summary).toContain("2");
  });

  it("reports changed=false when zero patterns were kept", () => {
    const outputs = outputsFromReport(
      reportText({ patternsKept: 0, patternsDropped: [{}, {}, {}] }),
      "/r/distill-report.json",
    );
    expect(outputs.patternsKept).toBe(0);
    expect(outputs.patternsDropped).toBe(3);
    expect(outputs.changed).toBe(false);
  });

  it("throws on malformed or incomplete reports", () => {
    expect(() => outputsFromReport("not json", "/r/distill-report.json")).toThrow();
    expect(() => outputsFromReport(JSON.stringify({ patternsKept: 1 }), "/r/distill-report.json")).toThrow();
    expect(() =>
      outputsFromReport(JSON.stringify({ outputPath: "/x" }), "/r/distill-report.json"),
    ).toThrow();
  });
});

describe("findReportPath", () => {
  it("finds distill-report.json one level under the output dir", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-action-"));
    const skillDir = join(base, "demo");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "distill-report.json"), reportText());
    expect(findReportPath(base)).toBe(join(skillDir, "distill-report.json"));
  });

  it("returns undefined when no report exists", () => {
    const base = mkdtempSync(join(tmpdir(), "distill-action-"));
    expect(findReportPath(base)).toBeUndefined();
    expect(findReportPath(join(base, "missing"))).toBeUndefined();
  });
});

describe("exitDisposition", () => {
  it("treats exit 0 with a report as success", () => {
    expect(exitDisposition(0, true, false).ok).toBe(true);
  });

  it("treats exit 4 (zero patterns) with a report as success by default", () => {
    expect(exitDisposition(4, true, false).ok).toBe(true);
    expect(exitDisposition(4, true, true).ok).toBe(false);
  });

  it("fails when the report is missing or the exit code is an error", () => {
    expect(exitDisposition(0, false, false).ok).toBe(false);
    expect(exitDisposition(4, false, false).ok).toBe(false);
    expect(exitDisposition(1, true, false).ok).toBe(false);
    expect(exitDisposition(3, true, false).ok).toBe(false);
  });
});

describe("action.yml", () => {
  const action = parseYaml(readFileSync(join(repoRoot, "action.yml"), "utf8")) as Record<string, unknown>;

  it("is a composite action with marketplace metadata", () => {
    expect(typeof action.name).toBe("string");
    expect(typeof action.description).toBe("string");
    const branding = action.branding as Record<string, unknown>;
    expect(typeof branding.icon).toBe("string");
    expect(typeof branding.color).toBe("string");
    const runs = action.runs as Record<string, unknown>;
    expect(runs.using).toBe("composite");
  });

  it("declares the documented inputs and outputs", () => {
    const inputs = action.inputs as Record<string, unknown>;
    for (const key of [
      "target",
      "output-dir",
      "name",
      "subpath",
      "mode",
      "deep",
      "clustered",
      "thorough-novelty",
      "max-budget",
      "model",
      "judge-model",
      "reasoning",
      "judge-reasoning",
      "min-novelty",
      "publish",
      "publish-repo",
      "extra-args",
      "fail-on-zero-patterns",
      "open-pr",
      "github-token",
      "openai-api-key",
      "install-codex",
    ]) {
      expect(inputs[key], `input ${key}`).toBeDefined();
    }
    const outputs = action.outputs as Record<string, unknown>;
    expect(Object.keys(outputs).sort()).toEqual(
      ["changed", "patterns-dropped", "patterns-kept", "report-path", "skill-path", "summary"].sort(),
    );
  });

  it("wires inputs through env to the runner script and uploads artifacts", () => {
    const runs = action.runs as { steps: Array<Record<string, unknown>> };
    const stepText = JSON.stringify(runs.steps);
    expect(stepText).toContain("oven-sh/setup-bun");
    expect(stepText).toContain("scripts/action-run.ts");
    expect(stepText).toContain("actions/upload-artifact");
    expect(stepText).not.toContain(".github/workflows");
    const runStep = runs.steps.find((step) => JSON.stringify(step).includes("scripts/action-run.ts"));
    const env = runStep?.env as Record<string, string>;
    expect(env.DISTILL_TARGET).toContain("inputs.target");
    expect(env.DISTILL_DEEP).toContain("inputs.deep");
    expect(env.DISTILL_MODE).toContain("inputs.mode");
  });
});
