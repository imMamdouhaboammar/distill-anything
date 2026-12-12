import Parser, { type SyntaxNode } from "web-tree-sitter";
import type { DiscoveredFile } from "../01-ingest";
import type {
  TypeInvariant,
  TypeInvariantKind,
  TypeInvariantsSection,
} from "../../schemas/signal-bundle";
import { countTokens } from "../../core/tokens";
import { ensureParserInit, getLanguage } from "./ast-graph";

/**
 * Type-level invariant mining: deterministic detection of design invariants
 * that live in type structure rather than function bodies — state machines,
 * phantom/branded types, sealed hierarchies, and validated newtypes.
 *
 * Detection is structural (tree-sitter shapes), not program analysis: rules
 * key on declaration forms plus the transition/validation sites that make
 * the invariant real, so a bare enum with no transitions is not a state
 * machine and a bare wrapper with no validating constructor is not a
 * validated newtype. Every item carries verbatim declaration lines and
 * related site lines so the miner can cite them under the same disk
 * grounding rules as source files.
 *
 * This complements core-file scoring (#190): type-only files stay penalized
 * as bundle filler, while their invariant structure is extracted here as
 * evidence without spending core slots on declaration dumps.
 *
 * Parse trees are deleted after each file, so collectors extract plain
 * data (lines, evidence, boolean predicates) while the tree is alive and
 * cross-file resolution runs on that data only.
 */

const MAX_INVARIANTS = 24;
const MAX_SECTION_TOKENS = 3000;
const MAX_EVIDENCE_LINES = 12;
const MAX_SITES = 3;

interface Site {
  file: string;
  line: number;
  text: string;
}

/** Plain-data declaration reference extracted while the parse tree lives. */
interface DeclRef {
  line: number;
  evidence: string[];
  startRow: number;
  endRow: number;
}

interface Candidate {
  kind: TypeInvariantKind;
  name: string;
  file: DiscoveredFile;
  decl: DeclRef;
  sites: Site[];
}

interface EnumDecl {
  name: string;
  file: DiscoveredFile;
  decl: DeclRef;
  variants: Array<{ name: string; hasData: boolean }>;
}

interface FnDecl {
  name: string;
  file: DiscoveredFile;
  line: number;
  returnText: string;
  /** Body contains a match/switch node for the file's language. */
  hasSwitch: boolean;
  /** Body contains a throw or if node (validating-factory signal). */
  hasThrowOrIf: boolean;
}

interface InterfaceDecl {
  name: string;
  file: DiscoveredFile;
  decl: DeclRef;
  /** Property name -> string-literal type text, for discriminated unions. */
  literalProps: Map<string, string>;
}

const KIND_PRIORITY: Record<TypeInvariantKind, number> = {
  state_machine: 0,
  sealed_hierarchy: 1,
  validated_newtype: 2,
  phantom_type: 3,
};

const SWITCH_NODE_TYPES: Record<string, Set<string>> = {
  rust: new Set(["match_expression"]),
  typescript: new Set(["switch_statement"]),
  tsx: new Set(["switch_statement"]),
  javascript: new Set(["switch_statement"]),
  python: new Set(["match_statement"]),
  go: new Set(["expression_switch_statement", "type_switch_statement"]),
  cpp: new Set(["switch_statement"]),
  cuda: new Set(["switch_statement"]),
};

const THROW_OR_IF_TYPES = new Set(["throw_statement", "if_statement"]);

function field(node: SyntaxNode, name: string): SyntaxNode | null {
  return node.childForFieldName(name);
}

function namedChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child) out.push(child);
  }
  return out;
}

function childrenOfType(node: SyntaxNode, type: string): SyntaxNode[] {
  return namedChildren(node).filter((c) => c.type === type);
}

function findAll(node: SyntaxNode, type: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.type === type) out.push(current);
    for (let i = current.namedChildCount - 1; i >= 0; i--) {
      const child = current.namedChild(i);
      if (child) stack.push(child);
    }
  }
  return out;
}

