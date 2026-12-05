import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Regression coverage for issue #70: dry-run must estimate with the saved
// model (or the explicit --model override) instead of the literal CLI
// default "codex:default", must not launch any Codex subprocess, and must
// diagnose an invalid saved config while falling back to the default.

const PRICING_JSON = JSON.stringify({
  "codex:gpt-5.4": { inputPerMillionUsd: 10, outputPerMillionUsd: 40 },
  "codex:gpt-5.2-codex": { inputPerMillionUsd: 20, outputPerMillionUsd: 80 },
  "codex:default": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 },
});

let fixtureDir: string;
let fakeBinDir: string;
let markerPath: string;
let savedConfigPath: string;
let brokenConfigPath: string;

function expectedCost(totalTokens: number, inputPerMillionUsd: number, outputPerMillionUsd: number): number {
  // Mirrors Reporter.printDryRun: estimateCallCost(model, totalTokens, 4096), rounded to 4dp.
  return Number(((totalTokens / 1_000_000) * inputPerMillionUsd + (4096 / 1_000_000) * outputPerMillionUsd).toFixed(4));
}

interface DryRunJson {
  dryRun: boolean;
  estimateModel?: string;
  totalTokens: number;
  estimatedMinerCostUsd: number;
}

function runDryRun(configPath: string, extraArgs: string[] = []): { exitCode: number; json: DryRunJson; stderr: string } {
  const proc = Bun.spawnSync(
    ["bun", "run", "bin/distill-anything.ts", fixtureDir, "--dry-run", "--json", ...extraArgs],
    {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
        DISTILL_CONFIG_PATH: configPath,
        DISTILL_PRICING_JSON: PRICING_JSON,
      },
    },
  );
  const stdout = proc.stdout.toString();
  const json = JSON.parse(stdout.slice(stdout.indexOf("{"), stdout.lastIndexOf("}") + 1)) as DryRunJson;
  return { exitCode: proc.exitCode, json, stderr: proc.stderr.toString() };
}

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "distill-dryrun-fixture-"));
  writeFileSync(join(fixtureDir, "index.ts"), "export const hello = (name: string) => `hi ${name}`;\n");

  // A fake `codex` binary that records every invocation: dry-run must never
  // launch a Codex subprocess (discovery probes `codex --version`).
  fakeBinDir = mkdtempSync(join(tmpdir(), "distill-dryrun-fakebin-"));
  markerPath = join(fakeBinDir, "codex-invoked.txt");
  writeFileSync(join(fakeBinDir, "codex"), `#!/bin/sh\necho invoked >> "${markerPath}"\necho "codex 0.0.0-test"\n`);
  chmodSync(join(fakeBinDir, "codex"), 0o755);

  const cfgDir = mkdtempSync(join(tmpdir(), "distill-dryrun-config-"));
  savedConfigPath = join(cfgDir, "config.json");
  writeFileSync(
    savedConfigPath,
    JSON.stringify({
      provider: "codex",
      model: "gpt-5.4",
      reasoningEffort: "medium",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  brokenConfigPath = join(cfgDir, "broken.json");
  writeFileSync(brokenConfigPath, "{ not valid json");
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
  rmSync(fakeBinDir, { recursive: true, force: true });
});

describe("dry-run saved-model pricing (issue #70)", () => {
  it(
    "estimates with the saved model and its ledger pricing, without launching Codex",
    () => {
      const { exitCode, json } = runDryRun(savedConfigPath);
      expect(exitCode).toBe(0);
      expect(json.dryRun).toBe(true);
      expect(json.estimateModel).toBe("codex:gpt-5.4");
      expect(json.estimatedMinerCostUsd).toBe(expectedCost(json.totalTokens, 10, 40));
      expect(json.estimatedMinerCostUsd).not.toBe(expectedCost(json.totalTokens, 1, 2));
      expect(existsSync(markerPath)).toBe(false);
    },
    60_000,
  );

  it(
    "honors an explicit --model override over the saved model",
    () => {
      const { exitCode, json } = runDryRun(savedConfigPath, ["--model", "codex:gpt-5.2-codex"]);
      expect(exitCode).toBe(0);
      expect(json.estimateModel).toBe("codex:gpt-5.2-codex");
      expect(json.estimatedMinerCostUsd).toBe(expectedCost(json.totalTokens, 20, 80));
      expect(existsSync(markerPath)).toBe(false);
    },
    60_000,
  );

  it(
    "diagnoses an invalid saved config and falls back to the default model estimate",
    () => {
      const { exitCode, json, stderr } = runDryRun(brokenConfigPath);
      expect(exitCode).toBe(0);
      expect(stderr).toContain("Saved config is invalid");
      expect(json.estimateModel).toBe("codex:default");
      expect(json.estimatedMinerCostUsd).toBe(expectedCost(json.totalTokens, 1, 2));
    },
    60_000,
  );
});
