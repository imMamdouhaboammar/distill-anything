import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { buildDistillArgs, inspectActionOutput } from "../../src/action/runner";

test("action enforces artifact-only invocation and rejects out-of-workspace packages", () => {
  expect(buildDistillArgs({}, "/tmp/result")).toEqual([".", "--out", "/tmp/result", "--max-budget", "2", "--no-publish"]);
  expect(() => buildDistillArgs({ DISTILL_SUBPATH: "../other" }, "/tmp/result")).toThrow("contained");
  const manifest = parse(readFileSync(new URL("../../action.yml", import.meta.url), "utf8"));
  expect(manifest.runs.steps[0].run).toContain("schedule|workflow_dispatch");
  expect(manifest.inputs).not.toHaveProperty("github-token");
});

test("action ignores report-supplied paths and rejects stale or mixed output", () => {
  const output = mkdtempSync(join(tmpdir(), "distill-action-test-"));
  try {
    const skill = join(output, "demo");
    mkdirSync(skill);
    const reportPath = join(skill, "distill-report.json");
    writeFileSync(reportPath, JSON.stringify({ outputPath: "/unrelated", patternsKept: 2 }));
    expect(inspectActionOutput(output)).toEqual({ reportPath, patternsKept: 2 });
    mkdirSync(join(output, "other"));
    expect(() => inspectActionOutput(output)).toThrow("exactly one");
  } finally { rmSync(output, { recursive: true, force: true }); }
});
