import { describe, expect, test } from "bun:test";
import type { DiscoveredFile } from "../../src/stages/01-ingest";
import { extractCoreArchitectureFiles } from "../../src/stages/02-signals/ast-graph";

function file(relPath: string, language: string, content: string): DiscoveredFile {
  return {
    relPath,
    absPath: `/tmp/${relPath}`,
    language,
    isTest: false,
    loc: content.split("\n").length,
    content,
  };
}

describe("TypeScript explicit JS extension resolution (NodeNext substitution)", () => {
  test("resolves .js/.mjs/.cjs specifiers to .ts/.tsx/.mts/.cts sources for fan-in", async () => {
    const files: DiscoveredFile[] = [
      file("src/helper.ts", "typescript", "export function helper(): number { return 1; }\n"),
      file("src/widget.tsx", "tsx", "export const Widget = (): string => 'w';\n"),
      file("src/esm.mts", "typescript", "export const esmValue = 2;\n"),
      file("src/cjs.cts", "typescript", "export const cjsValue = 3;\n"),
      file("src/util.ts", "typescript", "export const utilValue = 4;\n"),
      file("src/plain.js", "javascript", "export const plainValue = 5;\n"),
      file("src/dir/index.ts", "typescript", "export const dirValue = 6;\n"),
      file(
        "src/main.ts",
        "typescript",
        [
          'import { helper } from "./helper.js";',
          'import { Widget } from "./widget.js";',
          'import { esmValue } from "./esm.mjs";',
          'import { cjsValue } from "./cjs.cjs";',
          'import { utilValue } from "./util";',
          'import { plainValue } from "./plain.js";',
          'import { dirValue } from "./dir/index.js";',
          "export const main = [helper, Widget, esmValue, cjsValue, utilValue, plainValue, dirValue];",
          "",
        ].join("\n"),
      ),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 20, tokenBudget: 40_000 });
    const fanInOf = (path: string) => res.selected.find((f) => f.path === path)?.fanIn;

    // NodeNext extension substitution: ./helper.js -> helper.ts, ./widget.js -> widget.tsx,
    // ./esm.mjs -> esm.mts, ./cjs.cjs -> cjs.cts, ./dir/index.js -> dir/index.ts
    expect(fanInOf("src/helper.ts")).toBe(1);
    expect(fanInOf("src/widget.tsx")).toBe(1);
    expect(fanInOf("src/esm.mts")).toBe(1);
    expect(fanInOf("src/cjs.cts")).toBe(1);
    expect(fanInOf("src/dir/index.ts")).toBe(1);
    // Pre-existing behavior stays intact: extensionless and exact .js resolution
    expect(fanInOf("src/util.ts")).toBe(1);
    expect(fanInOf("src/plain.js")).toBe(1);
  });
});
