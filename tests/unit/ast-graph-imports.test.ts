import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiscoveredFile } from "../../src/stages/01-ingest";
import { extractCoreArchitectureFiles } from "../../src/stages/02-signals/ast-graph";

function file(relPath: string, language: string, content: string): DiscoveredFile {
  return { relPath, absPath: `/tmp/${relPath}`, language, isTest: false, loc: content.split("\n").length, content };
}

describe("ast-graph import extraction excludes comments and string literals", () => {
  test("TypeScript: commented and string-literal imports do not create fan-in edges", async () => {
    const files: DiscoveredFile[] = [
      file("src/helper.ts", "typescript", "export function helper(): number {\n  return 1;\n}\n"),
      file("src/real.ts", "typescript", "import { helper } from './helper';\nexport const a = helper();\n"),
      file("src/dynamic.ts", "typescript", "const load = () => import('./helper');"),
      file("src/reexport.ts", "typescript", "export * from './helper';\n"),
      file("src/req.ts", "typescript", "const h = require('./helper');\nmodule.exports = h;\n"),
      file(
        "src/fake.ts",
        "typescript",
        [
          "// import { helper } from './helper';",
          "/* import { helper } from './helper'; */",
          "const doc = \"import { helper } from './helper'\";",
          "const tpl = `usage: import { helper } from './helper'`;",
          "const notAnImport = obj.require('./helper');",
          "const pattern = /import 'helper'/;",
          "export const x = 1;",
          "",
        ].join("\n"),
      ),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 20_000 });
    const helper = res.selected.find((f) => f.path === "src/helper.ts");
    expect(helper).toBeDefined();
    // Static import, dynamic import, re-export, and bare require count.
    expect(helper!.fanIn).toBe(4);
  });

  test("Python: imports inside a docstring do not create fan-in edges", async () => {
    const files: DiscoveredFile[] = [
      file("models.py", "python", "class Thing:\n    pass\n"),
      file(
        "notes.py",
        "python",
        '"""\nExamples:\nfrom models import Thing\nimport models\n"""\nx = 1\n',
      ),
      file("user.py", "python", "from models import Thing\n\ndef run():\n    return Thing()\n"),
    ];

    const res = await extractCoreArchitectureFiles({ files, maxFiles: 10, tokenBudget: 20_000 });
    const models = res.selected.find((f) => f.path === "models.py");
    expect(models).toBeDefined();
    expect(models!.fanIn).toBe(1);
  });

  test("Go: commented-out entries inside an import block do not create fan-in edges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "distill-go-reg-"));
    try {
      writeFileSync(join(dir, "go.mod"), "module example.com/app\n\ngo 1.21\n");
      const files: DiscoveredFile[] = [
        file("lib/lib.go", "go", "package lib\n\nfunc Help() {}\n"),
        file("fake/fake.go", "go", "package fake\n\nfunc Fake() {}\n"),
        file(
          "main.go",
          "go",
          'package main\n\nimport (\n\t"example.com/app/lib"\n\t// "example.com/app/fake"\n)\n\nfunc main() {}\n',
        ),
      ];

      const res = await extractCoreArchitectureFiles({
        files,
        maxFiles: 10,
        tokenBudget: 20_000,
        analysisRoot: dir,
      });
      const lib = res.selected.find((f) => f.path === "lib/lib.go");
      const fake = res.selected.find((f) => f.path === "fake/fake.go");
      expect(lib).toBeDefined();
      expect(lib!.fanIn).toBe(1);
      expect(fake).toBeDefined();
      expect(fake!.fanIn).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