function subtreeHas(node: SyntaxNode | null, types: Set<string>): boolean {
  if (!node) return false;
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (types.has(current.type)) return true;
    for (let i = current.namedChildCount - 1; i >= 0; i--) {
      const child = current.namedChild(i);
      if (child) stack.push(child);
    }
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWord(text: string, name: string): boolean {
  return new RegExp(`\\b${escapeRegExp(name)}\\b`).test(text);
}

function linesOf(file: DiscoveredFile): string[] {
  return file.content.replace(/\r\n/g, "\n").split("\n");
}

function declRef(file: DiscoveredFile, node: SyntaxNode): DeclRef {
  const lines = linesOf(file);
  const start = node.startPosition.row;
  const end = Math.min(node.endPosition.row, start + MAX_EVIDENCE_LINES - 1);
  return {
    line: start + 1,
    evidence: lines.slice(start, end + 1),
    startRow: start,
    endRow: node.endPosition.row,
  };
}

function siteOf(file: DiscoveredFile, node: SyntaxNode): Site {
  const row = node.startPosition.row;
  return { file: file.relPath, line: row + 1, text: linesOf(file)[row] ?? "" };
}

function usageSites(file: DiscoveredFile, name: string, decl: DeclRef): Site[] {
  const lines = linesOf(file);
  const sites: Site[] = [];
  for (let i = 0; i < lines.length && sites.length < MAX_SITES; i++) {
    if (i >= decl.startRow && i <= decl.endRow) continue;
    if (containsWord(lines[i] ?? "", name)) {
      sites.push({ file: file.relPath, line: i + 1, text: lines[i] ?? "" });
    }
  }
  return sites;
}

/** Generic parameter names from a type_parameters node (grammar shapes vary). */
function typeParamNames(paramsNode: SyntaxNode | null): string[] {
  if (!paramsNode) return [];
  const names: string[] = [];
  for (const child of namedChildren(paramsNode)) {
    if (child.type === "type_identifier" || child.type === "identifier") {
      names.push(child.text);
    } else {
      const name = field(child, "name")?.text;
      if (name) names.push(name);
    }
  }
  return names;
}

function fnDecl(
  file: DiscoveredFile,
  node: SyntaxNode,
  returnText: string,
  body: SyntaxNode | null,
): FnDecl {
  return {
    name: field(node, "name")?.text ?? "",
    file,
    line: node.startPosition.row + 1,
    returnText,
    hasSwitch: subtreeHas(body, SWITCH_NODE_TYPES[file.language] ?? new Set<string>()),
    hasThrowOrIf: subtreeHas(body, THROW_OR_IF_TYPES),
  };
}

function fnSite(fn: FnDecl): Site {
  return { file: fn.file.relPath, line: fn.line, text: linesOf(fn.file)[fn.line - 1] ?? "" };
}

// ---------------------------------------------------------------------------
// Per-language collectors. Each returns immediate candidates plus registry
// entries (enums, functions, interfaces) resolved across files afterwards.
// All SyntaxNode access happens here, while the file's tree is alive.
// ---------------------------------------------------------------------------

interface FileFacts {
  enums: EnumDecl[];
  functions: FnDecl[];
  interfaces: InterfaceDecl[];
  candidates: Candidate[];
  /** Rust matches kept for sealed-hierarchy exhaustiveness checks. */
  rustMatches: Array<{ file: DiscoveredFile; line: number; armPatterns: string[] }>;
  /** Rust impl blocks: base type name -> associated functions. */
  rustImpls: Map<string, FnDecl[]>;
  /** Rust single-field tuple structs pending impl validation lookup. */
  rustTupleStructs: Array<{ name: string; file: DiscoveredFile; decl: DeclRef }>;
  /** TS branded aliases pending factory lookup. */
  tsBranded: Array<{ name: string; file: DiscoveredFile; decl: DeclRef }>;
  /** TS union aliases pending discriminated-union resolution. */
  tsUnions: Array<{ name: string; file: DiscoveredFile; decl: DeclRef; members: string[] }>;
  /** Go primitive defined types pending constructor lookup. */
  goPrimitives: Array<{ name: string; file: DiscoveredFile; decl: DeclRef }>;
  /** Go iota const groups pending transition lookup. */
  goConstEnums: Array<{ name: string; file: DiscoveredFile; decl: DeclRef; variants: number }>;
  /** Python ABC/Protocol bases pending subclass lookup. */
  pyAbstractBases: Array<{ name: string; file: DiscoveredFile; decl: DeclRef }>;
  pyClasses: Array<{ name: string; file: DiscoveredFile; decl: DeclRef; superclasses: string }>;
}

function emptyFacts(): FileFacts {
  return {
    enums: [],
    functions: [],
    interfaces: [],
    candidates: [],
    rustMatches: [],
    rustImpls: new Map(),
    rustTupleStructs: [],
    tsBranded: [],
    tsUnions: [],
    goPrimitives: [],
    goConstEnums: [],
    pyAbstractBases: [],
    pyClasses: [],
  };
}

function collectRust(file: DiscoveredFile, root: SyntaxNode, facts: FileFacts): void {
  for (const node of findAll(root, "enum_item")) {
    const name = field(node, "name")?.text;
    const body = field(node, "body");
    if (!name || !body) continue;
    const variants = childrenOfType(body, "enum_variant").map((v) => ({
      name: field(v, "name")?.text ?? "",
      hasData: field(v, "body") !== null,
    }));
    facts.enums.push({ name, file, decl: declRef(file, node), variants });
  }

  for (const node of findAll(root, "struct_item")) {
    const name = field(node, "name")?.text;
    if (!name) continue;
    const body = field(node, "body");
    const decl = declRef(file, node);
    const params = typeParamNames(field(node, "type_parameters"));
    if (params.length > 0 && body) {
      const fieldTypes =
        body.type === "field_declaration_list"
          ? childrenOfType(body, "field_declaration").map((f) => field(f, "type")?.text ?? "")
          : namedChildren(body)
              .filter((c) => c.type !== "visibility_modifier")
              .map((c) => c.text);
      // A parameter carried only by PhantomData<...> (or not at all) is a
      // phantom: it constrains the API without storing data.
      const phantom = params.some((param) =>
        fieldTypes.every((t) => !containsWord(t.replace(/PhantomData\s*<[^>]*>/g, ""), param)),
      );
      if (phantom) {
        facts.candidates.push({ kind: "phantom_type", name, file, decl, sites: usageSites(file, name, decl) });
      }
    }
    if (body?.type === "ordered_field_declaration_list") {
      const typeChildren = namedChildren(body).filter((c) => c.type !== "visibility_modifier");
      if (typeChildren.length === 1) {
        facts.rustTupleStructs.push({ name, file, decl });
      }
    }
  }

  for (const node of findAll(root, "impl_item")) {
    const typeText = field(node, "type")?.text ?? "";
    const baseName = typeText.split("<")[0]?.trim() ?? "";
    const body = field(node, "body");
    if (!baseName || !body) continue;
    const fns = childrenOfType(body, "function_item").map((fn) =>
      fnDecl(file, fn, field(fn, "return_type")?.text ?? "", field(fn, "body")),
    );
    const existing = facts.rustImpls.get(baseName) ?? [];
    facts.rustImpls.set(baseName, [...existing, ...fns]);
  }

  for (const node of findAll(root, "function_item")) {
    facts.functions.push(fnDecl(file, node, field(node, "return_type")?.text ?? "", field(node, "body")));
  }
  for (const node of findAll(root, "match_expression")) {
    const body = field(node, "body");
    if (!body) continue;
    const armPatterns = childrenOfType(body, "match_arm").map(
      (arm) => field(arm, "pattern")?.text.trim() ?? "",
    );
    facts.rustMatches.push({ file, line: node.startPosition.row + 1, armPatterns });
  }
}

function collectTypeScript(file: DiscoveredFile, root: SyntaxNode, facts: FileFacts): void {
  for (const node of findAll(root, "interface_declaration")) {
    const name = field(node, "name")?.text;
    const body = field(node, "body");
    if (!name || !body) continue;
    const decl = declRef(file, node);
    const literalProps = new Map<string, string>();
    for (const prop of childrenOfType(body, "property_signature")) {
      const propName = field(prop, "name")?.text;
      const typeNode = field(prop, "type");
      const literal = typeNode ? findAll(typeNode, "literal_type")[0] : undefined;
      if (propName && literal) literalProps.set(propName, literal.text);
    }
    facts.interfaces.push({ name, file, decl, literalProps });
    const params = typeParamNames(field(node, "type_parameters"));
    if (params.some((p) => !containsWord(body.text, p))) {
      facts.candidates.push({ kind: "phantom_type", name, file, decl, sites: usageSites(file, name, decl) });
    }
  }

  for (const node of findAll(root, "type_alias_declaration")) {
    const name = field(node, "name")?.text;
    const value = field(node, "value");
    if (!name || !value) continue;
    const decl = declRef(file, node);
    if (value.type === "intersection_type") {
      const branded = namedChildren(value).some((child) => {
        if (child.type !== "object_type") return false;
        return childrenOfType(child, "property_signature").some((prop) => {
          const propName = field(prop, "name")?.text ?? "";
          const typeText = field(prop, "type")?.text ?? "";
          return /brand/i.test(propName) || typeText.includes("unique symbol");
        });
      });
      if (branded) facts.tsBranded.push({ name, file, decl });
    } else if (value.type === "union_type") {
      const members = namedChildren(value)
        .filter((c) => c.type === "type_identifier")
        .map((c) => c.text);
      if (members.length >= 2) facts.tsUnions.push({ name, file, decl, members });
    }
    const params = typeParamNames(field(node, "type_parameters"));
    if (params.some((p) => !containsWord(value.text, p))) {
      facts.candidates.push({ kind: "phantom_type", name, file, decl, sites: usageSites(file, name, decl) });
    }
  }

  for (const node of findAll(root, "enum_declaration")) {
    const name = field(node, "name")?.text;
    const body = field(node, "body");
    if (!name || !body) continue;
    const variants = namedChildren(body).map((member) => ({
      name: field(member, "name")?.text ?? member.text,
      hasData: false,
    }));
    facts.enums.push({ name, file, decl: declRef(file, node), variants });
  }

  for (const type of ["function_declaration", "method_definition"]) {
    for (const node of findAll(root, type)) {
      facts.functions.push(
        fnDecl(file, node, field(node, "return_type")?.text ?? "", field(node, "body")),
      );
    }
  }
}

function collectPython(file: DiscoveredFile, root: SyntaxNode, facts: FileFacts): void {
  for (const node of findAll(root, "class_definition")) {
    const name = field(node, "name")?.text;
    const body = field(node, "body");
    if (!name || !body) continue;
    const decl = declRef(file, node);
    const superclasses = field(node, "superclasses")?.text ?? "";
    facts.pyClasses.push({ name, file, decl, superclasses });

    if (/\b(Enum|IntEnum|StrEnum|Flag|IntFlag)\b/.test(superclasses)) {
      const variants = childrenOfType(body, "expression_statement")
        .flatMap((stmt) => childrenOfType(stmt, "assignment"))
        .map((assign) => ({ name: field(assign, "left")?.text ?? "", hasData: false }))
        .filter((v) => v.name.length > 0);
      facts.enums.push({ name, file, decl, variants });
    }
    if (/\b(ABC|Protocol)\b/.test(superclasses)) {
      facts.pyAbstractBases.push({ name, file, decl });
    }
    const init = childrenOfType(body, "function_definition").find(
      (fn) => field(fn, "name")?.text === "__init__",
    );
    if (init && subtreeHas(field(init, "body"), new Set(["raise_statement"]))) {
      facts.candidates.push({
        kind: "validated_newtype",
        name,
        file,
        decl,
        sites: [siteOf(file, init)],
      });
    }
  }

  for (const node of findAll(root, "assignment")) {
    const right = field(node, "right");
    const left = field(node, "left");
    if (!right || !left || right.type !== "call") continue;
    const fnText = field(right, "function")?.text ?? "";
    if (fnText === "NewType" || fnText.endsWith(".NewType")) {
      const decl = declRef(file, node);
      facts.candidates.push({
        kind: "phantom_type",
        name: left.text,
        file,
        decl,
        sites: usageSites(file, left.text, decl),
      });
    }
  }

  for (const node of findAll(root, "function_definition")) {
    facts.functions.push(
      fnDecl(file, node, field(node, "return_type")?.text ?? "", field(node, "body")),
    );
  }
}

const GO_PRIMITIVES = new Set([
  "string", "bool", "byte", "rune",
  "int", "int8", "int16", "int32", "int64",
  "uint", "uint8", "uint16", "uint32", "uint64", "uintptr",
  "float32", "float64",
]);

function collectGo(file: DiscoveredFile, root: SyntaxNode, facts: FileFacts): void {
  const declaredTypes = new Set<string>();
  for (const node of findAll(root, "type_spec")) {
    const name = field(node, "name")?.text;
    const typeNode = field(node, "type");
    if (!name || !typeNode) continue;
    declaredTypes.add(name);
    const decl = declRef(file, node);

    if (typeNode.type === "interface_type") {
      // An unexported method seals the interface: only same-package types
      // can implement it, closing the hierarchy.
      const methodNodes = namedChildren(typeNode).filter(
        (c) => c.type === "method_spec" || c.type === "method_elem",
      );
      const sealed = methodNodes.some((m) => {
        const methodName = field(m, "name")?.text ?? "";
        return /^[a-z]/.test(methodName);
      });
      if (sealed) {
        facts.candidates.push({
          kind: "sealed_hierarchy",
          name,
          file,
          decl,
          sites: usageSites(file, name, decl),
        });
      }
    }
    if (typeNode.type === "type_identifier" && GO_PRIMITIVES.has(typeNode.text)) {
      facts.goPrimitives.push({ name, file, decl });
    }
    const paramsNode = field(node, "type_parameters");
    if (paramsNode && typeNode.type === "struct_type") {
      const params = childrenOfType(paramsNode, "type_parameter_declaration")
        .map((declNode) => field(declNode, "name")?.text ?? "")
        .filter((p) => p.length > 0);
      const fieldList = childrenOfType(typeNode, "field_declaration_list")[0];
      const fieldTypes = fieldList
        ? childrenOfType(fieldList, "field_declaration").map((f) => field(f, "type")?.text ?? "")
        : [];
      if (params.some((p) => fieldTypes.every((t) => !containsWord(t, p)))) {
        facts.candidates.push({ kind: "phantom_type", name, file, decl, sites: usageSites(file, name, decl) });
      }
    }
  }

  for (const node of findAll(root, "const_declaration")) {
    const counts = new Map<string, number>();
    let currentType: string | null = null;
    for (const spec of childrenOfType(node, "const_spec")) {
      const specType = field(spec, "type")?.text;
      if (specType) currentType = specType;
      if (currentType) counts.set(currentType, (counts.get(currentType) ?? 0) + 1);
    }
    for (const [typeName, variants] of counts) {
      if (variants >= 2 && declaredTypes.has(typeName)) {
        facts.goConstEnums.push({ name: typeName, file, decl: declRef(file, node), variants });
      }
    }
  }

  for (const type of ["function_declaration", "method_declaration"]) {
    for (const node of findAll(root, type)) {
      facts.functions.push(
        fnDecl(file, node, field(node, "result")?.text ?? "", field(node, "body")),
      );
    }
  }
}

function collectCpp(file: DiscoveredFile, root: SyntaxNode, facts: FileFacts): void {
  for (const node of findAll(root, "enum_specifier")) {
    const name = field(node, "name")?.text;
    const body = field(node, "body");
    if (!name || !body) continue;
    const variants = childrenOfType(body, "enumerator").map((e) => ({
      name: field(e, "name")?.text ?? e.text,
      hasData: false,
    }));
    facts.enums.push({ name, file, decl: declRef(file, node), variants });
  }

  for (const node of findAll(root, "alias_declaration")) {
    const name = field(node, "name")?.text;
    const typeText = field(node, "type")?.text ?? "";
    if (!name) continue;
    const variantMatch = /std::variant\s*<([\s\S]*)>/.exec(typeText);
    if (!variantMatch) continue;
    const args = (variantMatch[1] ?? "").split(",").filter((a) => a.trim().length > 0);
    if (args.length < 2) continue;
    const visitSites = findAll(root, "call_expression")
      .filter((call) => (field(call, "function")?.text ?? "").endsWith("visit"))
      .slice(0, MAX_SITES)
      .map((call) => siteOf(file, call));
    if (visitSites.length > 0) {
      facts.candidates.push({ kind: "sealed_hierarchy", name, file, decl: declRef(file, node), sites: visitSites });
    }
  }

  for (const node of findAll(root, "template_declaration")) {
    const paramsNode = field(node, "parameters");
    const wrapped = namedChildren(node).find(
      (c) => c.type === "class_specifier" || c.type === "struct_specifier",
    );
    if (!paramsNode || !wrapped) continue;
    const name = field(wrapped, "name")?.text;
    const body = field(wrapped, "body");
    if (!name || !body) continue;
    const decl = declRef(file, wrapped);
    const params = childrenOfType(paramsNode, "type_parameter_declaration")
      .map((declNode) => field(declNode, "name")?.text ?? "")
      .filter((p) => p.length > 0);
    const fieldTypes = childrenOfType(body, "field_declaration").map(
      (f) => field(f, "type")?.text ?? "",
    );
    if (params.some((p) => fieldTypes.every((t) => !containsWord(t, p)))) {
      facts.candidates.push({ kind: "phantom_type", name, file, decl, sites: usageSites(file, name, decl) });
    }
  }

  for (const node of findAll(root, "class_specifier")) {
    const name = field(node, "name")?.text;
    const body = field(node, "body");
    if (!name || !body) continue;
    const fields = childrenOfType(body, "field_declaration");
    if (fields.length !== 1) continue;
    const ctor = childrenOfType(body, "function_definition").find((fn) => {
      const declarator = field(fn, "declarator");
      const inner = declarator ? field(declarator, "declarator") : null;
      return inner?.text === name && subtreeHas(field(fn, "body"), new Set(["throw_statement"]));
    });
    if (ctor) {
      facts.candidates.push({
        kind: "validated_newtype",
        name,
        file,
        decl: declRef(file, node),
        sites: [siteOf(file, ctor)],
      });
    }
  }

  for (const node of findAll(root, "function_definition")) {
    facts.functions.push(
      fnDecl(file, node, field(node, "type")?.text ?? "", field(node, "body")),
    );
  }
}

const COLLECTORS: Record<string, (file: DiscoveredFile, root: SyntaxNode, facts: FileFacts) => void> = {
  rust: collectRust,
  typescript: collectTypeScript,
  tsx: collectTypeScript,
  javascript: collectTypeScript,
  python: collectPython,
  go: collectGo,
  cpp: collectCpp,
  cuda: collectCpp,
};

// ---------------------------------------------------------------------------
// Cross-file resolution on plain data: state machines, sealed hierarchies,
// validated newtypes that need transition/constructor/factory evidence.
// ---------------------------------------------------------------------------

function transitionsFor(facts: FileFacts, language: string, enumName: string): FnDecl[] {
  return facts.functions.filter(
    (fn) => fn.file.language === language && containsWord(fn.returnText, enumName) && fn.hasSwitch,
  );
}

function rustExhaustiveMatches(facts: FileFacts, enumDecl: EnumDecl): Site[] {
  const variantNames = new Set(enumDecl.variants.map((v) => v.name));
  const sites: Site[] = [];
  for (const match of facts.rustMatches) {
    const referenced = new Set<string>();
    let catchAll = false;
    for (const patternText of match.armPatterns) {
      if (patternText === "_" || (/^[a-z_]\w*$/.test(patternText) && !variantNames.has(patternText))) {
        catchAll = true;
      }
      for (const variant of variantNames) {
        if (patternText.includes(`${enumDecl.name}::${variant}`)) referenced.add(variant);
      }
    }
    if (!catchAll && referenced.size >= 2) {
      sites.push({
        file: match.file.relPath,
        line: match.line,
        text: linesOf(match.file)[match.line - 1] ?? "",
      });
      if (sites.length >= MAX_SITES) break;
    }
  }
  return sites;
}

function resolveCandidates(facts: FileFacts): Candidate[] {
  const candidates = [...facts.candidates];

  // State machines and Rust sealed enums share the enum registry.
  for (const enumDecl of facts.enums) {
    if (enumDecl.variants.length < 2) continue;
    const transitions = transitionsFor(facts, enumDecl.file.language, enumDecl.name);
    if (transitions.length > 0) {
      candidates.push({
        kind: "state_machine",
        name: enumDecl.name,
        file: enumDecl.file,
        decl: enumDecl.decl,
        sites: transitions.slice(0, MAX_SITES).map(fnSite),
      });
      continue;
    }
    if (enumDecl.file.language === "rust" && enumDecl.variants.filter((v) => v.hasData).length >= 2) {
      const sites = rustExhaustiveMatches(facts, enumDecl);
      if (sites.length > 0) {
        candidates.push({
          kind: "sealed_hierarchy",
          name: enumDecl.name,
          file: enumDecl.file,
          decl: enumDecl.decl,
          sites,
        });
      }
    }
  }

  // Go iota const groups become state machines with a switch transition.
  for (const constEnum of facts.goConstEnums) {
    const transitions = transitionsFor(facts, "go", constEnum.name);
    if (transitions.length > 0) {
      candidates.push({
        kind: "state_machine",
        name: constEnum.name,
        file: constEnum.file,
        decl: constEnum.decl,
        sites: transitions.slice(0, MAX_SITES).map(fnSite),
      });
    }
  }

  // Rust validated newtypes: tuple struct + Result/Option associated constructor.
  for (const tuple of facts.rustTupleStructs) {
    const constructors = (facts.rustImpls.get(tuple.name) ?? []).filter(
      (fn) => /\b(Result|Option)\s*</.test(fn.returnText) && containsWord(fn.returnText, tuple.name),
    );
    if (constructors.length > 0) {
      candidates.push({
        kind: "validated_newtype",
        name: tuple.name,
        file: tuple.file,
        decl: tuple.decl,
        sites: constructors.slice(0, MAX_SITES).map(fnSite),
      });
    }
  }

  // TS branded aliases: validating factory upgrades phantom to validated.
  for (const branded of facts.tsBranded) {
    const factories = facts.functions.filter(
      (fn) =>
        fn.file.language === branded.file.language &&
        containsWord(fn.returnText, branded.name) &&
        fn.hasThrowOrIf,
    );
    if (factories.length > 0) {
      candidates.push({
        kind: "validated_newtype",
        name: branded.name,
        file: branded.file,
        decl: branded.decl,
        sites: factories.slice(0, MAX_SITES).map(fnSite),
      });
    } else {
      candidates.push({
        kind: "phantom_type",
        name: branded.name,
        file: branded.file,
        decl: branded.decl,
        sites: usageSites(branded.file, branded.name, branded.decl),
      });
    }
  }

  // TS discriminated unions: shared literal discriminant across members.
  for (const union of facts.tsUnions) {
    const members = union.members.map((memberName) => {
      const sameFile = facts.interfaces.find(
        (i) => i.name === memberName && i.file.relPath === union.file.relPath,
      );
      return sameFile ?? facts.interfaces.find((i) => i.name === memberName);
    });
    if (members.some((m) => m === undefined)) continue;
    const resolved = members.filter((m): m is InterfaceDecl => m !== undefined);
    const discriminants = new Set<string>();
    for (const member of resolved) {
      for (const prop of member.literalProps.keys()) discriminants.add(prop);
    }
    const sealed = [...discriminants].some((prop) => {
      const values = resolved.map((m) => m.literalProps.get(prop));
      return values.every((v) => v !== undefined) && new Set(values).size >= 2;
    });
    if (sealed) {
      candidates.push({
        kind: "sealed_hierarchy",
        name: union.name,
        file: union.file,
        decl: union.decl,
        sites: resolved
          .slice(0, MAX_SITES)
          .map((m) => ({ file: m.file.relPath, line: m.decl.line, text: m.decl.evidence[0] ?? "" })),
      });
    }
  }

  // Go validated newtypes: primitive defined type + (Name, error) constructor.
  for (const primitive of facts.goPrimitives) {
    const constructors = facts.functions.filter(
      (fn) =>
        fn.file.language === "go" &&
        containsWord(fn.returnText, primitive.name) &&
        containsWord(fn.returnText, "error"),
    );
    if (constructors.length > 0) {
      candidates.push({
        kind: "validated_newtype",
        name: primitive.name,
        file: primitive.file,
        decl: primitive.decl,
        sites: constructors.slice(0, MAX_SITES).map(fnSite),
      });
    }
  }

  // Python sealed hierarchies: ABC/Protocol base with >=2 same-file subclasses.
  for (const base of facts.pyAbstractBases) {
    const subclasses = facts.pyClasses.filter(
      (cls) =>
        cls.file.relPath === base.file.relPath &&
        cls.name !== base.name &&
        containsWord(cls.superclasses, base.name),
    );
    if (subclasses.length >= 2) {
      candidates.push({
        kind: "sealed_hierarchy",
        name: base.name,
        file: base.file,
        decl: base.decl,
        sites: subclasses
          .slice(0, MAX_SITES)
          .map((cls) => ({ file: cls.file.relPath, line: cls.decl.line, text: cls.decl.evidence[0] ?? "" })),
      });
    }
  }

  return candidates;
}

function dedupeCandidates(candidates: Candidate[]): Candidate[] {
  const byKey = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const key = `${candidate.file.relPath}:${candidate.name}`;
    const existing = byKey.get(key);
    if (!existing || KIND_PRIORITY[candidate.kind] < KIND_PRIORITY[existing.kind]) {
      byKey.set(key, candidate);
    }
  }
  return [...byKey.values()];
}

