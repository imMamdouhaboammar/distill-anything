import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildDistillArgs,
  exitDisposition,
  findReportPath,
  outputsFromReport,
  parseActionInputs,
} from "../src/action/runner";

// Entry point for action.yml. Runs the CLI from the action checkout against
// the caller's workspace, then publishes outputs from distill-report.json.
const actionPath = process.env.DISTILL_ACTION_PATH ?? resolve(import.meta.dir, "..");
const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();

const inputs = parseActionInputs(process.env);
const args = buildDistillArgs(inputs);
console.log(`distill-anything ${args.join(" ")}`);

const result = spawnSync("bun", ["run", join(actionPath, "bin/distill-anything.ts"), ...args], {
  cwd: workspace,
  stdio: "inherit",
  env: process.env,
});
const exitCode = result.status ?? 1;

const reportPath = findReportPath(resolve(workspace, inputs.outputDir));
const disposition = exitDisposition(exitCode, reportPath !== undefined, inputs.failOnZeroPatterns);

if (reportPath) {
  const outputs = outputsFromReport(readFileSync(reportPath, "utf8"), reportPath);
  const lines = [
    `patterns-kept=${outputs.patternsKept}`,
    `patterns-dropped=${outputs.patternsDropped}`,
    `skill-path=${outputs.skillPath}`,
    `report-path=${outputs.reportPath}`,
    `changed=${outputs.changed}`,
    `summary=${outputs.summary}`,
  ];
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## distill-anything\n\n${outputs.summary}\n\nReport: \`${outputs.reportPath}\`\n`,
    );
  }
  console.log(outputs.summary);
}

console.log(disposition.reason);
process.exit(disposition.ok ? 0 : 1);
