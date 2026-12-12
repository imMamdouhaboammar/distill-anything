import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
import { countTokens } from "../../core/tokens";
import type {
  CorridorEntrypoint,
  CorridorHop,
  CorridorVia,
  ExecutionCorridor,
} from "../../schemas/signal-bundle";
import type { CorridorSummary } from "../../schemas/report";
import {
  buildCallGraph,
  createCalleeResolver,
  nodeKey,
  parseNodeKey,
  symbolKey,
  type FileCallData,
} from "./call-graph";

/**
 * Vertical execution corridors: ordered entrypoint -> leaf traces through
 * the symbol call graph, presented to the miner as connected context so
 * cross-layer mechanisms are visible as one unit.
 *
 * Entrypoint heuristics are deterministic and conservative:
 * - package exports: symbols exported from files named by package.json
 *   `exports`/`main`/`module` (dist paths are mapped back to src).
 * - cli: symbols defined in package.json `bin` files.
 * - entry_file (fallback when package.json yields no entry files):
 *   exported/defined symbols of index/main/lib/cli entry files at the
 *   repo root or under src/.
 * - http_route: identifiers registered as handlers in route calls
 *   (member calls named get/post/.../use whose first argument is a
 *   "/"-prefixed path string, Go HandleFunc/Handle, Python route
 *   decorators).
 * - integration_test: source symbols called from integration tests —
 *   test files whose path mentions integration/e2e, or that import two
 *   or more distinct source modules.
 *
 * When a symbol qualifies through several routes the most specific wins:
 * http_route > cli > package_export > integration_test > entry_file.
 * Tracing is depth-first over simple paths (cycle-safe), bounded by
 * depth, per-corridor symbols, corridor count, and a token budget;
 * candidates rank by summed hop complexity. Corridors are context only:
 * citations still ground against files on disk exactly as before.
 */

const MAX_DEPTH_EDGES = 6;
const MAX_SYMBOLS_PER_CORRIDOR = 40;
const MAX_CORRIDORS = 12;
const MAX_PATHS_PER_ENTRYPOINT = 6;
const CORRIDOR_TOKEN_BUDGET = 8000;

const VIA_PRIORITY: Record<CorridorVia, number> = {
  http_route: 4,
  cli: 3,
  package_export: 2,
  integration_test: 1,
  entry_file: 0,
};

export interface CorridorTraceInput {
  /** Call data for source and test files. */
  callData: Map<string, FileCallData>;
  /** Resolved import targets per file (source and test files). */
  resolvedImports: Map<string, Set<string>>;
  sourceFiles: Set<string>;
  testFiles: Set<string>;
  /** Repo-relative source paths, for entry-file probing. */
  knownPaths: Set<string>;
  analysisRoot?: string | undefined;
}

interface EntrypointCandidate {
  node: string;
  via: CorridorVia;
}

