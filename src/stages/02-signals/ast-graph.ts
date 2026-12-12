import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import Parser, { type SyntaxNode } from "web-tree-sitter";
import type { DiscoveredFile } from "../01-ingest";
import type { ExecutionCorridor, SignalFile } from "../../schemas/signal-bundle";
import { countTokens, formatNumberedLines, truncateToTokens } from "../../core/tokens";
import { EMBEDDED_GRAMMARS } from "../../core/embedded-assets";
import {
  buildCallGraph,
  createCalleeResolver,
  nodeKey,
  symbolKey,
  type DefinitionInfo,
  type FileCallData,
  type SymbolKind,
} from "./call-graph";
import { formatCorridorBlock, traceExecutionCorridors } from "./corridors";

function resolveGrammarPath(wasmFile: string): string | null {
  const candidates = [
    resolve(import.meta.dir, "../../../grammars", wasmFile),
    resolve(dirname(process.execPath), "grammars", wasmFile),
    resolve(process.cwd(), "grammars", wasmFile),
    resolve(process.cwd(), "node_modules/tree-sitter-wasms/out", wasmFile),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  // Standalone binaries carry the grammars embedded (see embedded-assets.ts).
  return EMBEDDED_GRAMMARS[wasmFile] ?? null;
}

const LANG_TO_WASM: Record<string, string> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
  rust: "tree-sitter-rust.wasm",
  go: "tree-sitter-go.wasm",
  cpp: "tree-sitter-cpp.wasm",
};

let parserInitialized = false;
const languageCache = new Map<string, Parser.Language>();

export async function ensureParserInit(): Promise<void> {
  if (!parserInitialized) {
    await Parser.init();
    parserInitialized = true;
  }
}

export async function getLanguage(lang: string): Promise<Parser.Language | null> {
  const cached = languageCache.get(lang);
  if (cached) return cached;

  let wasmFile: string | undefined = LANG_TO_WASM[lang];
  if (lang === "cuda") {
    wasmFile = resolveGrammarPath("tree-sitter-cuda.wasm")
      ? "tree-sitter-cuda.wasm"
      : "tree-sitter-cpp.wasm";
  }
  if (!wasmFile) return null;

  const wasmPath = resolveGrammarPath(wasmFile);
  if (!wasmPath) return null;

  await ensureParserInit();
  const loaded = await Parser.Language.load(wasmPath);
  languageCache.set(lang, loaded);
  return loaded;
}

/**
 * Parses one code text with the Stage 2 tree-sitter setup and hands the
 * root node to `fn` synchronously (the WASM tree is freed on return, so
 * `fn` must not retain node references). Returns null when the language
 * has no grammar or parsing fails. Shared with the Stage 4 structural
 * pre-filter so grammar resolution lives in exactly one place.
 */
