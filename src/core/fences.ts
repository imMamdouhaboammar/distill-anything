/**
 * Returns a backtick fence longer than any fence-like run at the start of a
 * line inside `snippet`, so a serialized evidence block cannot be terminated
 * early by a fence embedded in the snippet itself.
 */
export function fenceForSnippet(snippet: string): string {
  let longest = 0;
  for (const line of snippet.split("\n")) {
    const run = line.match(/^\s*(`{3,})/)?.[1];
    if (run) longest = Math.max(longest, run.length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}
