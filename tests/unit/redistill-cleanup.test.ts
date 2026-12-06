import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeCompiledArtifact } from "../../src/stages/05-compiler/write-patterns";
const tempDirs: string[] = [];
function makePatternsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "distill-redistill-"));
  tempDirs.push(dir);
  return join(dir, "references", "patterns");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function rerun(patternsDir: string, ids: string[], fail = false) {
  const skillDir = dirname(dirname(patternsDir));
  const files = ids.map((id, i) => ({ filename: `0${i + 1}-${id}.md`, markdown: `# ${id}\n` }));
  const index = files.map(({ filename }) => `| Pattern | [\`${filename}\`](references/patterns/${filename}) |\n`).join("");
  return writeCompiledArtifact({
    skillDir,
    files,
    writeMetadata: () => {
      if (fail) throw Error("metadata write failed");
      writeFileSync(join(skillDir, "SKILL.md"), "## Pattern Decision Table\n" + index);
      return files.map((f) => f.filename);
    },
  });
}

describe("re-distillation pattern directory cleanup", () => {
  it("removes obsolete pattern files named by the previous index", () => {
    const dir = makePatternsDir();
    rerun(dir, ["old", "other"]);
    expect(rerun(dir, ["new"])).toEqual(["01-new.md"]);
    expect(readdirSync(dir)).toEqual(["01-new.md"]);
  });

  it("preserves unlisted files, including names that resemble generated files", () => {
    const dir = makePatternsDir();
    rerun(dir, ["old"]);
    writeFileSync(join(dir, "01-new.md"), "My own notes");
    writeFileSync(join(dir, "99-manual.md"), "My own notes");
    expect(() => rerun(dir, ["new"])).toThrow(/unmanaged pattern/i);
    expect(readdirSync(dir).sort()).toEqual(["01-new.md", "01-old.md", "99-manual.md"]);
    rerun(dir, ["another"]);
    expect(readdirSync(dir).sort()).toEqual(["01-another.md", "01-new.md", "99-manual.md"]);
    expect(existsSync(join(dir, "01-old.md"))).toBe(false);
  });

  it("does not remove prior patterns when writing metadata fails", () => {
    const dir = makePatternsDir();
    rerun(dir, ["old"]);
    expect(() => rerun(dir, ["new"], true)).toThrow("metadata write failed");
    expect(existsSync(join(dir, "01-old.md"))).toBe(true);
  });
});
