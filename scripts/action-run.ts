import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildDistillArgs, inspectActionOutput } from "../src/action/runner";
import { inspectPublishArtifact } from "../src/stages/publish/publisher";
import { screenOutbound } from "../src/stages/publish/screen-outbound";
import { BudgetLedger } from "../src/core/budget";

const env = process.env;
const required = (name: string): string => {
  const value = env[name];
  if (!value || /[\r\n]/.test(value)) throw new Error(`Missing or invalid ${name}.`);
  return value;
};
const output = mkdtempSync(join(realpathSync(required("RUNNER_TEMP")), "distill-action-"));
let screenedOutput: string | undefined;
try {
  const args = buildDistillArgs(env, output);
  const result = spawnSync("bun", ["run", join(required("ACTION_ROOT"), "bin/distill-anything.ts"), ...args], {
    cwd: realpathSync(required("GITHUB_WORKSPACE")),
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error(`Distillation did not produce a publishable artifact (exit ${result.status ?? "unknown"}).`);
  const report = inspectActionOutput(output);
  const snapshot = inspectPublishArtifact(join(report.reportPath, ".."));
  await screenOutbound(snapshot.files, { modelId: "codex:default", budget: new BudgetLedger(0.50) });
  screenedOutput = mkdtempSync(join(realpathSync(required("RUNNER_TEMP")), "distill-screened-"));
  for (const file of snapshot.files) {
    const path = join(screenedOutput, snapshot.report.profile.skillSlug, file.relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content, { flag: "wx" });
  }
  appendFileSync(required("GITHUB_OUTPUT"), `artifact-path=${screenedOutput}\npatterns-kept=${report.patternsKept}\n`);
} catch (err) {
  if (screenedOutput) rmSync(screenedOutput, { recursive: true, force: true });
  throw err;
} finally {
  rmSync(output, { recursive: true, force: true });
}
