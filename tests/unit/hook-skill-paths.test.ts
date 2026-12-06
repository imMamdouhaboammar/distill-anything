import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateDistillHook } from "../../hooks/distill-hook";

const OVERSIZED = "word ".repeat(1400);

function captureWarnings(run: () => void): string {
  let captured = "";
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    captured += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    run();
  } finally {
    process.stderr.write = original;
  }
  return captured;
}

function postToolUse(path: string): void {
  evaluateDistillHook("PostToolUse", { tool_name: "write_file", tool_input: { Path: path } });
}

describe("distill-hook skill path recognition", () => {
  test("relative and absolute .claude/.agents skill paths warn on oversized SKILL.md; unrelated paths do not", () => {
    const tmp = mkdtempSync(join(tmpdir(), "distill-hook-paths-"));
    const previousCwd = process.cwd();
    try {
      for (const root of [".claude", ".agents"]) {
        const dir = join(tmp, root, "skills", "my-skill");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), OVERSIZED, "utf8");
      }
      const docsDir = join(tmp, "docs");
      mkdirSync(docsDir, { recursive: true });
      writeFileSync(join(docsDir, "SKILL.md"), OVERSIZED, "utf8");
      const smallDir = join(tmp, ".claude", "skills", "small-skill");
      mkdirSync(smallDir, { recursive: true });
      writeFileSync(join(smallDir, "SKILL.md"), "# Small\n", "utf8");

      process.chdir(tmp);

      const relativeClaude = captureWarnings(() => postToolUse(".claude/skills/my-skill/SKILL.md"));
      expect(relativeClaude).toContain("token cap warning");
      expect(relativeClaude).toContain("hard cap is 1200");

      const relativeAgents = captureWarnings(() => postToolUse(".agents/skills/my-skill/SKILL.md"));
      expect(relativeAgents).toContain("token cap warning");

      const absolute = captureWarnings(() =>
        postToolUse(join(tmp, ".claude", "skills", "my-skill", "SKILL.md")),
      );
      expect(absolute).toContain("token cap warning");

      const unrelated = captureWarnings(() => postToolUse("docs/SKILL.md"));
      expect(unrelated).toBe("");

      const underCap = captureWarnings(() => postToolUse(".claude/skills/small-skill/SKILL.md"));
      expect(underCap).toBe("");
    } finally {
      process.chdir(previousCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