/** Resolves a package.json entry path ("./dist/index.js") to a source file. */
function probeEntryPath(spec: string, knownPaths: Set<string>): string | null {
  const clean = normalize(spec.replace(/^\.\//, "")).replace(/\\/g, "/");
  const bases = [clean];
  // Build outputs map back to sources: dist/ -> src/, lib/ -> src/.
  for (const [from, to] of [
    ["dist/", "src/"],
    ["lib/", "src/"],
    ["build/", "src/"],
  ] as const) {
    if (clean.startsWith(from)) bases.push(`${to}${clean.slice(from.length)}`);
  }
  for (const base of bases) {
    const candidates = [base];
    for (const [jsExt, tsExts] of [
      [".js", [".ts", ".tsx"]],
      [".jsx", [".tsx"]],
      [".mjs", [".mts"]],
      [".cjs", [".cts"]],
    ] as const) {
      if (base.endsWith(jsExt)) {
        const stem = base.slice(0, -jsExt.length);
        for (const tsExt of tsExts) candidates.push(`${stem}${tsExt}`);
        break;
      }
    }
    candidates.push(
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.jsx`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
      `${base}/index.js`,
    );
    for (const c of candidates) {
      if (knownPaths.has(c)) return c;
    }
  }
  return null;
}

/** First string leaf of an exports value (conditions objects included). */
function firstExportString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    for (const key of ["import", "default", "require", "types"]) {
      const hit = firstExportString((value as Record<string, unknown>)[key]);
      if (hit) return hit;
    }
    for (const v of Object.values(value)) {
      const hit = firstExportString(v);
      if (hit) return hit;
    }
  }
  return undefined;
}

function readPackageEntryFiles(
  analysisRoot: string | undefined,
  knownPaths: Set<string>,
): Array<{ path: string; via: CorridorVia }> {
  if (!analysisRoot) return [];
  const pkgPath = join(analysisRoot, "package.json");
  if (!existsSync(pkgPath)) return [];
  let pkg: { main?: unknown; module?: unknown; exports?: unknown; bin?: unknown };
  try {
    const st = lstatSync(pkgPath);
    if (!st.isFile() || st.size > 65_536 || !realpathSync(pkgPath).startsWith(realpathSync(analysisRoot) + sep)) return [];
    pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as typeof pkg;
  } catch {
    return [];
  }
  const entries: Array<{ path: string; via: CorridorVia }> = [];
  const add = (spec: string | undefined, via: CorridorVia) => {
    if (!spec) return;
    const hit = probeEntryPath(spec, knownPaths);
    if (hit && !entries.some((e) => e.path === hit)) entries.push({ path: hit, via });
  };
  const exportsField = pkg.exports;
  if (typeof exportsField === "string") {
    add(exportsField, "package_export");
  } else if (exportsField && typeof exportsField === "object") {
    add(firstExportString((exportsField as Record<string, unknown>)["."]), "package_export");
  }
  if (typeof pkg.main === "string") add(pkg.main, "package_export");
  if (typeof pkg.module === "string") add(pkg.module, "package_export");
  if (typeof pkg.bin === "string") {
    add(pkg.bin, "cli");
  } else if (pkg.bin && typeof pkg.bin === "object") {
    for (const v of Object.values(pkg.bin)) {
      if (typeof v === "string") add(v, "cli");
    }
  }
  return entries;
}

const ENTRY_BASENAMES: Array<{ pattern: RegExp; via: CorridorVia }> = [
  { pattern: /^index\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/, via: "entry_file" },
  { pattern: /^main\.(ts|tsx|js|jsx|mts|cts|mjs|cjs|py|go|rs)$/, via: "entry_file" },
  { pattern: /^lib\.rs$/, via: "entry_file" },
  { pattern: /^__main__\.py$/, via: "cli" },
  { pattern: /^cli\.(ts|tsx|js|jsx|py)$/, via: "cli" },
];

function fallbackEntryFiles(knownPaths: Set<string>): Array<{ path: string; via: CorridorVia }> {
  const entries: Array<{ path: string; via: CorridorVia }> = [];
  for (const p of [...knownPaths].sort()) {
    const slash = p.lastIndexOf("/");
    const dir = slash >= 0 ? p.slice(0, slash) : "";
    const base = slash >= 0 ? p.slice(slash + 1) : p;
    if (dir !== "" && dir !== "src" && dir !== "lib") continue;
    for (const { pattern, via } of ENTRY_BASENAMES) {
      if (pattern.test(base)) {
        entries.push({ path: p, via });
        break;
      }
    }
  }
  return entries;
}

/** Entrypoint nodes exported/defined by one entry file. */
function entryFileEntrypoints(
  entryPath: string,
  via: CorridorVia,
  input: CorridorTraceInput,
  resolve: (callerFile: string, calleeKey: string) => string | undefined,
): EntrypointCandidate[] {
  const data = input.callData.get(entryPath);
  if (!data) return [];
  const out: EntrypointCandidate[] = [];
  const addNode = (file: string, symbol: string) => {
    out.push({ node: nodeKey(file, symbol), via });
  };

  if (data.exportedSymbols.size > 0 || data.reExports.length > 0 || data.starReExports.length > 0) {
    // JS/TS: follow the export surface.
    for (const symbol of data.exportedSymbols) {
      if (data.definitions.has(symbol)) addNode(entryPath, symbol);
    }
    const resolveExport = (specifier: string): string | undefined => {
      if (!specifier.startsWith(".")) return undefined;
      const target = probeEntryPath(join(dirname(entryPath), specifier), input.knownPaths);
      return target && input.resolvedImports.get(entryPath)?.has(target) ? target : undefined;
    };
    for (const { name, specifier } of data.reExports) {
      const target = resolveExport(specifier);
      const symbol = symbolKey("fn", name);
      if (target && input.callData.get(target)?.exportedSymbols.has(symbol)) addNode(target, symbol);
    }
    for (const specifier of data.starReExports) {
      const target = resolveExport(specifier);
      if (!target) continue;
      for (const symbol of input.callData.get(target)?.exportedSymbols ?? []) {
        if (symbol.startsWith("fn:")) addNode(target, symbol);
      }
    }
    return out;
  }

  // Other languages: top-level function definitions of the entry file.
  // Go exports are capitalized by convention; restrict there.
  const isGo = entryPath.endsWith(".go");
  for (const symbol of data.definitions.keys()) {
    if (!symbol.startsWith("fn:")) continue;
    const name = symbol.slice(3);
    if (isGo && !/^[A-Z]/.test(name)) continue;
    addNode(entryPath, symbol);
  }
  return out;
}

function detectEntrypoints(input: CorridorTraceInput): EntrypointCandidate[] {
  const resolve = createCalleeResolver(input.callData, input.resolvedImports, input.sourceFiles);
  const byNode = new Map<string, CorridorVia>();
  const consider = (node: string, via: CorridorVia) => {
    const existing = byNode.get(node);
    if (!existing || VIA_PRIORITY[via] > VIA_PRIORITY[existing]) byNode.set(node, via);
  };

  const packageEntries = readPackageEntryFiles(input.analysisRoot, input.knownPaths);
  const entryFiles = packageEntries.length > 0 ? packageEntries : fallbackEntryFiles(input.knownPaths);
  for (const { path, via } of entryFiles) {
    for (const candidate of entryFileEntrypoints(path, via, input, resolve)) {
      consider(candidate.node, candidate.via);
    }
  }

  // HTTP route handlers registered anywhere in source files.
  for (const file of [...input.sourceFiles].sort()) {
    const data = input.callData.get(file);
    if (!data) continue;
    for (const handlerKey of data.routeHandlers) {
      const node = resolve(file, handlerKey);
      if (node) consider(node, "http_route");
    }
  }

  // Symbols exercised by integration tests.
  for (const testFile of [...input.testFiles].sort()) {
    const data = input.callData.get(testFile);
    if (!data) continue;
    const importedSources = [...(input.resolvedImports.get(testFile) ?? [])].filter((f) =>
      input.sourceFiles.has(f),
    );
    const isIntegration = /integration|e2e/i.test(testFile) || importedSources.length >= 2;
    if (!isIntegration) continue;
    const callees = new Set<string>(data.topLevelCallees);
    for (const keys of data.definitions.values()) {
      for (const key of keys) callees.add(key);
    }
    for (const calleeKey of callees) {
      const node = resolve(testFile, calleeKey);
      if (node) consider(node, "integration_test");
    }
  }

  return [...byNode.entries()]
    .map(([node, via]) => ({ node, via }))
    .sort((a, b) => a.node.localeCompare(b.node));
}

function hopOf(input: CorridorTraceInput, node: string): CorridorHop | null {
  const { file, symbol } = parseNodeKey(node);
  const info = input.callData.get(file)?.definitionInfo.get(symbol);
  if (!info) return null;
  const sep = symbol.indexOf(":");
  return {
    file,
    line: info.line,
    symbol: symbol.slice(sep + 1),
    kind: symbol.slice(0, sep) === "method" ? "method" : "fn",
    signature: info.signature,
  };
}

function hopComplexity(input: CorridorTraceInput, node: string): number {
  const { file, symbol } = parseNodeKey(node);
  return input.callData.get(file)?.definitionInfo.get(symbol)?.complexity ?? 0;
}

/** Enumerates simple DFS paths from an entrypoint, best-complexity first. */
function tracePaths(
  graph: Map<string, Set<string>>,
  input: CorridorTraceInput,
  entryNode: string,
): string[][] {
  const paths: string[][] = [];
  const path: string[] = [entryNode];
  const visited = new Set<string>([entryNode]);
  // Dense graphs fan out combinatorially; explore complex callees first
  // and stop expanding once enough candidate paths are collected, so
  // tracing stays bounded regardless of repo size.
  let expansions = 0;
  const MAX_EXPANSIONS = 5000;
  const MAX_CANDIDATE_PATHS = 200;

  const dfs = (node: string, depth: number): void => {
    if (paths.length >= MAX_CANDIDATE_PATHS || expansions >= MAX_EXPANSIONS) return;
    expansions += 1;
    const callees = [...(graph.get(node) ?? [])].sort(
      (a, b) => hopComplexity(input, b) - hopComplexity(input, a) || a.localeCompare(b),
    );
    let extended = false;
    if (depth < MAX_DEPTH_EDGES && path.length < MAX_SYMBOLS_PER_CORRIDOR) {
      for (const callee of callees) {
        if (visited.has(callee)) continue;
        extended = true;
        visited.add(callee);
        path.push(callee);
        dfs(callee, depth + 1);
        path.pop();
        visited.delete(callee);
        if (paths.length >= MAX_CANDIDATE_PATHS || expansions >= MAX_EXPANSIONS) return;
      }
    }
    if (!extended && path.length >= 2) paths.push([...path]);
  };
  dfs(entryNode, 0);

  const complexityOf = (p: string[]) => p.reduce((sum, n) => sum + hopComplexity(input, n), 0);
  paths.sort(
    (a, b) =>
      complexityOf(b) - complexityOf(a) || b.length - a.length || a.join("|").localeCompare(b.join("|")),
  );
  return paths.slice(0, MAX_PATHS_PER_ENTRYPOINT);
}

/**
 * Traces ranked execution corridors from detected entrypoints. Returns
 * an empty array when no entrypoint yields a multi-hop trace.
 */
export function traceExecutionCorridors(input: CorridorTraceInput): ExecutionCorridor[] {
  const graph = buildCallGraph(input.callData, input.resolvedImports, input.sourceFiles);
  const entrypoints = detectEntrypoints(input);
  if (entrypoints.length === 0) return [];

  interface Candidate {
    entrypoint: CorridorEntrypoint;
    hops: CorridorHop[];
    complexity: number;
    pathKey: string;
  }
  const candidates: Candidate[] = [];
  for (const { node, via } of entrypoints.slice(0, 64)) {
    const entryHop = hopOf(input, node);
    if (!entryHop) continue;
    for (const path of tracePaths(graph, input, node)) {
      const hops: CorridorHop[] = [];
      let complete = true;
      for (const hopNode of path) {
        const hop = hopOf(input, hopNode);
        if (!hop) {
          complete = false;
          break;
        }
        hops.push(hop);
      }
      if (!complete || hops.length < 2) continue;
      candidates.push({
        entrypoint: { ...entryHop, via },
        hops,
        complexity: path.reduce((sum, n) => sum + hopComplexity(input, n), 0),
        pathKey: path.join("|"),
      });
    }
  }

  candidates.sort(
    (a, b) =>
      b.complexity - a.complexity ||
      b.hops.length - a.hops.length ||
      a.pathKey.localeCompare(b.pathKey),
  );

  const corridors: ExecutionCorridor[] = [];
  const seenPaths = new Set<string>();
  let usedTokens = 0;
  for (const candidate of candidates) {
    if (corridors.length >= MAX_CORRIDORS) break;
    if (seenPaths.has(candidate.pathKey)) continue;
    seenPaths.add(candidate.pathKey);
    const filesTouched: string[] = [];
    for (const hop of candidate.hops) {
      if (!filesTouched.includes(hop.file)) filesTouched.push(hop.file);
    }
    const corridor: ExecutionCorridor = {
      entrypoint: candidate.entrypoint,
      hops: candidate.hops,
      filesTouched,
      complexity: candidate.complexity,
      tokenCount: 0,
    };
    corridor.tokenCount = countTokens(formatCorridorBlock(corridor, corridors.length + 1));
    if (usedTokens + corridor.tokenCount > CORRIDOR_TOKEN_BUDGET) continue;
    usedTokens += corridor.tokenCount;
    corridors.push(corridor);
  }
  return corridors;
}

/** Renders one corridor as an ordered hop list for the miner prompt. */
export function formatCorridorBlock(corridor: ExecutionCorridor, index: number): string {
  const e = corridor.entrypoint;
  const lines = [
    `### Corridor ${index}: ${e.symbol} (${e.file}:${e.line}, via ${e.via})`,
    ...corridor.hops.map(
      (hop, i) => `${i + 1}. ${hop.file}:${hop.line} ${hop.symbol} — ${hop.signature}`,
    ),
  ];
  return lines.join("\n");
}

/** Compact corridor records for MiningResult/report. */
export function summarizeCorridors(corridors: ExecutionCorridor[]): CorridorSummary[] {
  return corridors.map((c) => ({
    entrypoint: `${c.entrypoint.file}:${c.entrypoint.line} ${c.entrypoint.symbol}`,
    via: c.entrypoint.via,
    hops: c.hops.length,
    filesTouched: c.filesTouched,
  }));
}
