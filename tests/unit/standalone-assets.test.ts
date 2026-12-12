import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Issue #60: a standalone (bun build --compile) executable must work from an
// otherwise empty install directory — prompt templates and tree-sitter
// grammars are embedded in the binary instead of being resolved from a
// source checkout that a downloaded release does not have.

const REPO_ROOT = resolve(import.meta.dir, "../..");

const FIXTURE_SOURCE = `export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface CacheStats {
  hits: number;
  misses: number;
}

export class TtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private hits = 0;
  private misses = 0;

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    this.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  stats(): CacheStats {
    return { hits: this.hits, misses: this.misses };
  }
}
`;

const FAKE_MINER_RESPONSE = {
  repoDomainSummary:
    "A tiny TypeScript utility library providing an in-memory TTL cache with lazy expiration and hit statistics.",
  operatingConstraints: ["Runs in-process with no external storage or network dependency."],
  patterns: [
    {
      id: "ttl-cache-lazy-expiry",
      title: "TTL cache with lazy expiration on read",
      category: "state_management",
      maturityTag: "production_proven",
      evidenceStatus: "seen_explicit",
      problemStatement:
        "Cached values must expire after a bounded lifetime, but running a background sweeper timer adds lifecycle complexity and keeps the process alive.",
      naiveApproach:
        "A plain Map without expiry grows forever and serves stale values, while a setInterval sweeper complicates shutdown and wastes cycles on idle caches.",
      repoApproach:
        "Each entry stores an absolute expiresAt timestamp next to the value. Reads compare the stored deadline against Date.now() and delete-and-miss on expired entries, so expiration is enforced lazily at access time with no timers.",
      tradeOffs: [
        "Expired entries occupy memory until they are next read or overwritten.",
        "Expiry precision depends on read traffic rather than wall-clock sweeps.",
      ],
      whenToApply: [
        "When cached values have a natural time-to-live and reads are frequent enough to reap expired entries.",
      ],
      antiTriggers: [
        "When expired entries must be removed promptly even if they are never read again.",
        "When the cache is huge and rarely accessed, so dead entries accumulate.",
      ],
      citations: [
        {
          filePath: "src/cache.ts",
          startLine: 1,
          endLine: 4,
          verbatimSnippet:
            "export interface CacheEntry<T> {\n  value: T;\n  expiresAt: number;\n}",
        },
      ],
      transferableRule:
        "Store an absolute expiry deadline beside each cached value and enforce it lazily on read instead of running a background sweeper.",
    },
  ],
};

let root = "";
let installDir = "";
let installBin = "";
let fixtureDir = "";
let fakeCodex = "";
let homeDir = "";
let outDir = "";

function runStandalone(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync([installBin, ...args], {
    cwd: installDir,
    env: {
      ...process.env,
      HOME: homeDir,
      DISTILL_CODEX_PATH: fakeCodex,
      DISTILL_CONFIG_PATH: join(homeDir, "config.json"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "distill-standalone-"));
  installDir = join(root, "install");
  fixtureDir = join(root, "fixture");
  homeDir = join(root, "home");
  outDir = join(root, "out");
  const buildDir = join(root, "build");
  const fakeBinDir = join(root, "fakebin");
  mkdirSync(installDir, { recursive: true });
  mkdirSync(join(fixtureDir, "src"), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(buildDir, { recursive: true });
  mkdirSync(fakeBinDir, { recursive: true });

  writeFileSync(join(fixtureDir, "src", "cache.ts"), FIXTURE_SOURCE, "utf8");

  writeFileSync(join(fakeBinDir, "response.json"), JSON.stringify(FAKE_MINER_RESPONSE), "utf8");
  fakeCodex = join(fakeBinDir, "codex");
  writeFileSync(
    fakeCodex,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi',
      'out=""',
      'schema=""',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "-o" ]; then out="$a"; fi',
      '  if [ "$prev" = "--output-schema" ]; then schema="$a"; fi',
      '  prev="$a"',
      "done",
      "cat > /dev/null",
      'if [ -n "$schema" ] && grep -q "does_not_implement" "$schema"; then',
      '  printf \'%s\' \'{"verdict":"implements","justification":"The cited cache code implements the claimed bounded-cache mechanism."}\' > "$out"',
      "else",
      '  cp "$(dirname "$0")/response.json" "$out"',
      "fi",
      "echo '{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":120,\"output_tokens\":60}}'",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  const built = join(buildDir, "distill-anything");
  const build = Bun.spawnSync(
    ["bun", "build", "--compile", "bin/distill-anything.ts", "--outfile", built],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
  if (build.exitCode !== 0) {
    throw new Error(
      `standalone build failed: ${new TextDecoder().decode(build.stderr)}`,
    );
  }
  // The install directory receives ONLY the compiled binary — no prompts/,
  // no grammars/, no source checkout next to it. (rename, not copy: the
  // binary is ~115 MB and temp space is shared.)
  installBin = join(installDir, "distill-anything");
  renameSync(built, installBin);
}, 600_000);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("standalone distribution assets (issue #60)", () => {
  it(
    "loads tree-sitter grammars from the binary alone (AST score > 0 in dry-run)",
    () => {
      const res = runStandalone([fixtureDir, "--dry-run", "--json"]);
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        files: Array<{ path: string; score: number }>;
      };
      const entry = parsed.files.find((f) => f.path === "src/cache.ts");
      expect(entry).toBeDefined();
      // Without the TypeScript grammar the AST pass is skipped and the
      // exported-interface score contribution collapses to exactly 0.
      expect(entry?.score).toBeGreaterThan(0);
    },
    180_000,
  );

  it(
    "loads prompt templates from the binary alone (full mining run with fake Codex)",
    () => {
      const res = runStandalone([
        fixtureDir,
        "--skip-novelty",
        "--name",
        "fixture-skill",
        "--out",
        outDir,
        "--json",
      ]);
      expect(res.stderr).not.toContain("Prompt template not found");
      expect(res.exitCode).toBe(0);
      const report = JSON.parse(res.stdout) as { patternsKept: number };
      expect(report.patternsKept).toBe(1);
      expect(existsSync(join(outDir, "fixture-skill", "SKILL.md"))).toBe(true);
      const saved = JSON.parse(
        readFileSync(join(outDir, "fixture-skill", "distill-report.json"), "utf8"),
      ) as { patternsKept: number; semanticGroundingSkipped?: boolean };
      expect(saved.patternsKept).toBe(1);
      // The semantic grounding pass ran from embedded prompts inside the binary.
      expect(saved.semanticGroundingSkipped).toBe(false);
    },
    180_000,
  );
});
