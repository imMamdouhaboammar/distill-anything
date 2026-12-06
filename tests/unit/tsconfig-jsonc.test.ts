import { describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiscoveredFile } from "../../src/stages/01-ingest";
import { extractCoreArchitectureFiles } from "../../src/stages/02-signals/ast-graph";

function makeFixture(tsconfigContent: string): { dir: string; files: DiscoveredFile[] } {
  const dir = mkdtempSync(join(tmpdir(), "distill-jsonc-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "tsconfig.json"), tsconfigContent);
  const files: DiscoveredFile[] = [
    {
      relPath: "src/util.ts",
      absPath: join(dir, "src/util.ts"),
      language: "typescript",
      isTest: false,
      loc: 5,
      content: "export function util() { return 1; }\n",
    },
    {
      relPath: "src/main.ts",
      absPath: join(dir, "src/main.ts"),
      language: "typescript",
      isTest: false,
      loc: 5,
      content: 'import { util } from "@/util";\nexport const out = util();\n',
    },
  ];
  return { dir, files };
}

describe("tsconfig JSONC support (issue #50)", () => {
  it("resolves path aliases from a tsconfig with inline comments and trailing commas", async () => {
    const tsconfig = `{
  // Project configuration
  "compilerOptions": {
    "baseUrl": ".", /* project root */
    "paths": {
      "@/*": ["src/*",],
    },
  },
}
`;
    const { dir, files } = makeFixture(tsconfig);
    try {
      const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 20_000, analysisRoot: dir });
      const util = res.selected.find((f) => f.path === "src/util.ts");
      expect(util).toBeDefined();
      expect(util!.fanIn).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not treat comment-like text inside string values as comments", async () => {
    const tsconfig = `{
  "compilerOptions": {
    "paths": { "@/*": ["src/*"] },
    "note": "see https://example.com//docs and /* not a comment */"
  }
}
`;
    const { dir, files } = makeFixture(tsconfig);
    try {
      const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 20_000, analysisRoot: dir });
      const util = res.selected.find((f) => f.path === "src/util.ts");
      expect(util).toBeDefined();
      expect(util!.fanIn).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    '{ "compilerOptions": { "paths": { "@/*": ["src/*"] ',
    '{ "compilerOptions": { "paths": { "@/*": ["src/*"] } }, "count": 1/* gap */2 }',
    '{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } } /* unfinished',
  ])("emits a diagnostic for malformed tsconfig case %#", async (tsconfig) => {
    const { dir, files } = makeFixture(tsconfig);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 20_000, analysisRoot: dir });
      expect(warnSpy).toHaveBeenCalled();
      const messages = warnSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      expect(messages).toContain("tsconfig");
      // Analysis still completes; the alias simply cannot resolve.
      const util = res.selected.find((f) => f.path === "src/util.ts");
      expect(util).toBeDefined();
      expect(util!.fanIn).toBe(0);
    } finally {
      warnSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
