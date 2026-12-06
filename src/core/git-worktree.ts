import { isAbsolute, relative, resolve, sep } from "node:path";

/** Git reports porcelain paths relative to the repository, even for scoped status. */
export function listWorktreeChanges(repoRoot: string, analysisRoot = repoRoot): string[] | undefined {
  const scope = relative(repoRoot, analysisRoot);
  if (isAbsolute(scope) || scope === ".." || scope.startsWith(".." + sep)) return;
  try {
    const proc = Bun.spawnSync(
      ["git", "--literal-pathspecs", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", scope || "."],
      { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) return;
    const entries = new TextDecoder().decode(proc.stdout).split("\0").filter(Boolean);
    const paths = new Set<string>();
    const add = (path: string): void => {
      if (!path) return;
      const fromAnalysis = relative(analysisRoot, resolve(repoRoot, path));
      if (fromAnalysis && !isAbsolute(fromAnalysis) && fromAnalysis !== ".." && !fromAnalysis.startsWith(".." + sep)) {
        paths.add(fromAnalysis);
      }
    };
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      add(entry.slice(3));
      if (/[RC]/.test(entry.slice(0, 2))) add(entries[++i] ?? "");
    }
    return [...paths].sort();
  } catch {
    return undefined;
  }
}


export function withoutGeneratedOutput(changes: string[] | undefined, analysisRoot: string, skillDir?: string): string[] | undefined {
  if (!changes || !skillDir) return changes;
  const scope = relative(analysisRoot, skillDir);
  if (!scope || isAbsolute(scope) || scope === ".." || scope.startsWith(".." + sep)) return changes;
  return changes.filter((path) => path !== scope && !path.startsWith(scope + sep));
}