function indexUsages(files: DiscoveredFile[], names: Set<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of files) {
    for (const match of file.content.matchAll(/\b[A-Za-z_][A-Za-z_0-9]*\b/g)) {
      const name = match[0];
      if (names.has(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return counts;
}

function toInvariant(candidate: Candidate, usageCount: number): TypeInvariant {
  return {
    kind: candidate.kind,
    name: candidate.name,
    file: candidate.file.relPath,
    language: candidate.file.language,
    line: candidate.decl.line,
    evidence: candidate.decl.evidence,
    sites: candidate.sites.slice(0, MAX_SITES),
    usageCount,
  };
}

function renderInvariant(item: TypeInvariant): string {
  const width = Math.max(4, String(item.line + item.evidence.length - 1).length);
  const numbered = item.evidence
    .map((line, i) => `${String(item.line + i).padStart(width, "0")} | ${line}`)
    .join("\n");
  const lines = [
    `### ${item.kind}: ${item.name} (${item.file}:${item.line}, used ${item.usageCount}x)`,
    `\`\`\`${item.language}`,
    numbered,
    "```",
  ];
  if (item.sites.length > 0) {
    lines.push("Related sites:");
    for (const site of item.sites) {
      lines.push(`- ${site.file}:${site.line} — ${site.text.trim()}`);
    }
  }
  return lines.join("\n");
}

/** Renders the invariants section shown to the miner as citable evidence. */
export function renderInvariantsSection(section: TypeInvariantsSection): string {
  return section.items.map(renderInvariant).join("\n\n");
}

/**
 * Detects type-level invariants across source files. Returns undefined when
 * the repo has none (languages without type structure degrade to no
 * section). Items are ranked by usage count and bounded by count and by a
 * rendered-token cap.
 */
export async function detectTypeInvariants(
  files: DiscoveredFile[],
  maxTokens = MAX_SECTION_TOKENS,
): Promise<TypeInvariantsSection | undefined> {
  if (maxTokens < 100) return undefined;
  let bytes = 0;
  const sourceFiles = files.filter((f) => !f.isTest && f.language !== "markdown").slice(0, 160).filter((file) => {
    const size = Buffer.byteLength(file.content);
    if (bytes + size > 3_000_000) return false;
    bytes += size;
    return true;
  });
  if (sourceFiles.length === 0) return undefined;

  await ensureParserInit();
  const parser = new Parser();
  const facts = emptyFacts();
  try {
    for (const file of sourceFiles) {
      const collector = COLLECTORS[file.language];
      if (!collector) continue;
      const lang = await getLanguage(file.language);
      if (!lang) continue;
      parser.setLanguage(lang);
      const tree = parser.parse(file.content);
      if (!tree) continue;
      try {
        collector(file, tree.rootNode, facts);
      } finally {
        tree.delete();
      }
    }
  } finally {
    parser.delete();
  }

  const deduped = dedupeCandidates(resolveCandidates(facts));
  if (deduped.length === 0) return undefined;

  const usages = indexUsages(sourceFiles, new Set(deduped.map((item) => item.name)));
  const ranked = deduped
    .map((candidate) => ({ candidate, usageCount: Math.max(0, (usages.get(candidate.name) ?? 0) - 1) }))
    .sort(
      (a, b) =>
        b.usageCount - a.usageCount ||
        a.candidate.name.localeCompare(b.candidate.name) ||
        a.candidate.file.relPath.localeCompare(b.candidate.file.relPath),
    );

  const items: TypeInvariant[] = [];
  let totalTokens = 0;
  let truncated = 0;
  for (const { candidate, usageCount } of ranked) {
    if (items.length >= MAX_INVARIANTS) {
      truncated += 1;
      continue;
    }
    const item = toInvariant(candidate, usageCount);
    const cost = countTokens(renderInvariant(item)) + 2;
    if (totalTokens + cost > Math.min(maxTokens, MAX_SECTION_TOKENS)) {
      truncated += 1;
      continue;
    }
    items.push(item);
    totalTokens += cost;
  }
  if (items.length === 0) return undefined;
  return { items, totalTokens, truncated };
}
