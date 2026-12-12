import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import Parser, { type SyntaxNode } from "web-tree-sitter";
import type { DiscoveredFile } from "../01-ingest";
import type { SignalFile } from "../../schemas/signal-bundle";
import { countTokens, formatNumberedLines, truncateToTokens } from "../../core/tokens";
import { EMBEDDED_GRAMMARS } from "../../core/embedded-assets";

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

async function ensureParserInit(): Promise<void> {
  if (!parserInitialized) {
    await Parser.init();
    parserInitialized = true;
  }
}

async function getLanguage(lang: string): Promise<Parser.Language | null> {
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

function inspectAst(root: SyntaxNode, language: string): { craftNodes: number; exportedTypes: number; imports: string[] } {
  const imports: string[] = [];
  let craftNodes = 0;
  let exportedTypes = 0;
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const spec = importSpecifier(node, language);
    if (spec) imports.push(spec);
    if (CRAFT_NODE_TYPES.has(node.type)) craftNodes += 1;
    if (EXPORT_TYPE_NODES.has(node.type)) exportedTypes += 1;
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
  return { craftNodes, exportedTypes, imports };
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

/** Cyclomatic-style complexity: 1 + branch/loop/boolean-operator count in the subtree. */
function complexityOf(node: SyntaxNode): number {
  let branches = 0;
  const stack: SyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (BRANCH_NODE_TYPES.has(current.type)) branches += 1;
    if (current.type === "&&" || current.type === "||" || current.type === "and" || current.type === "or") {
      branches += 1;
    }
    for (let i = 0; i < current.childCount; i++) {
      const child = current.child(i);
      if (child) stack.push(child);
    }
  }
  return 1 + branches;
}

function collectFunctions(root: SyntaxNode): FunctionSpan[] {
  const spans: FunctionSpan[] = [];
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (FUNCTION_NODE_TYPES.has(node.type)) {
      spans.push({
        startLine: node.startPosition.row,
        endLine: node.endPosition.row,
        complexity: complexityOf(node),
      });
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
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
        if (usedTokens + added <= maxTokens) {
          for (let i = fn.startLine; i <= fn.endLine && i < lines.length; i++) keep.add(i);
          usedTokens += added;
          keptFunctions.push(fn);
        }
      }
      if (keptFunctions.length === 0) return null;

      // Line-cost sums ignore elision markers; verify against the real render
      // and drop lowest-ranked functions until the cap truly holds.
      let numbered = renderKeptLines(lines, keep);
      while (countTokens(numbered) > maxTokens && keptFunctions.length > 0) {
        const droppedFn = keptFunctions.pop()!;
        const signatureKeep = signatureKeepIndices(lines);
        const stillCovered = (idx: number) =>
          signatureKeep.has(idx) || keptFunctions.some((fn) => idx >= fn.startLine && idx <= fn.endLine);
        for (let i = droppedFn.startLine; i <= droppedFn.endLine && i < lines.length; i++) {
          if (!stillCovered(i)) keep.delete(i);
        }
        numbered = renderKeptLines(lines, keep);
      }
      if (keptFunctions.length === 0) return null;
      return { numbered, functionsKept: keptFunctions.length };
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
  inclusion: "whole" | "chunked";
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
  return { numbered: fallback.numbered, truncated: fallback.truncated, inclusion: "whole" };
}

/** Builds AST & dependency fan-in graph and selects top core architecture files. */
export async function extractCoreArchitectureFiles(params: {
  files: DiscoveredFile[];
  maxFiles: number;
  tokenBudget: number;
  analysisRoot?: string;
}): Promise<{ selected: SignalFile[]; coreFilePaths: Set<string> }> {
  const sourceFiles = params.files.filter((f) => !f.isTest && f.language !== "markdown");
  if (sourceFiles.length === 0 || params.maxFiles <= 0 || params.tokenBudget <= 0) {
    return { selected: [], coreFilePaths: new Set() };
  }

  const knownPaths = new Set(sourceFiles.map((f) => f.relPath));
  const resolverCtx = buildWorkspaceContext(knownPaths, params.analysisRoot);
  const fanInCount = new Map<string, number>();

  await ensureParserInit();
  const parser = new Parser();
  const fileStats = new Map<string, { craftNodes: number; exportedTypes: number }>();
  try {
    for (const file of sourceFiles) {
      const lang = await getLanguage(file.language);
      if (!lang) continue;
      parser.setLanguage(lang);
      const tree = parser.parse(file.content);
      if (!tree) continue;
      try {
        const { imports, craftNodes, exportedTypes } = inspectAst(tree.rootNode, file.language);
        fileStats.set(file.relPath, { craftNodes, exportedTypes });
        const seenTargets = new Set<string>();
        for (const spec of imports) {
          const target = resolveInternalImport(file.relPath, spec, file.language, resolverCtx);
          if (target && target !== file.relPath && !seenTargets.has(target)) {
            seenTargets.add(target);
            fanInCount.set(target, (fanInCount.get(target) ?? 0) + 1);
          }
        }
      } finally {
        tree.delete();
      }
    }
  } finally {
    parser.delete();
  }

  const scored: Array<{ file: DiscoveredFile; score: number; fanIn: number }> = [];
  for (const f of sourceFiles) {
    let { craftNodes, exportedTypes } = fileStats.get(f.relPath) ?? { craftNodes: 0, exportedTypes: 0 };
    const regex = CRAFT_KEYWORDS[f.language];
    if (regex) {
      craftNodes += f.content.match(regex)?.length ?? 0;
    }
    if (f.language === "python") {
      craftNodes += (f.content.match(PYTHON_ML_SYSTEMS_PRIMITIVES)?.length ?? 0) * 2;
    }

    const fanIn = fanInCount.get(f.relPath) ?? 0;
    const craftDensity = f.loc > 0 ? (craftNodes / f.loc) * 100 : 0;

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

    const score =
      3.0 * Math.log(1 + fanIn) +
      2.0 * Math.min(craftDensity, 10) +
      1.5 * Math.log(1 + exportedTypes) -
      0.5 * boilerplatePenalty;

    scored.push({ file: f, score, fanIn });
  }

  scored.sort((a, b) => b.score - a.score);

  const selected: SignalFile[] = [];
  const coreFilePaths = new Set<string>();
  let usedTokens = 0;

  for (const item of scored) {
    if (selected.length >= params.maxFiles) break;
    const remaining = params.tokenBudget - usedTokens;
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
      tokenCount,
      truncated: prepared.truncated,
      numberedContent: prepared.numbered,
      inclusion: prepared.inclusion,
      ...(prepared.functionsKept !== undefined ? { functionsKept: prepared.functionsKept } : {}),
    });
    coreFilePaths.add(item.file.relPath);
    usedTokens += tokenCount;
  }

  return { selected, coreFilePaths };
}
