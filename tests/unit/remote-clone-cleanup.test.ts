import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Regression coverage for issue #25: when a stage after remote ingest rejects,
// the temporary clone acquired by ingestRepository must still be cleaned up.
// The CLI is driven against a local bare Git remote: a git url.insteadOf
// rewrite maps the https:// source onto the local path, while TMPDIR is
// redirected per test so leaked "distill-anything-*" clones are observable.

const REMOTE_URL = "https://example.com/repo.git";
const CLI = resolve("bin/distill-anything.ts");

let fixtureDir: string;
let remoteDir: string;
let fakeCodex: string;

function git(args: string[], cwd: string): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
}

function leftoverClones(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith("distill-anything-"));
}

function runCli(
  args: string[],
  testTmp: string,
): { exitCode: number | null; output: string } {
  const proc = Bun.spawnSync(["bun", "run", CLI, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
    env: {
      ...process.env,
      TMPDIR: testTmp,
      DISTILL_CODEX_PATH: fakeCodex,
      DISTILL_CONFIG_PATH: join(fixtureDir, "no-config.json"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${remoteDir}.insteadOf`,
      GIT_CONFIG_VALUE_0: REMOTE_URL,
    },
  });
  const output =
    new TextDecoder().decode(proc.stdout) + new TextDecoder().decode(proc.stderr);
  return { exitCode: proc.exitCode, output };
}

function makeTestTmp(label: string): string {
  const dir = join(fixtureDir, label);
  mkdirSync(dir, { recursive: true });
  return dir;
}

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "distill-remote-cleanup-"));

  const srcDir = join(fixtureDir, "src");
  mkdirSync(srcDir, { recursive: true });
  git(["init", "-b", "main", "."], srcDir);
  git(["config", "user.email", "test@example.com"], srcDir);
  git(["config", "user.name", "Test"], srcDir);
  writeFileSync(join(srcDir, "index.ts"), "export const answer: number = 42;\n");
  git(["add", "."], srcDir);
  git(["commit", "-m", "init"], srcDir);

  remoteDir = join(fixtureDir, "remote.git");
  git(["clone", "--bare", srcDir, remoteDir], fixtureDir);

  fakeCodex = join(fixtureDir, "codex");
  writeFileSync(
    fakeCodex,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi\nexit 1\n',
    { mode: 0o755 },
  );
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe("remote clone cleanup (issue #25)", () => {
  it(
    "cleans up the temporary clone when the mining stage rejects",
    () => {
      const testTmp = makeTestTmp("tmp-mining");
      const res = runCli(
        [REMOTE_URL, "--max-budget", "0.000001", "--out", join(fixtureDir, "out-mining")],
        testTmp,
      );
      expect(res.output).toContain("Ingesting");
      // Budget cap is asserted before any Codex call, so mining rejects deterministically.
      expect(res.exitCode).toBe(3);
      expect(leftoverClones(testTmp)).toEqual([]);
    },
    90_000,
  );

  it(
    "cleans up the temporary clone when incremental processing fails",
    () => {
      const testTmp = makeTestTmp("tmp-incremental");
      const outDir = join(fixtureDir, "out-incremental");
      mkdirSync(join(outDir, "repo"), { recursive: true });
      writeFileSync(join(outDir, "repo", "distill-report.json"), "{invalid json");
      const res = runCli([REMOTE_URL, "--update", "--out", outDir], testTmp);
      expect(res.output).toContain("Ingesting");
      expect(res.exitCode).toBe(1);
      expect(leftoverClones(testTmp)).toEqual([]);
    },
    90_000,
  );

  it(
    "cleans up the temporary clone when findings extraction fails",
    () => {
      const testTmp = makeTestTmp("tmp-findings");
      const res = runCli(
        ["from-findings", join(fixtureDir, "missing-findings.md"), "--repo", REMOTE_URL],
        testTmp,
      );
      expect(res.output).toContain("Findings file not found");
      expect(res.exitCode).toBe(1);
      expect(leftoverClones(testTmp)).toEqual([]);
    },
    90_000,
  );

  it(
    "keeps the checkout until consumers finish on success, then cleans up",
    () => {
      const testTmp = makeTestTmp("tmp-success");
      const res = runCli(
        [REMOTE_URL, "--dry-run", "--out", join(fixtureDir, "out-success")],
        testTmp,
      );
      expect(res.output).toContain("Ingesting");
      expect(res.exitCode).toBe(0);
      expect(leftoverClones(testTmp)).toEqual([]);
    },
    90_000,
  );
});