export async function parseSourceCode<T>(
  code: string,
  language: string,
  fn: (root: SyntaxNode) => T,
): Promise<T | null> {
  const lang = await getLanguage(language);
  if (!lang) return null;
  await ensureParserInit();
  const parser = new Parser();
  try {
    parser.setLanguage(lang);
    const tree = parser.parse(code);
    if (!tree) return null;
    try {
      return fn(tree.rootNode);
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}

const CRAFT_KEYWORDS: Record<string, RegExp> = {
  rust: /\b(unsafe|macro_rules!|Pin|Unpin|Send|Sync|Atomic[A-Z]\w*|Mutex|RwLock|Arc|NonNull|ManuallyDrop)\b/g,
  typescript: /\b(Proxy|Worker|SharedArrayBuffer|AbortController|WeakMap|WeakRef|FinalizationRegistry|extends Error)\b/g,
  tsx: /\b(Proxy|Worker|SharedArrayBuffer|AbortController|WeakMap|WeakRef|extends Error)\b/g,
  javascript: /\b(Proxy|Worker|SharedArrayBuffer|AbortController|WeakMap|WeakRef|Atomics)\b/g,
  python: /\b(__slots__|metaclass|asyncio|ctypes|cffi|triton|autograd\.Function|__enter__|__exit__|contextmanager|mmap|memoryview|multiprocessing\.shared_memory)\b/g,
  go: /\b(sync\.Pool|atomic\.|chan\b|select\s*\{|unsafe\.Pointer|sync\.Mutex|sync\.RWMutex)\b/g,
  cpp: /\b(template\s*<|std::atomic|mmap|__m128|__m256|alignas|std::unique_lock|allocator)\b/g,
  cuda: /\b(__global__|__device__|__shared__|__syncthreads|__shfl_sync|__shfl_down_sync|__launch_bounds__|cudaMemcpyAsync|cudaStream_t|mma\.sync|cp\.async|threadIdx|blockIdx|blockDim|gridDim|template\s*<|std::atomic|alignas)\b|<<<[^>]+>>>/g,
};

const PYTHON_ML_SYSTEMS_PRIMITIVES =
  /@triton\.(?:jit|autotune)\b|\btl\.(?:load|store)\b|\btorch\.(?:compile|autograd\.Function|library\.custom_op)\b|\bjax\.(?:jit|vmap|lax\.scan)\b|\bmultiprocessing\.shared_memory\b|\basyncio\.(?:Lock|Event|Semaphore|Condition|Queue|Barrier|BoundedSemaphore)\b|\b(?:mmap|memoryview|ctypes|cffi)\b/g;

const CRAFT_NODE_TYPES = new Set([
  "unsafe_block",
  "macro_definition",
  "trait_item",
  "impl_item",
  "type_parameter",
  "type_parameters",
  "generic_type",
  "template_declaration",
  "select_statement",
  "go_statement",
  "with_statement",
]);

const EXPORT_TYPE_NODES = new Set([
  "interface_declaration",
  "type_alias_declaration",
  "class_declaration",
  "struct_item",
  "enum_item",
  "trait_item",
  "type_declaration",
  "class_definition",
  "class_specifier",
  "struct_specifier",
]);

// Control-flow nodes mark a file as containing executable logic. Combined
// with AST craft nodes they form the logic-density gate that separates
// type-declaration files from files that actually do something.
const CONTROL_FLOW_NODE_TYPES = new Set([
  "if_statement",
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "switch_statement",
  "switch_expression",
  "try_statement",
  "catch_clause",
  "conditional_expression",
  "throw_statement",
  "if_expression",
  "for_expression",
  "while_expression",
  "loop_expression",
  "match_expression",
  "try_expression",
  "select_statement",
  "go_statement",
  "with_statement",
]);

// Containers whose nested function definitions count as methods.
const CLASS_CONTAINER_NODES = new Set([
  "class_declaration",
  "class_definition",
  "class_specifier",
  "struct_specifier",
  "struct_item",
  "impl_item",
  "trait_item",
]);

// Containers whose name is itself callable (`new Engine()`, `Thing()`).
const CALLABLE_CONTAINER_NODES = new Set([
  "class_declaration",
  "class_definition",
  "class_specifier",
  "struct_specifier",
  "struct_item",
]);

const CALL_NODE_TYPES = new Set(["call_expression", "new_expression", "call"]);

const FUNCTION_VALUE_NODES = new Set(["arrow_function", "function_expression", "generator_function"]);

/** Name of a C++ function_definition, unwrapping its declarator chain. */
function cppFunctionName(node: SyntaxNode, inClass: boolean): { name: string; kind: SymbolKind } | undefined {
  let decl = node.childForFieldName("declarator");
  while (
    decl &&
    (decl.type === "pointer_declarator" || decl.type === "reference_declarator" || decl.type === "parenthesized_declarator")
  ) {
    decl = decl.childForFieldName("declarator") ?? decl.namedChild(0);
  }
  if (decl?.type !== "function_declarator") return;
  const inner = decl.childForFieldName("declarator");
  if (!inner) return;
  if (inner.type === "identifier" || inner.type === "field_identifier") {
    return { name: inner.text, kind: inClass ? "method" : "fn" };
  }
  if (inner.type === "qualified_identifier") {
    const name = inner.childForFieldName("name");
    if (name) return { name: name.text, kind: "method" };
  }
  if (inner.type === "destructor_name") {
    const name = inner.namedChild(0);
    if (name) return { name: name.text, kind: "method" };
  }
}

/** The callable symbol a definition node introduces, if any. */
function definitionOf(
  node: SyntaxNode,
  language: string,
  inClass: boolean,
): { name: string; kind: SymbolKind } | undefined {
  const named = (kind: SymbolKind) => {
    const name = node.childForFieldName("name")?.text;
    return name ? { name, kind } : undefined;
  };
  switch (node.type) {
    case "function_declaration":
    case "generator_function_declaration":
      return named("fn");
    case "function_definition":
      return language === "cpp" || language === "cuda" ? cppFunctionName(node, inClass) : named(inClass ? "method" : "fn");
    case "function_item":
      return named(inClass ? "method" : "fn");
    case "method_declaration":
    case "method_definition":
      return named("method");
    case "variable_declarator": {
      const value = node.childForFieldName("value");
      const name = node.childForFieldName("name");
      if (value && FUNCTION_VALUE_NODES.has(value.type) && name?.type === "identifier") {
        return { name: name.text, kind: "fn" };
      }
      return;
    }
    case "public_field_definition":
    case "property_definition": {
      const value = node.childForFieldName("value");
      const name = node.childForFieldName("name");
      if (value && FUNCTION_VALUE_NODES.has(value.type) && name) {
        return { name: name.text, kind: "method" };
      }
      return;
    }
  }
}

/** Callee symbol named by a call's function expression, resolved by name only. */
function calleeFromFunctionNode(fnNode: SyntaxNode): { name: string; kind: SymbolKind } | undefined {
  switch (fnNode.type) {
    case "identifier":
      return { name: fnNode.text, kind: "fn" };
    case "member_expression": {
      const property = fnNode.childForFieldName("property");
      return property ? { name: property.text, kind: "method" } : undefined;
    }
    case "attribute": {
      const attribute = fnNode.childForFieldName("attribute");
      return attribute ? { name: attribute.text, kind: "method" } : undefined;
    }
    case "field_expression": {
      const field = fnNode.childForFieldName("field");
      return field ? { name: field.text, kind: "method" } : undefined;
    }
    case "scoped_identifier": {
      const name = fnNode.childForFieldName("name");
      return name ? { name: name.text, kind: "method" } : undefined;
    }
    case "selector_expression": {
      const field = fnNode.childForFieldName("field");
      return field ? { name: field.text, kind: "method" } : undefined;
    }
    case "qualified_identifier":
    case "template_function": {
      const name = fnNode.childForFieldName("name");
      return name ? calleeFromFunctionNode(name) : undefined;
    }
    case "parenthesized_expression": {
      const inner = fnNode.namedChild(0);
      return inner ? calleeFromFunctionNode(inner) : undefined;
    }
  }
}

function calleeOf(node: SyntaxNode): { name: string; kind: SymbolKind } | undefined {
  if (node.type === "new_expression") {
    const ctor = node.childForFieldName("constructor");
    if (!ctor) return;
    const callee = calleeFromFunctionNode(ctor);
    // Constructors resolve against callable class names, registered as fns.
    return callee ? { name: callee.name, kind: "fn" } : undefined;
  }
  const fnNode = node.childForFieldName("function");
  return fnNode ? calleeFromFunctionNode(fnNode) : undefined;
}

const ROUTE_METHOD_NAMES = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "all",
  "use",
  "route",
]);

/** Symbol keys named by handler arguments (identifiers / member refs). */
function handlerKeysFromArgs(args: SyntaxNode[]): string[] {
  const keys: string[] = [];
  for (const arg of args) {
    const callee = calleeFromFunctionNode(arg);
    if (callee) keys.push(symbolKey(callee.kind, callee.name));
  }
  return keys;
}

/**
 * HTTP route handlers registered by a call node, conservatively:
 * JS/TS member calls named like route methods whose first argument is a
 * "/"-prefixed path string (`use` also accepts bare handler args), and
 * Go HandleFunc/Handle registrations. Plain member calls such as
 * `cache.get("k")` never qualify.
 */
function routeHandlersOfCall(node: SyntaxNode, language: string): string[] {
  if (node.type !== "call_expression") return [];
  const fnNode = node.childForFieldName("function");
  const argsNode = node.childForFieldName("arguments");
  if (!fnNode || !argsNode) return [];
  const args: SyntaxNode[] = [];
  for (let i = 0; i < argsNode.namedChildCount; i++) {
    const child = argsNode.namedChild(i);
    if (child) args.push(child);
  }
  if (args.length === 0) return [];

  if (language === "go") {
    if (fnNode.type !== "selector_expression") return [];
    const field = fnNode.childForFieldName("field")?.text;
    if (field !== "HandleFunc" && field !== "Handle") return [];
    const last = args[args.length - 1];
    return last ? handlerKeysFromArgs([last]) : [];
  }

  if (fnNode.type !== "member_expression") return [];
  const method = fnNode.childForFieldName("property")?.text;
  if (!method || !ROUTE_METHOD_NAMES.has(method)) return [];
  const first = args[0];
  const firstIsPath =
    first !== undefined &&
    (first.type === "string" || first.type === "template_string") &&
    /^['"`]\//.test(first.text);
  if (method === "use") {
    return handlerKeysFromArgs(firstIsPath ? args.slice(1) : args);
  }
  if (!firstIsPath) return [];
  return handlerKeysFromArgs(args.slice(1));
}

/** Python route decorators (`@app.route("/x")`, `@router.get("/x")`). */
function isPythonRouteDecorator(node: SyntaxNode): boolean {
  if (node.type !== "decorator") return false;
  const inner = node.namedChild(0);
  if (!inner) return false;
  const target = inner.type === "call" ? inner.childForFieldName("function") : inner;
  if (!target) return false;
  const callee = calleeFromFunctionNode(target);
  return callee !== undefined && ROUTE_METHOD_NAMES.has(callee.name);
}

interface ExportTracking {
  exportedSymbols: Set<string>;
  reExports: Array<{ name: string; specifier: string }>;
  starReExports: string[];
}

/** Records the export surface of a JS/TS export_statement. */
function recordExports(node: SyntaxNode, language: string, tracking: ExportTracking): void {
  const source = node.childForFieldName("source");
  const specifier = source ? quotedSpecifier(source) : undefined;
  const clause = node.namedChildren.find((c) => c.type === "export_clause");
  if (specifier !== undefined) {
    if (!clause) {
      // `export * from "..."` (namespace re-exports carry a clause-less
      // namespace_export child; treat plain star only).
      if (!node.namedChildren.some((c) => c.type === "namespace_export")) {
        tracking.starReExports.push(specifier);
      }
      return;
    }
    for (const spec of clause.namedChildren) {
      if (spec.type !== "export_specifier") continue;
      const name = spec.childForFieldName("name")?.text;
      if (name) tracking.reExports.push({ name, specifier });
    }
    return;
  }
  if (clause) {
    for (const spec of clause.namedChildren) {
      if (spec.type !== "export_specifier") continue;
      const name = spec.childForFieldName("name")?.text;
      if (name) tracking.exportedSymbols.add(symbolKey("fn", name));
    }
    return;
  }
  const declaration = node.childForFieldName("declaration");
  if (!declaration) return;
  const def = definitionOf(declaration, language, false);
  if (def) {
    tracking.exportedSymbols.add(symbolKey(def.kind, def.name));
    return;
  }
  if (CALLABLE_CONTAINER_NODES.has(declaration.type)) {
    const className = declaration.childForFieldName("name")?.text;
    if (className) tracking.exportedSymbols.add(symbolKey("fn", className));
    return;
  }
  // `export const a = () => ..., b = ...`
  for (const child of declaration.namedChildren) {
    if (child.type !== "variable_declarator") continue;
    const childDef = definitionOf(child, language, false);
    if (childDef) tracking.exportedSymbols.add(symbolKey(childDef.kind, childDef.name));
  }
}

function quotedSpecifier(node: SyntaxNode | null | undefined): string | undefined {
  if (!node || node.hasError()) return;
  const raw = node.text;
  const quote = raw[0];
  if ((quote === "'" || quote === '"' || quote === "`") && raw.endsWith(quote) && raw.length > 2) {
    return raw.slice(1, -1);
  }
}

function importSpecifier(node: SyntaxNode, language: string): string | undefined {
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
      if (["import_statement", "export_statement", "import_require_clause"].includes(node.type)) {
        return quotedSpecifier(node.childForFieldName("source"));
      }
      if (node.type === "call_expression") {
        const fn = node.childForFieldName("function");
        if (fn?.type === "import" || (fn?.type === "identifier" && fn.text === "require")) {
          const arg = node.childForFieldName("arguments")?.namedChildren.find((n) => n.type !== "comment");
          if (arg?.type === "string") return quotedSpecifier(arg);
        }
      }
      return;
    case "python":
      if (node.type === "import_from_statement") return node.childForFieldName("module_name")?.text;
      if (node.parent?.type === "import_statement") {
        if (node.type === "dotted_name") return node.text;
        if (node.type === "aliased_import") return node.childForFieldName("name")?.text;
      }
      return;
    case "go":
      return node.type === "import_spec" ? quotedSpecifier(node.childForFieldName("path")) : undefined;
    case "cpp":
    case "cuda":
      return node.type === "preproc_include" ? quotedSpecifier(node.childForFieldName("path")) : undefined;
    case "rust":
      if (node.type === "mod_item" && !node.childForFieldName("body") && node.text.endsWith(";")) {
        const name = node.childForFieldName("name")?.text;
        if (name) return `./${name}`;
      }
      if (node.type === "use_declaration") {
        const arg = node.childForFieldName("argument");
        const path = arg && ["scoped_use_list", "use_as_clause", "use_wildcard"].includes(arg.type)
          ? arg.childForFieldName("path")?.text
          : arg?.text;
        if (path && /^(crate|super|self)::[\w:]+$/.test(path)) return path;
      }
  }
}

interface WorkspaceResolverContext {
  knownPaths: Set<string>;
  pythonModuleMap: Map<string, string>;
  tsPathAliases: Array<{ prefix: string; targetPrefix: string }>;
  tsWorkspacePackages: Map<string, string>;
  goModuleName: string | null;
  goDirToFile: Map<string, string>;
}

/** Removes JSONC comments (// and /* *\/) without touching string literals. */
function stripJsoncComments(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      if (i >= text.length) throw new SyntaxError("Unterminated JSONC block comment");
      i += 1; // land on the closing "/"; the loop step moves past it
      out += " "; // Comments separate tokens and must not concatenate them.
      continue;
    }
    out += ch;
  }
  return out;
}

