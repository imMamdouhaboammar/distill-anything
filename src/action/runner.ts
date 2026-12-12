import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";

export function buildDistillArgs(env: Record<string, string | undefined>, output: string): string[] {
  const budget = z.coerce.number().positive().finite().parse(env.DISTILL_MAX_BUDGET ?? "2");
  const args = [".", "--out", output, "--max-budget", String(budget), "--no-publish"];
  if (env.DISTILL_NAME) args.push("--name", z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).parse(env.DISTILL_NAME));
  if (env.DISTILL_SUBPATH) {
    const path = env.DISTILL_SUBPATH;
    if (isAbsolute(path) || path.split(/[\\/]/).includes("..") || /[\r\n]/.test(path)) {
      throw new Error("Expected a contained workspace package path.");
    }
    args.push("--subpath", path);
  }
  return args;
}

/** Run output is isolated: never select a report from the workspace or trust report.outputPath. */
export function inspectActionOutput(output: string): { patternsKept: number; reportPath: string } {
  const roots = readdirSync(output, { withFileTypes: true });
  if (roots.length !== 1 || !roots[0]?.isDirectory() || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(roots[0].name)) {
    throw new Error("Expected exactly one compiled skill in the isolated output.");
  }
  const base = join(output, roots[0].name);
  const pending = [base];
  while (pending.length) {
    for (const entry of readdirSync(pending.pop()!, { withFileTypes: true })) {
      const dir = entry.parentPath;
      const path = join(dir, entry.name);
      if (relative(output, realpathSync(path)).startsWith("..") || entry.isSymbolicLink()) {
        throw new Error("Invalid link in compiled output.");
      }
      if (entry.isDirectory()) pending.push(path);
      else if (!entry.isFile()) throw new Error("Invalid compiled output entry.");
    }
  }
  const reportPath = join(base, "distill-report.json");
  const stat = lstatSync(reportPath);
  if (!stat.isFile() || stat.size > 1_000_000) throw new Error("Invalid report artifact.");
  const report = z.object({ patternsKept: z.number().int().positive() })
    .parse(JSON.parse(readFileSync(reportPath, "utf8")));
  return { ...report, reportPath };
}
