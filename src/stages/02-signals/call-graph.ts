/**
 * Name-resolved symbol call graph shared by call-depth scoring and
 * execution-corridor tracing.
 *
 * Resolution is an approximation for ranking and miner context, not
 * program analysis: a callee resolves to the caller's own file first
 * (locals shadow imports), else to the single imported file defining it.
 * Ambiguous imports (two imported files define the same name) and
 * unresolved names (stdlib, external packages) add no edges — guessing
 * between same-named definitions would fabricate call chains. Direct
 * calls match function definitions; member calls match method
 * definitions.
 */

export type SymbolKind = "fn" | "method";

export function symbolKey(kind: SymbolKind, name: string): string {
  return `${kind}:${name}`;
}

export interface DefinitionInfo {
  /** 1-indexed line where the definition starts. */
  line: number;
  /** First line of the definition, whitespace-collapsed and capped. */
  signature: string;
  /** Control-flow + craft nodes inside the definition body. */
  complexity: number;
}

export interface FileCallData {
  /** Symbol key ("fn:name" / "method:name") -> callee symbol keys called in its body. */
  definitions: Map<string, Set<string>>;
  /** Callee symbol keys invoked outside any definition (module top level). */
  topLevelCallees: Set<string>;
  /** Symbol key -> definition location/signature/complexity. */
  definitionInfo: Map<string, DefinitionInfo>;
  /** Symbol keys this file exports (JS/TS export tracking; empty elsewhere). */
  exportedSymbols: Set<string>;
  /** `export { name } from "..."` re-exports: local symbol name + specifier. */
  reExports: Array<{ name: string; specifier: string }>;
  /** `export * from "..."` specifiers. */
  starReExports: string[];
  /** Symbol keys registered as HTTP route handlers in this file. */
  routeHandlers: Set<string>;
}

export function nodeKey(file: string, symbol: string): string {
  return `${file}|${symbol}`;
}

export function parseNodeKey(key: string): { file: string; symbol: string } {
  const idx = key.lastIndexOf("|");
  return { file: key.slice(0, idx), symbol: key.slice(idx + 1) };
}

/**
 * Creates a memoized callee resolver: (callerFile, calleeKey) -> node key
 * of the unique definition, or undefined when unresolved/ambiguous. When
 * defFiles is given, only definitions in those files count as targets
 * (corridor tracing passes source files so test symbols never become hop
 * targets).
 */
export function createCalleeResolver(
  callData: Map<string, FileCallData>,
  resolvedImports: Map<string, Set<string>>,
  defFiles?: Set<string>,
): (callerFile: string, calleeKey: string) => string | undefined {
  const cache = new Map<string, Map<string, string | undefined>>();
  const defines = (file: string, calleeKey: string): boolean =>
    (!defFiles || defFiles.has(file)) && (callData.get(file)?.definitions.has(calleeKey) ?? false);
  return (callerFile, calleeKey) => {
    let perFile = cache.get(callerFile);
    if (!perFile) cache.set(callerFile, (perFile = new Map()));
    if (perFile.has(calleeKey)) return perFile.get(calleeKey);
    let match: string | undefined;
    if (defines(callerFile, calleeKey)) {
      match = nodeKey(callerFile, calleeKey);
    } else {
      for (const imported of resolvedImports.get(callerFile) ?? []) {
        if (!defines(imported, calleeKey)) continue;
        if (match !== undefined) {
          match = undefined;
          break;
        }
        match = nodeKey(imported, calleeKey);
      }
    }
    perFile.set(calleeKey, match);
    return match;
  };
}

/**
 * Builds the resolved call graph over definitions: node key -> callee
 * node keys. Source nodes are the definitions of defFiles (every file in
 * callData when omitted); targets resolve through the same restriction.
 * Top-level (module-scope) calls are not graph nodes here; call-depth
 * scoring adds its own top-level pseudo-nodes on top.
 */
export function buildCallGraph(
  callData: Map<string, FileCallData>,
  resolvedImports: Map<string, Set<string>>,
  defFiles?: Set<string>,
): Map<string, Set<string>> {
  const resolve = createCalleeResolver(callData, resolvedImports, defFiles);
  const graph = new Map<string, Set<string>>();
  for (const [file, data] of callData) {
    if (defFiles && !defFiles.has(file)) continue;
    for (const [key, calleeKeys] of data.definitions) {
      const edges = new Set<string>();
      for (const calleeKey of calleeKeys) {
        const target = resolve(file, calleeKey);
        if (target) edges.add(target);
      }
      graph.set(nodeKey(file, key), edges);
    }
  }
  return graph;
}