/** Removes commas that directly precede a closing } or ] outside string literals. */
function stripJsoncTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

/** Parses JSONC (JSON plus comments and trailing commas), the syntax tsconfig files allow. Throws on malformed input. */
function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsoncTrailingCommas(stripJsoncComments(text.replace(/^\uFEFF/, ""))));
}

function buildWorkspaceContext(knownPaths: Set<string>, analysisRoot?: string): WorkspaceResolverContext {
  const pythonModuleMap = new Map<string, string>();
  const goDirToFile = new Map<string, string>();

  for (const p of knownPaths) {
    if (p.endsWith(".py")) {
      // Index both full path and path stripped of any ".../src/" or "src/" prefix
      const strippedSrc = p.replace(/^(?:.+?\/)?src\//, "");
      for (const rel of [p, strippedSrc]) {
        const mod = rel
          .replace(/\/__init__\.py$/, "")
          .replace(/\.py$/, "")
          .replace(/\//g, ".");
        if (mod && !pythonModuleMap.has(mod)) {
          pythonModuleMap.set(mod, p);
        }
      }
    } else if (p.endsWith(".go") && !p.endsWith("_test.go")) {
      const dir = dirname(p);
      if (!goDirToFile.has(dir)) goDirToFile.set(dir, p);
    }
  }

  const tsPathAliases: Array<{ prefix: string; targetPrefix: string }> = [];
  const tsWorkspacePackages = new Map<string, string>();
  let goModuleName: string | null = null;

  if (analysisRoot) {
    const tsconfigPath = join(analysisRoot, "tsconfig.json");
    if (existsSync(tsconfigPath)) {
      try {
        const parsed = parseJsonc(readFileSync(tsconfigPath, "utf8")) as {
          compilerOptions?: { paths?: Record<string, string[]> };
        };
        const paths = parsed?.compilerOptions?.paths ?? {};
        for (const [alias, targets] of Object.entries(paths)) {
          const target = targets[0];
          if (!target) continue;
          tsPathAliases.push({
            prefix: alias.replace(/\*$/, ""),
            targetPrefix: target.replace(/^\.\//, "").replace(/\*$/, ""),
          });
        }
      } catch (err) {
        console.warn(
          `[ast-graph] Could not parse tsconfig at ${tsconfigPath}; path aliases ignored: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    for (const group of ["packages", "libs", "apps"]) {
      const groupDir = join(analysisRoot, group);
      if (!existsSync(groupDir)) continue;
      try {
        for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const pkgJson = join(groupDir, entry.name, "package.json");
          if (!existsSync(pkgJson)) continue;
          try {
            const pkg = JSON.parse(readFileSync(pkgJson, "utf8")) as { name?: string };
            if (pkg.name) {
              tsWorkspacePackages.set(pkg.name, `${group}/${entry.name}`);
            }
          } catch {
            // Ignore malformed package.json
          }
        }
      } catch {
        // Ignore unreadable dirs
      }
    }

    const goModPath = join(analysisRoot, "go.mod");
    if (existsSync(goModPath)) {
      try {
        const modMatch = readFileSync(goModPath, "utf8").match(/^\s*module\s+(\S+)/m);
        if (modMatch?.[1]) goModuleName = modMatch[1];
      } catch {
        // Ignore
      }
    }
  }

  return { knownPaths, pythonModuleMap, tsPathAliases, tsWorkspacePackages, goModuleName, goDirToFile };
}

// NodeNext extension substitution: an explicit JS extension in an import
// specifier maps to the corresponding TypeScript source extension.
const TS_EXTENSION_SUBSTITUTIONS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

function probeTsCandidates(base: string, knownPaths: Set<string>): string | null {
  const clean = normalize(base).replace(/\\/g, "/");
  const candidates: string[] = [clean];
  for (const [jsExt, tsExts] of Object.entries(TS_EXTENSION_SUBSTITUTIONS)) {
    if (clean.endsWith(jsExt)) {
      const stem = clean.slice(0, -jsExt.length);
      for (const tsExt of tsExts) candidates.push(`${stem}${tsExt}`);
      break;
    }
  }
  candidates.push(
    `${clean}.ts`,
    `${clean}.tsx`,
    `${clean}.js`,
    `${clean}.jsx`,
    `${clean}/index.ts`,
    `${clean}/index.tsx`,
    `${clean}/index.js`,
  );
  for (const c of candidates) {
    if (knownPaths.has(c)) return c;
  }
  return null;
}

function resolveInternalImport(
  fromRelPath: string,
  spec: string,
  language: string,
  ctx: WorkspaceResolverContext,
): string | null {
  const { knownPaths } = ctx;

  if (language === "python") {
    if (spec.startsWith(".")) {
      const dots = spec.match(/^(\.+)/)?.[1]?.length ?? 1;
      const rest = spec.slice(dots).replace(/\./g, "/");
      let baseDir = dirname(fromRelPath);
      for (let i = 1; i < dots; i++) {
        baseDir = dirname(baseDir);
      }
      const targetBase = rest ? (baseDir === "." ? rest : `${baseDir}/${rest}`) : baseDir;
      for (const c of [`${targetBase}.py`, `${targetBase}/__init__.py`]) {
        const norm = normalize(c).replace(/\\/g, "/");
        if (knownPaths.has(norm)) return norm;
      }
      return null;
    }
    return ctx.pythonModuleMap.get(spec) ?? null;
  }

  if (language === "rust") {
    if (spec.startsWith("crate::") || spec.startsWith("super::") || spec.startsWith("self::")) {
      const parts = spec.split("::");
      const kind = parts[0];
      const modParts = parts.slice(1);
      let baseDir = dirname(fromRelPath);
      if (kind === "crate") {
        const srcIdx = fromRelPath.indexOf("src/");
        baseDir = srcIdx >= 0 ? fromRelPath.slice(0, srcIdx + 3) : "src";
      } else if (kind === "super") {
        baseDir = dirname(baseDir);
      }
      // Try full path or parent module (in case last segment is an item name)
      for (const sliceLen of [modParts.length, Math.max(0, modParts.length - 1)]) {
        if (sliceLen === 0) continue;
        const sub = modParts.slice(0, sliceLen).join("/");
        for (const c of [`${baseDir}/${sub}.rs`, `${baseDir}/${sub}/mod.rs`]) {
          const norm = normalize(c).replace(/\\/g, "/");
          if (knownPaths.has(norm)) return norm;
        }
      }
      return null;
    }
  }

  if (language === "go" && ctx.goModuleName && spec.startsWith(ctx.goModuleName)) {
    const sub = spec.slice(ctx.goModuleName.length).replace(/^\//, "") || ".";
    return ctx.goDirToFile.get(sub) ?? null;
  }

  if (["typescript", "tsx", "javascript"].includes(language)) {
    if (spec.startsWith(".")) {
      return probeTsCandidates(join(dirname(fromRelPath), spec), knownPaths);
    }
    for (const alias of ctx.tsPathAliases) {
      if (spec.startsWith(alias.prefix)) {
        const mapped = `${alias.targetPrefix}${spec.slice(alias.prefix.length)}`;
        const hit = probeTsCandidates(mapped, knownPaths);
        if (hit) return hit;
      }
    }
    for (const [pkgName, pkgDir] of ctx.tsWorkspacePackages) {
      if (spec === pkgName) {
        return probeTsCandidates(`${pkgDir}/src/index`, knownPaths) ?? probeTsCandidates(`${pkgDir}/index`, knownPaths);
      }
      if (spec.startsWith(`${pkgName}/`)) {
        const sub = spec.slice(pkgName.length + 1);
        return probeTsCandidates(`${pkgDir}/src/${sub}`, knownPaths) ?? probeTsCandidates(`${pkgDir}/${sub}`, knownPaths);
      }
    }
    return null;
  }

  const baseDir = dirname(fromRelPath);
  const rawJoined = normalize(join(baseDir, spec)).replace(/\\/g, "/");
  for (const c of [rawJoined, `${rawJoined}.hpp`, `${rawJoined}.h`, `${rawJoined}.cuh`, `${rawJoined}.cu`, `${rawJoined}.rs`, `${rawJoined}/mod.rs`]) {
    if (knownPaths.has(c)) return c;
  }
  return null;
}

interface AstInspection {
  craftNodes: number;
  exportedTypes: number;
  controlFlowNodes: number;
  imports: string[];
  /** Symbol key ("fn:name" / "method:name") -> callee symbol keys called in its body. */
  definitions: Map<string, Set<string>>;
  /** Callee symbol keys invoked outside any definition (module top level). */
  topLevelCallees: Set<string>;
  definitionInfo: Map<string, DefinitionInfo>;
  exportedSymbols: Set<string>;
  reExports: Array<{ name: string; specifier: string }>;
  starReExports: string[];
  routeHandlers: Set<string>;
}

/** Source line where a definition starts, collapsed and capped. */
function signatureOf(lines: string[], node: SyntaxNode): string {
  const firstLine = (lines[node.startPosition.row] ?? "").replace(/\s+/g, " ").trim();
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine;
}

function inspectAst(root: SyntaxNode, language: string): AstInspection {
  const sourceLines = root.text.split("\n");
  const imports: string[] = [];
  let craftNodes = 0;
  let exportedTypes = 0;
  let controlFlowNodes = 0;
  const definitions = new Map<string, Set<string>>();
  const topLevelCallees = new Set<string>();
  const definitionInfo = new Map<string, DefinitionInfo>();
  const ambiguous = new Set<string>();
  const tracking: ExportTracking = { exportedSymbols: new Set(), reExports: [], starReExports: [] };
  const routeHandlers = new Set<string>();

  const ensureDef = (key: string): Set<string> => {
    let callees = definitions.get(key);
    if (!callees) {
      callees = new Set();
      definitions.set(key, callees);
    }
    return callees;
  };
  const recordDefInfo = (key: string, node: SyntaxNode): void => {
    if (definitionInfo.has(key)) {
      if (definitionInfo.get(key)?.line !== node.startPosition.row + 1) ambiguous.add(key);
      return;
    }
    definitionInfo.set(key, {
      line: node.startPosition.row + 1,
      signature: signatureOf(sourceLines, node),
      complexity: 0,
    });
  };

  // Explicit stack keeps deep ASTs independent of the JS call stack.
  // Exit markers close the open-definition stack so complexity counts
  // every craft/control node inside a definition's subtree.
  interface Pending {
    node: SyntaxNode;
    currentDef: string | null;
    inClass: boolean;
    exitDef?: string;
  }
  const pending: Pending[] = [{ node: root, currentDef: null, inClass: false }];
  const openDefs: string[] = [];
  while (pending.length > 0) {
    const frame = pending.pop()!;
    if (frame.exitDef !== undefined) {
      if (openDefs[openDefs.length - 1] === frame.exitDef) openDefs.pop();
      continue;
    }
    const { node, currentDef, inClass } = frame;
    const spec = importSpecifier(node, language);
    if (spec) imports.push(spec);
    const isCraft = CRAFT_NODE_TYPES.has(node.type);
    const isControl = CONTROL_FLOW_NODE_TYPES.has(node.type);
    if (isCraft) craftNodes += 1;
    if (EXPORT_TYPE_NODES.has(node.type)) exportedTypes += 1;
    if (isControl) controlFlowNodes += 1;
    if (isCraft || isControl) {
      for (const open of openDefs) {
        const info = definitionInfo.get(open);
        if (info) info.complexity += 1;
      }
    }

    let defKey = currentDef;
    let classCtx = inClass;
    if (CLASS_CONTAINER_NODES.has(node.type)) {
      classCtx = true;
      if (CALLABLE_CONTAINER_NODES.has(node.type)) {
        const className = node.childForFieldName("name")?.text;
        if (className) {
          ensureDef(symbolKey("fn", className));
          recordDefInfo(symbolKey("fn", className), node);
        }
      }
    }
    const def = definitionOf(node, language, inClass);
    if (def) {
      defKey = symbolKey(def.kind, def.name);
      ensureDef(defKey);
      recordDefInfo(defKey, node);
      openDefs.push(defKey);
      pending.push({ node, currentDef: defKey, inClass: classCtx, exitDef: defKey });
    }
    if (CALL_NODE_TYPES.has(node.type)) {
      const callee = calleeOf(node);
      if (callee) {
        const key = symbolKey(callee.kind, callee.name);
        if (defKey) ensureDef(defKey).add(key);
        else topLevelCallees.add(key);
      }
      for (const handlerKey of routeHandlersOfCall(node, language)) {
        routeHandlers.add(handlerKey);
      }
    }
    if (node.type === "export_statement") recordExports(node, language, tracking);
    if (node.type === "decorated_definition" && node.namedChildren.some(isPythonRouteDecorator)) {
      const inner = node.namedChildren.find((c) => c.type === "function_definition");
      const innerDef = inner ? definitionOf(inner, language, inClass) : undefined;
      if (innerDef) routeHandlers.add(symbolKey(innerDef.kind, innerDef.name));
    }

    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) pending.push({ node: child, currentDef: defKey, inClass: classCtx });
    }
  }
  for (const key of ambiguous) definitionInfo.delete(key);
  return {
    craftNodes,
    exportedTypes,
    controlFlowNodes,
    imports,
    definitions,
    topLevelCallees,
    definitionInfo,
    exportedSymbols: tracking.exportedSymbols,
    reExports: tracking.reExports,
    starReExports: tracking.starReExports,
    routeHandlers,
  };
}

/** Line indices smart truncation always keeps: file header + type/class signatures with context. */
function signatureKeepIndices(lines: string[]): Set<number> {
  const keepIndices = new Set<number>();

  // Keep file header (first 40 lines)
  for (let i = 0; i < Math.min(40, lines.length); i++) keepIndices.add(i);

  // Keep type/interface/struct/class/trait signatures and 5 lines of context
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*(export\s+)?(interface|type|class|struct|trait|enum|impl|def|fn|func|template|__global__|__device__)\b/.test(line)) {
      for (let j = i; j < Math.min(lines.length, i + 6); j++) {
        keepIndices.add(j);
      }
    }
  }
  return keepIndices;
}

/** Renders kept lines with true 1-indexed numbers and elision markers between gaps. */
function renderKeptLines(lines: string[], keepIndices: Set<number>): string {
  const width = Math.max(4, String(lines.length).length);
  const out: string[] = [];
  let elidingFrom: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (keepIndices.has(i)) {
      if (elidingFrom !== null) {
        out.push(`/* [elided lines ${elidingFrom}-${i}] */`);
        elidingFrom = null;
      }
      out.push(`${String(i + 1).padStart(width, "0")} | ${lines[i]}`);
    } else if (elidingFrom === null) {
      elidingFrom = i + 1;
    }
  }
  if (elidingFrom !== null) {
    out.push(`/* [elided lines ${elidingFrom}-${lines.length}] */`);
  }
  return out.join("\n");
}

function smartTruncateFile(content: string, maxTokens: number): { numbered: string; truncated: boolean } {
  const fullNumbered = formatNumberedLines(content);
  if (countTokens(fullNumbered) <= maxTokens) {
    return { numbered: fullNumbered, truncated: false };
  }

  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const joined = renderKeptLines(lines, signatureKeepIndices(lines));
  const finalTrunc = truncateToTokens(joined, maxTokens);
  return { numbered: finalTrunc.text, truncated: true };
}

/**
 * Per-file call depth: the longest in-repo call chain hanging below any
 * symbol the file defines (its downstream height in the call graph).
 * Resolution semantics live in call-graph.ts; cycles omit DFS back edges.
 */
function computeFileCallDepths(
  callData: Map<string, FileCallData>,
  resolvedImports: Map<string, Set<string>>,
): Map<string, number> {
  const graph = buildCallGraph(callData, resolvedImports);
  const resolve = createCalleeResolver(callData, resolvedImports);
  for (const [file, data] of callData) {
    if (data.topLevelCallees.size === 0) continue;
    const edges = new Set<string>();
    for (const calleeKey of data.topLevelCallees) {
      const target = resolve(file, calleeKey);
      if (target) edges.add(target);
    }
    graph.set(nodeKey(file, "top:"), edges);
  }

  const memo = new Map<string, number>();
  const active = new Set<string>();
  const targets = (node: string) => [...(graph.get(node) ?? [])].sort();
  const orderedNodes = [...graph.keys()].sort();
  for (const root of orderedNodes) {
    if (memo.has(root)) continue;
    const stack = [{ node: root, callees: targets(root), index: 0, best: 0 }];
    active.add(root);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const callee = frame.callees[frame.index++];
      if (callee === undefined) {
        memo.set(frame.node, frame.best);
        active.delete(frame.node);
        stack.pop();
        const parent = stack[stack.length - 1];
        if (parent) parent.best = Math.max(parent.best, 1 + frame.best);
        continue;
      }
      if (active.has(callee)) continue;
      const depth = memo.get(callee);
      if (depth !== undefined) {
        frame.best = Math.max(frame.best, 1 + depth);
      } else {
        active.add(callee);
        stack.push({ node: callee, callees: targets(callee), index: 0, best: 0 });
      }
    }
  }

  const depths = new Map<string, number>();
  for (const node of orderedNodes) {
    const depth = memo.get(node) ?? 0;
    const file = node.slice(0, node.lastIndexOf("|"));
    depths.set(file, Math.max(depths.get(file) ?? 0, depth));
  }
  return depths;
}

const FUNCTION_NODE_TYPES = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
  "function_definition",
  "function_item",
  "method_declaration",
]);

const BRANCH_NODE_TYPES = new Set([
  "if_statement",
  "if_expression",
  "for_statement",
  "for_in_statement",
  "for_expression",
  "while_statement",
  "while_expression",
  "do_statement",
  "loop_expression",
  "switch_statement",
  "switch_expression",
  "conditional_expression",
  "ternary_expression",
  "catch_clause",
  "except_clause",
  "match_expression",
  "match_arm",
  "select_statement",
  "case_statement",
]);

interface FunctionSpan {
  startLine: number;
  endLine: number;
  complexity: number;
}

/** Each branch belongs to its nearest enclosing function. Visit every AST node once. */
function collectFunctions(root: SyntaxNode): FunctionSpan[] {
  const spans: FunctionSpan[] = [];
  const stack: Array<{ node: SyntaxNode; owner?: FunctionSpan | undefined }> = [{ node: root }];
  while (stack.length > 0) {
    const { node, owner: parent } = stack.pop()!;
    let owner = parent;
    if (FUNCTION_NODE_TYPES.has(node.type)) {
      owner = { startLine: node.startPosition.row, endLine: node.endPosition.row, complexity: 1 };
      spans.push(owner);
    } else if (owner && (BRANCH_NODE_TYPES.has(node.type)
      || node.type === "&&" || node.type === "||" || node.type === "and" || node.type === "or")) {
      owner.complexity++;
    }
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (child) stack.push({ node: child, owner });
    }
  }
  return spans;
}

/**
 * Chunks an oversized file to its highest-complexity functions under the cap,
 * keeping the signature context smart truncation keeps. Returns null when the
 * file has no parseable functions or none fit (caller falls back).
 */
async function chunkOversizedFile(
  file: DiscoveredFile,
  maxTokens: number,
): Promise<{ numbered: string; functionsKept: number } | null> {
  const lang = await getLanguage(file.language);
  if (!lang) return null;

  const parser = new Parser();
  try {
    parser.setLanguage(lang);
    const tree = parser.parse(file.content);
    if (!tree) return null;
    try {
      const functions = collectFunctions(tree.rootNode);
      if (functions.length === 0) return null;
      // Highest complexity first; ties break toward earlier lines (deterministic).
      functions.sort((a, b) => b.complexity - a.complexity || a.startLine - b.startLine);

      const lines = file.content.replace(/\r\n/g, "\n").split("\n");
      const keep = signatureKeepIndices(lines);
      // Incremental token accounting: rendering + tokenizing per candidate is
      // quadratic on function-dense files, so price each rendered line once.
      const width = Math.max(4, String(lines.length).length);
      const lineCosts = lines.map((line, i) => countTokens(`${String(i + 1).padStart(width, "0")} | ${line}`) + 1);
      let usedTokens = 0;
      for (const idx of keep) usedTokens += lineCosts[idx] ?? 0;

      const keptFunctions: FunctionSpan[] = [];
      for (const fn of functions) {
        let added = 0;
        for (let i = fn.startLine; i <= fn.endLine && i < lines.length; i++) {
          if (!keep.has(i)) added += lineCosts[i] ?? 0;
        }
        if (added > 0 && usedTokens + added <= maxTokens) {
          for (let i = fn.startLine; i <= fn.endLine && i < lines.length; i++) keep.add(i);
          usedTokens += added;
          keptFunctions.push(fn);
        }
      }
      if (keptFunctions.length === 0) return null;

      // The estimates omit elision markers. Bound final work even if many
      // small chunks fit the estimate but not the actual rendered budget.
      const numbered = renderKeptLines(lines, keep);
      if (countTokens(numbered) <= maxTokens) return { numbered, functionsKept: keptFunctions.length };
      const top = keptFunctions[0]!;
      const topOnly = signatureKeepIndices(lines);
      for (let i = top.startLine; i <= top.endLine && i < lines.length; i++) topOnly.add(i);
      const reduced = renderKeptLines(lines, topOnly);
      return countTokens(reduced) <= maxTokens ? { numbered: reduced, functionsKept: 1 } : null;
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}

interface PreparedCoreContent {
  numbered: string;
  truncated: boolean;
  inclusion: "whole" | "chunked" | "signature_truncated";
  functionsKept?: number;
}

/** Whole file under the cap; deepest functions when over it; smart truncation as fallback. */
async function prepareCoreFileContent(file: DiscoveredFile, maxTokens: number): Promise<PreparedCoreContent> {
  const fullNumbered = formatNumberedLines(file.content);
  if (countTokens(fullNumbered) <= maxTokens) {
    return { numbered: fullNumbered, truncated: false, inclusion: "whole" };
  }
  const chunked = await chunkOversizedFile(file, maxTokens);
  if (chunked) {
    return { numbered: chunked.numbered, truncated: true, inclusion: "chunked", functionsKept: chunked.functionsKept };
  }
  const fallback = smartTruncateFile(file.content, maxTokens);
  return { numbered: fallback.numbered, truncated: fallback.truncated, inclusion: fallback.truncated ? "signature_truncated" : "whole" };
}

/** Builds AST & dependency fan-in graph and selects top core architecture files. */
export async function extractCoreArchitectureFiles(params: {
  files: DiscoveredFile[];
  maxFiles: number;
  tokenBudget: number;
  analysisRoot?: string;
  includeCorridors?: boolean;
}): Promise<{
  selected: SignalFile[];
  coreFilePaths: Set<string>;
  fileComplexity: Map<string, number>;
  corridors: ExecutionCorridor[];
  corridorTokens: number;
}> {
  const sourceFiles = params.files.filter((f) => !f.isTest && f.language !== "markdown");
  if (sourceFiles.length === 0 || params.maxFiles <= 0 || params.tokenBudget <= 0) {
    return { selected: [], coreFilePaths: new Set(), fileComplexity: new Map(), corridors: [], corridorTokens: 0 };
  }
  // Test files are parsed only so corridor entrypoint detection can see
  // which source symbols integration tests exercise; they contribute no
  // fan-in or file stats, so core scoring is unchanged by their presence.
  const testFiles = params.files.filter((f) => f.isTest && f.language !== "markdown");

  const knownPaths = new Set(sourceFiles.map((f) => f.relPath));
  const testPaths = new Set(testFiles.map((f) => f.relPath));
  const resolverCtx = buildWorkspaceContext(knownPaths, params.analysisRoot);
  const testResolverCtx = buildWorkspaceContext(
    new Set([...knownPaths, ...testPaths]),
    params.analysisRoot,
  );
  const fanInCount = new Map<string, number>();

  await ensureParserInit();
  const parser = new Parser();
  const fileStats = new Map<
    string,
    { craftNodes: number; exportedTypes: number; controlFlowNodes: number }
  >();
  const callData = new Map<string, FileCallData>();
  const resolvedImports = new Map<string, Set<string>>();
  try {
    for (const file of [...sourceFiles, ...testFiles]) {
      const isTest = testPaths.has(file.relPath);
      const lang = await getLanguage(file.language);
      if (!lang) continue;
      parser.setLanguage(lang);
      const tree = parser.parse(file.content);
      if (!tree) continue;
      try {
        const inspection = inspectAst(tree.rootNode, file.language);
        if (!isTest) {
          fileStats.set(file.relPath, {
            craftNodes: inspection.craftNodes,
            exportedTypes: inspection.exportedTypes,
            controlFlowNodes: inspection.controlFlowNodes,
          });
        }
        callData.set(file.relPath, {
          definitions: inspection.definitions,
          topLevelCallees: inspection.topLevelCallees,
          definitionInfo: inspection.definitionInfo,
          exportedSymbols: inspection.exportedSymbols,
          reExports: inspection.reExports,
          starReExports: inspection.starReExports,
          routeHandlers: inspection.routeHandlers,
        });
        const seenTargets = new Set<string>();
        for (const spec of inspection.imports) {
          const target = resolveInternalImport(
            file.relPath,
            spec,
            file.language,
            isTest ? testResolverCtx : resolverCtx,
          );
          if (target && target !== file.relPath && !seenTargets.has(target)) {
            seenTargets.add(target);
            if (!isTest) fanInCount.set(target, (fanInCount.get(target) ?? 0) + 1);
          }
        }
        resolvedImports.set(file.relPath, seenTargets);
      } finally {
        tree.delete();
      }
    }
  } finally {
    parser.delete();
  }

  // Call-depth scoring keeps its source-only inputs exactly; corridor
  // tracing sees the merged graph (test files resolve into sources).
  const sourceCallData = new Map([...callData].filter(([file]) => knownPaths.has(file)));
  const sourceResolved = new Map([...resolvedImports].filter(([file]) => knownPaths.has(file)));
  const fileCallDepths = computeFileCallDepths(sourceCallData, sourceResolved);

  // Corridors are traced before selection so their rendered tokens come
  // out of this stage's budget: files + corridors stay within tokenBudget,
  // and a corridor-less run selects exactly as before.
  const traced = params.includeCorridors === false ? [] : traceExecutionCorridors({
    callData,
    resolvedImports,
    sourceFiles: knownPaths,
    testFiles: testPaths,
    knownPaths,
    analysisRoot: params.analysisRoot,
  });
  let corridorTokens = 0;
  const corridors = traced.filter((corridor, i) => {
    const cost = countTokens(formatCorridorBlock(corridor, i + 1));
    if (corridorTokens + cost > params.tokenBudget) return false;
    corridorTokens += cost;
    return true;
  });
  const selectionBudget = Math.max(0, params.tokenBudget - corridorTokens);

  const scored: Array<{
    file: DiscoveredFile;
    score: number;
    fanIn: number;
    craftDensity: number;
    callDepth: number;
    exportedTypes: number;
    typePenalty: number;
    boilerplatePenalty: number;
  }> = [];
  const fileComplexity = new Map<string, number>();
  for (const f of sourceFiles) {
    const stats = fileStats.get(f.relPath) ?? { craftNodes: 0, exportedTypes: 0, controlFlowNodes: 0 };
    let craftNodes = stats.craftNodes;
    const exportedTypes = stats.exportedTypes;
    // Logic density is AST-derived only (control flow + craft nodes);
    // keyword-regex craft hits below feed craftDensity, not this gate.
    const logicNodes = stats.controlFlowNodes + stats.craftNodes;
    const regex = CRAFT_KEYWORDS[f.language];
    if (regex) {
      craftNodes += f.content.match(regex)?.length ?? 0;
    }
    if (f.language === "python") {
      craftNodes += (f.content.match(PYTHON_ML_SYSTEMS_PRIMITIVES)?.length ?? 0) * 2;
    }

    const fanIn = fanInCount.get(f.relPath) ?? 0;
    const craftDensity = f.loc > 0 ? (craftNodes / f.loc) * 100 : 0;
    const callDepth = fileCallDepths.get(f.relPath) ?? 0;
    fileComplexity.set(f.relPath, craftDensity);

    let boilerplatePenalty = 0;
    const nonEmptyLines = f.content.split("\n").filter((l) => l.trim().length > 0);
    const reExportLines = nonEmptyLines.filter((l) => /^\s*export\s+(\*|\{[^}]+\})\s+from\b/.test(l)).length;
    if (nonEmptyLines.length > 0 && reExportLines / nonEmptyLines.length > 0.6) {
      boilerplatePenalty = 4.0;
    }

    const isI18nPath =
      /(^|\/)(i18n|locales?|translations?)\//i.test(f.relPath) ||
      /(messages|strings|translations|i18n)\.(ts|tsx|js|jsx|py)$/i.test(f.relPath);
    const stringDictLines = nonEmptyLines.filter((l) => /^\s*['"\w.-]+\s*:\s*['"`]/.test(l)).length;
    const isStringDictHeavy = nonEmptyLines.length >= 15 && stringDictLines / nonEmptyLines.length > 0.65;
    if (isI18nPath || isStringDictHeavy) {
      boilerplatePenalty = Math.max(boilerplatePenalty, 30.0);
    }

    // Exported types only signal architecture when the file also contains
    // logic. Type-declaration files (several exported types, no control
    // flow or craft nodes) are penalized instead of rewarded; files with
    // real logic keep a reduced type bonus.
    const isTypeOnly = exportedTypes >= 3 && logicNodes === 0;
    const typePenalty = isTypeOnly ? 3.0 : 0;
    const typeTerm = isTypeOnly ? -typePenalty : 0.75 * Math.log(1 + exportedTypes);

    const score =
      3.0 * Math.log(1 + fanIn) +
      2.0 * Math.min(craftDensity, 10) +
      2.0 * Math.log(1 + callDepth) +
      typeTerm -
      0.5 * boilerplatePenalty;

    scored.push({
      file: f,
      score,
      fanIn,
      craftDensity,
      callDepth,
      exportedTypes,
      typePenalty,
      boilerplatePenalty,
    });
  }

  scored.sort((a, b) => b.score - a.score);

  const selected: SignalFile[] = [];
  const coreFilePaths = new Set<string>();
  let usedTokens = 0;

  for (const item of scored) {
    if (selected.length >= params.maxFiles) break;
    const remaining = selectionBudget - usedTokens;
    if (remaining < 300) break;

    const perFileCap = Math.min(remaining, 4000);
    const prepared = await prepareCoreFileContent(item.file, perFileCap);
    const tokenCount = countTokens(prepared.numbered);
    if (tokenCount <= 0) continue;

    selected.push({
      path: item.file.relPath,
      bucket: "core_architecture",
      language: item.file.language,
      score: item.score,
      fanIn: item.fanIn,
      scoreBreakdown: {
        fanIn: item.fanIn,
        craftDensity: item.craftDensity,
        callDepth: item.callDepth,
        exportedTypes: item.exportedTypes,
        typePenalty: item.typePenalty,
        boilerplatePenalty: item.boilerplatePenalty,
      },
      tokenCount,
      truncated: prepared.truncated,
      numberedContent: prepared.numbered,
      inclusion: prepared.inclusion,
      ...(prepared.functionsKept !== undefined ? { functionsKept: prepared.functionsKept } : {}),
    });
    coreFilePaths.add(item.file.relPath);
    usedTokens += tokenCount;
  }

  return { selected, coreFilePaths, fileComplexity, corridors, corridorTokens };
}
