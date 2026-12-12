import { spawnSync } from "node:child_process";
import type { BattleScar } from "../../schemas/signal-bundle";

const SHA = /^[0-9a-f]{40}$/;
const EXPLICIT_REVERT = /^This reverts commit ([0-9a-f]{40})\.?$/im;
const HOTFIX = /\b(hotfix|emergency|roll-?back)\b/i;

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", ["-c", "diff.renames=false", ...args], {
    cwd, encoding: "utf8", maxBuffer: 750_000, timeout: 1400,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  return result.status === 0 ? result.stdout : "";
}

/** Bounded, scoped history hints, never a claim of causality. Raw commit prose stays local. */
export function mineBattleScars(params: {
  repoRoot: string;
  gitDepth: number;
  coreFilePaths: Set<string>;
  subpath?: string | undefined;
  maxScars?: number;
  replacementWindow?: number;
}): { scars: BattleScar[]; scannedDepth: number } {
  if (params.gitDepth <= 0 || !params.coreFilePaths.size) return { scars: [], scannedDepth: 0 };
  const scope = params.subpath && params.subpath !== "." ? params.subpath : undefined;
  const pathspec = scope ? ["--", `:(literal)${scope}`] : [];
  const raw = git(["log", "-n", String(Math.min(500, params.gitDepth)), "--no-merges",
    "--format=%H%x00%s%x00%b", "-z", ...pathspec], params.repoRoot);
  const fields = raw.split("\0");
  const selected = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [sha, subject, body] = fields.slice(i, i + 3) as [string, string, string];
    if (SHA.test(sha)) selected.push({ sha, subject, body });
  }
  const positions = new Map(selected.map(({ sha }, index) => [sha, index]));
  const scars: BattleScar[] = [];
  const seen = new Set<string>();
  const limit = Math.min(8, params.maxScars ?? 8);
  let lookups = 0;
  function paths(sha: string): Set<string> {
    const raw = git(["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", sha, ...pathspec], params.repoRoot);
    return new Set(raw.split("\0").filter((path) => {
      const short = scope && path.startsWith(scope + "/") ? path.slice(scope.length + 1) : path;
      return params.coreFilePaths.has(short);
    }).map((path) => scope ? path.slice(scope.length + 1) : path));
  }
  for (const [index, { sha, subject, body }] of selected.entries()) {
    if (scars.length >= limit || lookups >= 24) break;
    const revert = EXPLICIT_REVERT.exec(body)?.[1];
    if (revert && !seen.has(revert) && (positions.get(revert) ?? -1) > index) {
      lookups += 3;
      const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", revert, sha], { cwd: params.repoRoot, timeout: 1000, stdio: "ignore" });
      if (ancestor.status !== 0) continue;
      const changed = paths(revert);
      const overlap = [...paths(sha)].filter((path) => changed.has(path)).slice(0, 5);
      if (!overlap.length) continue;
      seen.add(revert);
      scars.push({ kind: "revert", triedSha: revert, revertSha: sha, files: overlap,
        triedSubject: "Earlier commit", failureContext: "Explicit revert reference; failure and replacement are not established." });
    } else if (HOTFIX.test(subject) && !/^Revert\b/i.test(subject)) {
      lookups++;
      const touched = [...paths(sha)].slice(0, 5);
      if (touched.length) scars.push({ kind: "hotfix", triedSha: sha, files: touched,
        triedSubject: "Hotfix-like commit", failureContext: "Historical label only; inspect the cited change before drawing conclusions." });
    }
  }
  return { scars, scannedDepth: selected.length };
}
