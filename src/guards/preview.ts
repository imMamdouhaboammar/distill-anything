import { readSync } from "node:fs";
import Parser from "web-tree-sitter";
import { z } from "zod";
import { getLanguage } from "../stages/02-signals/ast-graph";

const MAX_INPUT = 128_000;
const kind = z.string().max(64).regex(/^[a-z][a-z_0-9]*$/);
const schema = z.object({
  language: z.enum(["typescript", "tsx", "javascript", "python", "rust", "go"]),
  node: kind,
  parent: kind.optional(),
  violationExample: z.string().min(1).max(12_000),
  acceptedExamples: z.array(z.string().min(1).max(12_000)).min(1).max(8),
}).strict();

/** Bounded structured check; arbitrary Tree-sitter query text, paths and scripts are not inputs. */
export async function previewStructuralGuard(input: unknown): Promise<{
  disposition: "sample-supported" | "insufficient-evidence" | "false-positive-on-sample";
  query?: string;
  acceptedSamplesTested: number;
}> {
  const spec = schema.parse(input);
  const language = await getLanguage(spec.language);
  const insufficient = { disposition: "insufficient-evidence" as const, acceptedSamplesTested: 0 };
  if (!language) return insufficient;
  const parser = new Parser();
  try {
    parser.setLanguage(language);
    parser.setTimeoutMicros(100_000);
    function match(text: string): boolean | undefined {
      let tree: Parser.Tree | null;
      try { tree = parser.parse(text); } catch { parser.reset(); return undefined; }
      if (!tree) { parser.reset(); return undefined; }
      try {
        if (tree.rootNode.hasError()) return undefined;
        const stack = [tree.rootNode];
        let visited = 0;
        let found = false;
        while (stack.length) {
          const node = stack.pop()!;
          if (++visited + stack.length + node.namedChildCount > 3000) return undefined;
          if (node.type === spec.node && (!spec.parent || node.parent?.type === spec.parent)) found = true;
          for (let i = 0; i < node.namedChildCount; i++) {
            const child = node.namedChild(i);
            if (child) stack.push(child);
          }
        }
        return found;
      } finally { tree.delete(); }
    }
    if (match(spec.violationExample) !== true) return insufficient;
    let acceptedSamplesTested = 0;
    for (const text of spec.acceptedExamples) {
      const result = match(text);
      if (result === undefined) return { ...insufficient, acceptedSamplesTested };
      acceptedSamplesTested++;
      if (result) return { disposition: "false-positive-on-sample", acceptedSamplesTested };
    }
    const query = spec.parent
      ? `(${spec.parent} (${spec.node}) @violation)`
      : `(${spec.node}) @violation`;
    return { disposition: "sample-supported", acceptedSamplesTested, query };
  } finally { parser.delete(); }
}

export async function runGuardPreview(): Promise<number> {
  const buffer = Buffer.alloc(MAX_INPUT + 1);
  let read = 0;
  while (read < buffer.length) {
    const count = readSync(0, buffer, read, buffer.length - read, null);
    if (!count) break;
    read += count;
  }
  if (read > MAX_INPUT) throw new Error("Guard example input exceeds the size cap.");
  const result = await previewStructuralGuard(JSON.parse(buffer.subarray(0, read).toString("utf8")));
  console.log(JSON.stringify({ ...result, note: "Results apply only to the supplied syntax samples." }, null, 2));
  return result.disposition === "sample-supported" ? 0 : 1;
}
