import type { SyntaxNode } from "web-tree-sitter";
import { parseSourceCode } from "../02-signals/ast-graph";

/** Bounded structural signal for the novelty judge; never a rejection rule. */
const MAX_INPUT_CHARS = 16_384;
const MAX_BASELINE_CHARS = 32_768;
const MAX_AST_NODES = 1_500;
const MAX_AST_DEPTH = 96;
const MAX_FOREST_CELLS = 2_000_000;

/** Skeletons smaller than this carry too little structure to measure. */
const MIN_SKELETON_NODES = 8;
/** Bounds tree-edit cost on pathological inputs; larger skeletons fall through. */
const MAX_SKELETON_NODES = 500;

export interface StructuralPrefilterResult {
  similarity: number;
  verdict: "pass";
}

/** Extracts fenced code blocks from a baseline text; null when it carries no sketch. */
export function extractCodeSketch(baselineText: string): string | null {
  if (baselineText.length > MAX_BASELINE_CHARS) return null;
  const blocks: string[] = [];
  const fence = /```[^\n`]*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(baselineText)) !== null) {
    const body = match[1]!.trim();
    if (body.length > 0) blocks.push(body);
  }
  return blocks.length > 0 ? blocks.join("\n") : null;
}

/**
 * Measures structural similarity between the closest baseline sketch and
 * the cited code. Returns undefined when no reliable measurement exists
 * (no sketch, unsupported language, unparseable or degenerate skeleton) —
 * the pattern then reaches the judge exactly as it would without the
 * pre-filter.
 */
export async function computeStructuralPrefilter(params: {
  baselineTexts: readonly string[];
  citedCode: string;
  language: string;
}): Promise<StructuralPrefilterResult | undefined> {
  const cited = await skeletonTree(params.citedCode, params.language);
  if (!cited) return undefined;

  let best: number | undefined;
  for (const text of params.baselineTexts.slice(0, 3)) {
    const sketch = extractCodeSketch(text);
    if (!sketch) continue;
    const baseline = await skeletonTree(sketch, params.language);
    if (!baseline) continue;
    const similarity = skeletonSimilarity(baseline, cited);
    if (similarity !== undefined && (best === undefined || similarity > best)) best = similarity;
  }
  if (best === undefined) return undefined;

  const similarity = Math.round(best * 1000) / 1000;
  return {
    similarity,
    verdict: "pass",
  };
}

// --- skeleton construction ---

interface SkeletonNode {
  label: string;
  children: SkeletonNode[];
}

/**
 * Member/field/index access chains collapse to one leaf kind: `this.items`
 * and `queue` are the same structural move (reach a value), and letting
 * chain depth dominate the distance would drown the mechanism's shape.
 * Call structure is preserved — calls are mechanism-relevant.
 */
const ACCESS_KINDS = new Set([
  "member_expression",
  "subscript_expression",
  "field_expression",
  "attribute",
  "selector_expression",
  "index_expression",
  "scoped_identifier",
]);

const OPERATOR_TYPES = new Set(["<", ">", "<=", ">=", "==", "===", "!=", "!==", "&&", "||", "and", "or", "!", "not", "+", "-", "*", "/", "%"]);
const EXPRESSION_TYPES = /binary|comparison|boolean_operator|unary/;

function toSkeleton(node: SyntaxNode): SkeletonNode | null {
  if (node.type === "comment") return null;
  if (ACCESS_KINDS.has(node.type)) return { label: "access", children: [] };
  const children: SkeletonNode[] = [];
  for (const child of node.namedChildren) {
    const converted = toSkeleton(child);
    if (converted) children.push(converted);
  }
  const operators = EXPRESSION_TYPES.test(node.type)
    ? node.children.map((child) => child.type).filter((type) => OPERATOR_TYPES.has(type))
    : [];
  return { label: [node.type, ...operators].join(":"), children };
}

function countNodes(skeleton: SkeletonNode): number {
  let total = 1;
  for (const child of skeleton.children) total += countNodes(child);
  return total;
}

