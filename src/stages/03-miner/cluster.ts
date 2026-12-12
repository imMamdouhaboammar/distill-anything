import type { CandidatePattern } from "../../schemas/pattern";
import type { SignalFile } from "../../schemas/signal-bundle";

export interface FileCluster {
  name: string;
  files: SignalFile[];
}

const MAX_CLUSTERS = 8;
const MIN_CLUSTER_FILES = 3;

/** Subsystem key for a bundle-relative path: first two directory segments. */
function clusterKey(path: string): string {
  const segments = path.split("/").filter(Boolean);
  const dirSegments = segments.slice(0, -1);
  if (dirSegments.length === 0) return ".";
  return dirSegments.slice(0, 2).join("/");
}

/**
 * Partitions core architecture files into subsystem clusters by directory
 * prefix. Clusters with fewer than 3 files merge into "misc"; the result is
 * capped at 8 clusters (largest first, remainder merged into misc). Ordering
 * is fully deterministic: clusters sorted by name, files sorted by path.
 */
export function partitionCoreFiles(files: SignalFile[]): FileCluster[] {
  const groups = new Map<string, SignalFile[]>();
  for (const file of files) {
    const key = clusterKey(file.path);
    const group = groups.get(key);
    if (group) group.push(file);
    else groups.set(key, [file]);
  }

  const misc: SignalFile[] = [];
  const named: FileCluster[] = [];
  for (const [name, group] of groups) {
    if (group.length < MIN_CLUSTER_FILES) misc.push(...group);
    else named.push({ name, files: group });
  }

  // Largest first so the cap keeps the biggest subsystems; name breaks ties.
  // Overflow creates a misc cluster, so reserve a slot for it when needed.
  named.sort((a, b) => b.files.length - a.files.length || a.name.localeCompare(b.name));
  const keepLimit =
    misc.length > 0 || named.length > MAX_CLUSTERS ? MAX_CLUSTERS - 1 : MAX_CLUSTERS;
  for (const overflow of named.splice(keepLimit)) {
    misc.push(...overflow.files);
  }
  if (misc.length > 0) named.push({ name: "./misc", files: misc });

  for (const cluster of named) {
    cluster.files.sort((a, b) => a.path.localeCompare(b.path));
  }
  named.sort((a, b) => a.name.localeCompare(b.name));
  return named;
}

export function normalizedTitleKey(pattern: CandidatePattern): string {
  return `${pattern.title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, "")}|${pattern.category}`;
}

/**
 * Dedupes grounded candidates across clusters. Collisions on normalized
 * title + category keep the candidate with more citations (first seen wins
 * ties); pattern ID collisions resolve the same way so merged output keeps
 * the unique-ID invariant the grounder enforces per call. Winners keep the
 * position of their first occurrence.
 */
export function dedupePatterns(patterns: CandidatePattern[]): CandidatePattern[] {
  const winners: Array<{ pattern: CandidatePattern; position: number; sourcePosition: number }> = [];

  patterns.forEach((pattern, position) => {
    const key = normalizedTitleKey(pattern);
    const colliders = winners.filter(
      (w) => normalizedTitleKey(w.pattern) === key || w.pattern.id === pattern.id,
    );
    const candidate = { pattern, position, sourcePosition: position };
    if (colliders.length === 0) {
      winners.push(candidate);
      return;
    }
    const best = [candidate, ...colliders].reduce((a, b) =>
      b.pattern.citations.length > a.pattern.citations.length ||
      (b.pattern.citations.length === a.pattern.citations.length && b.sourcePosition < a.sourcePosition) ? b : a,
    );
    const keptPosition = Math.min(position, ...colliders.map((c) => c.position));
    for (const collider of colliders) {
      winners.splice(winners.indexOf(collider), 1);
    }
    winners.push({ ...best, position: keptPosition });
  });

  return winners.sort((a, b) => a.position - b.position).map((entry) => entry.pattern);
}
