/**
 * Lists paths (relative to `cwd`, POSIX separators, sorted) whose working-tree
 * or index state differs from HEAD, including untracked files. Returns an empty
 * list when `cwd` is not inside a git work tree, so callers can treat
 * "no git" and "clean" identically for provenance purposes.
 */
export function listWorktreeDirtyFiles(cwd: string): string[] {
  const proc = Bun.spawnSync(
    ["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) return [];
  const entries = new TextDecoder().decode(proc.stdout).split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    // In -z mode a rename/copy entry is followed by a bare source-path entry.
    if (status.includes("R") || status.includes("C")) i += 1;
    if (path) paths.push(path.replace(/\\/g, "/"));
  }
  return paths.sort();
}