function withinAstBounds(root: SyntaxNode): boolean {
  const stack: Array<{ node: SyntaxNode; depth: number }> = [{ node: root, depth: 0 }];
  let seen = 0;
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_AST_DEPTH || ++seen + stack.length + node.childCount > MAX_AST_NODES) return false;
    for (let n = 0; n < node.childCount; n++) {
      const child = node.child(n);
      if (child) stack.push({ node: child, depth: depth + 1 });
    }
  }
  return true;
}

const FUNCTION_KIND = /function|method|lambda|closure/i;
const BLOCK_KIND = /^(statement_block|block|body)$/;

function largestSubtree(
  root: SyntaxNode,
  predicate: (node: SyntaxNode) => boolean,
): SyntaxNode | null {
  let best: SyntaxNode | null = null;
  let bestSize = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (predicate(current)) {
      const size = current.endIndex - current.startIndex;
      if (size > bestSize) {
        best = current;
        bestSize = size;
      }
    }
    for (const child of current.namedChildren) stack.push(child);
  }
  return best;
}

/**
 * Scopes comparison to the mechanism's body: the largest function-like
 * subtree's block when one exists, else the whole tree. Signatures are
 * packaging (parameter counts, receiver style); the body is the mechanism.
 */
function bodyScope(root: SyntaxNode): SyntaxNode {
  const fn = largestSubtree(root, (node) => FUNCTION_KIND.test(node.type));
  if (!fn) return root;
  return fn.childForFieldName("body") ?? largestSubtree(fn, (node) => BLOCK_KIND.test(node.type)) ?? fn;
}

/**
 * Cited snippets are fragments (a method without its class, statements
 * without a function), which parse with ERROR nodes. Wrapping candidates
 * rescue those parses; the raw parse wins whenever it is error-free.
 */
const WRAPPERS: Record<string, readonly ((code: string) => string)[]> = {
  typescript: [
    (code) => `class __SkeletonWrap {\n${code}\n}`,
    (code) => `function __skeletonWrap() {\n${code}\n}`,
  ],
  tsx: [
    (code) => `class __SkeletonWrap {\n${code}\n}`,
    (code) => `function __skeletonWrap() {\n${code}\n}`,
  ],
  javascript: [
    (code) => `class __SkeletonWrap {\n${code}\n}`,
    (code) => `function __skeletonWrap() {\n${code}\n}`,
  ],
  python: [
    (code) => `class __SkeletonWrap:\n${indent(code)}`,
    (code) => `def __skeleton_wrap():\n${indent(code)}`,
  ],
  rust: [
    (code) => `impl __SkeletonWrap {\n${code}\n}`,
    (code) => `fn __skeleton_wrap() {\n${code}\n}`,
  ],
  go: [(code) => `func __skeletonWrap() {\n${code}\n}`],
  cpp: [
    (code) => `struct __SkeletonWrap {\n${code}\n};`,
    (code) => `void __skeletonWrap() {\n${code}\n}`,
  ],
  cuda: [
    (code) => `struct __SkeletonWrap {\n${code}\n};`,
    (code) => `void __skeletonWrap() {\n${code}\n}`,
  ],
};

function indent(code: string): string {
  return code
    .split("\n")
    .map((line) => (line.trim().length > 0 ? `    ${line}` : line))
    .join("\n");
}

async function skeletonTree(code: string, language: string): Promise<SkeletonNode | undefined> {
  if (code.length > MAX_INPUT_CHARS) return undefined;
  const candidates = [code, ...(WRAPPERS[language] ?? []).map((wrap) => wrap(code))];
  for (const candidate of candidates) {
    if (candidate.length > MAX_INPUT_CHARS) continue;
    let skeleton: SkeletonNode | null | undefined;
    try {
      skeleton = await parseSourceCode(candidate, language, (root) =>
        withinAstBounds(root) && !root.hasError() ? toSkeleton(bodyScope(root)) : null,
      );
    } catch {
      return undefined; // Optional evidence; parser failure never aborts judging.
    }
    if (!skeleton) continue;
    const size = countNodes(skeleton);
    return size >= MIN_SKELETON_NODES && size <= MAX_SKELETON_NODES ? skeleton : undefined;
  }
  return undefined;
}

