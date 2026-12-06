import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectSkillDirectory } from "../../src/mcp/verify";
import { spawnSync } from "node:child_process";
import {
  PublishError,
  publishSkillToAwesomeRepo,
  validateSkillDirForPublish,
} from "../../src/stages/publish/publisher";

interface SkillFixture {
  slug: string;
  patternsKept: number;
  /** Pattern filenames linked from the SKILL.md decision table. */
  links: string[];
  /** Pattern files actually written under references/patterns/. */
  files: Record<string, string>;
  /** Extra SKILL.md body content (used to blow the index token cap). */
  indexExtra?: string;
}

function createSkill(dir: string, fixture: SkillFixture): void {
  mkdirSync(join(dir, "references/patterns"), { recursive: true });
  const rows = fixture.links
    .map(
      (filename, idx) =>
        `| Pattern ${idx + 1} | \`concurrency\` | Always when testing | Never skip | [\`${filename}\`](references/patterns/${filename}) |`,
    )
    .join("\n");
  writeFileSync(
    join(dir, "SKILL.md"),
    `---
name: ${fixture.slug}
description: Distilled playbook for ${fixture.slug}.
---

# ${fixture.slug} Engineering Playbook

| Pattern | Category | Load When (Trigger) | Skip When (Anti-Trigger) | Reference |
| :--- | :--- | :--- | :--- | :--- |
${rows}
${fixture.indexExtra ?? ""}
`,
  );
  for (const [filename, content] of Object.entries(fixture.files)) {
    writeFileSync(join(dir, "references/patterns", filename), content);
  }
  writeFileSync(
    join(dir, "distill-report.json"),
    JSON.stringify(
      {
        version: "1.0",
        profile: {
          source: `https://github.com/example/${fixture.slug}`,
          repoName: fixture.slug,
          skillSlug: fixture.slug,
          commitSha: "abcdef123456",
          subpath: ".",
          analyzedAt: "2026-11-28T00:00:00.000Z",
          primaryLanguage: "typescript",
          languages: [{ language: "typescript", fileCount: 10, loc: 500, sharePercent: 100 }],
          totalFilesScanned: 10,
          skippedOversizedFiles: [],
          maturity: {
            classification: "production",
            hasCiWorkflows: true,
            hasBenchmarks: false,
            hasStrictTyping: true,
            testToSourceRatio: 0.5,
            experimentalMarkersPerKloc: 0,
          },
        },
        outputPath: dir,
        groundingMode: "verified_disk",
        totalCandidatesExtracted: fixture.patternsKept,
        groundingFailures: 0,
        patternsKept: fixture.patternsKept,
        patternsDropped: [],
        costs: [],
        totalCostUsd: 0,
        skillIndexTokens: 120,
      },
      null,
      2,
    ),
  );
}

function makeBareRepo(sandbox: string): string {
  const bareRepo = join(sandbox, "awesome.git");
  mkdirSync(bareRepo, { recursive: true });
  const res = spawnSync("git", ["init", "--bare", "--initial-branch=main"], {
    cwd: bareRepo,
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`git init --bare failed: ${res.stderr}`);
  return bareRepo;
}

const FILLER = "deterministic filler sentence used to exceed the token cap ".repeat(300);

describe("publish artifact integrity preflight", () => {
  test("accepts a coherent artifact", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-integrity-"));
    try {
      const skillDir = join(sandbox, "skill");
      createSkill(skillDir, {
        slug: "coherent-skill",
        patternsKept: 1,
        links: ["01-sample.md"],
        files: { "01-sample.md": "# Sample Pattern\n" },
      });
      writeFileSync(join(skillDir, "personal-notes.txt"), "do not copy auxiliary files");
      const { report } = validateSkillDirForPublish(skillDir);
      expect(report.patternsKept).toBe(1);
      expect(inspectSkillDirectory(skillDir).files.map((file) => file.relativePath).sort()).toEqual([
        "SKILL.md", "distill-report.json", "references/patterns/01-sample.md",
      ]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("rejects an index over the 1,200-token cap before touching the destination", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-integrity-"));
    try {
      const skillDir = join(sandbox, "skill");
      createSkill(skillDir, {
        slug: "oversized-index",
        patternsKept: 1,
        links: ["01-sample.md"],
        files: { "01-sample.md": "# Sample Pattern\n" },
        indexExtra: `\n## Padding\n\n${FILLER}\n`,
      });
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(PublishError);
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(/token cap/);

      const bareRepo = makeBareRepo(sandbox);
      const workDir = join(sandbox, "cache");
      expect(() =>
        publishSkillToAwesomeRepo({ skillDir, repo: bareRepo, branch: "main", workDir }),
      ).toThrow(PublishError);
      // Preflight runs before any clone/copy: the destination work tree is never created.
      expect(existsSync(workDir)).toBe(false);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("rejects a SKILL.md linking to a missing pattern file before touching the destination", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-integrity-"));
    try {
      const skillDir = join(sandbox, "skill");
      createSkill(skillDir, {
        slug: "missing-reference",
        patternsKept: 1,
        links: ["02-ghost.md"],
        files: { "01-sample.md": "# Sample Pattern\n" },
      });
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(PublishError);
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(/02-ghost\.md/);

      const bareRepo = makeBareRepo(sandbox);
      const workDir = join(sandbox, "cache");
      expect(() =>
        publishSkillToAwesomeRepo({ skillDir, repo: bareRepo, branch: "main", workDir }),
      ).toThrow(PublishError);
      expect(existsSync(workDir)).toBe(false);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("rejects a pattern file over the 900-token cap", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-integrity-"));
    try {
      const skillDir = join(sandbox, "skill");
      createSkill(skillDir, {
        slug: "oversized-pattern",
        patternsKept: 1,
        links: ["01-sample.md"],
        files: { "01-sample.md": `# Sample Pattern\n\n${FILLER}\n` },
      });
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(PublishError);
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(/token cap/);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("rejects a report whose patternsKept exceeds the patterns on disk", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-integrity-"));
    try {
      const skillDir = join(sandbox, "skill");
      createSkill(skillDir, {
        slug: "inflated-count",
        patternsKept: 2,
        links: ["01-sample.md"],
        files: { "01-sample.md": "# Sample Pattern\n" },
      });
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(PublishError);
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(/patternsKept/);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("rejects pattern files the report does not account for", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-pub-integrity-"));
    try {
      const skillDir = join(sandbox, "skill");
      createSkill(skillDir, {
        slug: "unreported-pattern",
        patternsKept: 1,
        links: ["01-sample.md", "02-extra.md"],
        files: {
          "01-sample.md": "# Sample Pattern\n",
          "02-extra.md": "# Extra Pattern\n",
        },
      });
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(PublishError);
      expect(() => validateSkillDirForPublish(skillDir)).toThrow(/patternsKept/);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