// --- tree-edit distance (Zhang-Shasha, unit costs) ---

interface FlattenedTree {
  labels: string[];
  leftmost: number[];
  keyroots: number[];
}

function flattenTree(root: SkeletonNode): FlattenedTree {
  const order: SkeletonNode[] = [];
  const postOrder = (node: SkeletonNode): void => {
    for (const child of node.children) postOrder(child);
    order.push(node);
  };
  postOrder(root);

  const index = new Map<SkeletonNode, number>();
  const labels: string[] = [];
  order.forEach((node, i) => {
    index.set(node, i);
    labels.push(node.label);
  });

  const leftmost: number[] = new Array(order.length);
  const computeLeftmost = (node: SkeletonNode): number => {
    const i = index.get(node)!;
    const cached = leftmost[i];
    if (cached !== undefined) return cached;
    leftmost[i] = node.children.length === 0 ? i : computeLeftmost(node.children[0]!);
    return leftmost[i]!;
  };
  for (const node of order) computeLeftmost(node);

  const keyroots: number[] = [];
  const seenLeftmost = new Set<number>();
  for (let i = order.length - 1; i >= 0; i--) {
    const left = leftmost[i]!;
    if (!seenLeftmost.has(left)) {
      seenLeftmost.add(left);
      keyroots.push(i);
    }
  }
  keyroots.sort((a, b) => a - b);
  return { labels, leftmost, keyroots };
}

function treeEditDistance(a: SkeletonNode, b: SkeletonNode): number | undefined {
  const treeA = flattenTree(a);
  const treeB = flattenTree(b);
  const cells = (tree: FlattenedTree) =>
    tree.keyroots.reduce((sum, root) => sum + root - tree.leftmost[root]! + 2, 0);
  if (cells(treeA) * cells(treeB) > MAX_FOREST_CELLS) return undefined;
  const n = treeA.labels.length;
  const m = treeB.labels.length;
  const treeDistances: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(0));

  for (const i of treeA.keyroots) {
    for (const j of treeB.keyroots) {
      const leftI = treeA.leftmost[i]!;
      const leftJ = treeB.leftmost[j]!;
      const rows = i - leftI + 2;
      const cols = j - leftJ + 2;
      const forest: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
      for (let x = 1; x < rows; x++) forest[x]![0] = forest[x - 1]![0]! + 1;
      for (let y = 1; y < cols; y++) forest[0]![y] = forest[0]![y - 1]! + 1;
      for (let x = 1; x < rows; x++) {
        for (let y = 1; y < cols; y++) {
          const i1 = leftI + x - 1;
          const j1 = leftJ + y - 1;
          if (treeA.leftmost[i1] === leftI && treeB.leftmost[j1] === leftJ) {
            const relabelCost = treeA.labels[i1] === treeB.labels[j1] ? 0 : 1;
            forest[x]![y] = Math.min(
              forest[x - 1]![y]! + 1,
              forest[x]![y - 1]! + 1,
              forest[x - 1]![y - 1]! + relabelCost,
            );
            treeDistances[i1]![j1] = forest[x]![y]!;
          } else {
            forest[x]![y] = Math.min(
              forest[x - 1]![y]! + 1,
              forest[x]![y - 1]! + 1,
              forest[treeA.leftmost[i1]! - leftI]![treeB.leftmost[j1]! - leftJ]! +
                treeDistances[i1]![j1]!,
            );
          }
        }
      }
    }
  }
  return treeDistances[n - 1]![m - 1]!;
}

function skeletonSimilarity(a: SkeletonNode, b: SkeletonNode): number | undefined {
  const distance = treeEditDistance(a, b);
  if (distance === undefined) return undefined;
  return 1 - distance / (countNodes(a) + countNodes(b));
}
