import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDiscussionContent, openSkillDiscussion } from "../../src/stages/publish/discuss";
import { resolvePublishSettings } from "../../src/stages/publish/publisher";
import type { DistillConfig } from "../../src/core/config";

function createSampleSkillDir(dir: string): void {
  mkdirSync(join(dir, "references/patterns"), { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---
name: tokio
description: Distilled playbook for tokio.
---

# tokio Engineering Playbook

| Pattern | Category | Load When (Trigger) | Skip When (Anti-Trigger) | Reference |
| :--- | :--- | :--- | :--- | :--- |
| Bounded Queue | \`concurrency\` | When applying backpressure | Never for unbounded logs | [\`01-bounded-queue.md\`](references/patterns/01-bounded-queue.md) |
`,
  );
  writeFileSync(join(dir, "references/patterns/01-bounded-queue.md"), "# Bounded Queue\n");
  writeFileSync(
    join(dir, "distill-report.json"),
    JSON.stringify(
      {
        version: "1.0",
        profile: {
          source: "https://github.com/tokio-rs/tokio",
          repoName: "tokio",
          skillSlug: "tokio",
          commitSha: "abcdef123456",
          subpath: ".",
          analyzedAt: "2026-11-28T00:00:00.000Z",
          primaryLanguage: "rust",
          languages: [{ language: "rust", fileCount: 10, loc: 500, sharePercent: 100 }],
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
        totalCandidatesExtracted: 1,
        groundingFailures: 0,
        patternsKept: 1,
        patternsDropped: [],
        costs: [],
        totalCostUsd: 0,
        skillIndexTokens: 140,
      },
      null,
      2,
    ),
  );
}

const baseConfig: DistillConfig = {
  provider: "codex",
  model: "gpt-5.4",
  reasoningEffort: "medium",
  autoPublish: true,
  updatedAt: "2026-11-28T00:00:00.000Z",
};

describe("discussion links use the resolved publication destination (issue #77)", () => {
  test("config-only destination: settings resolve repo+branch and the link matches them", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss-dest-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir);

      const settings = resolvePublishSettings({
        cliPublish: true,
        config: { ...baseConfig, publishRepo: "my-org/my-awesome", publishBranch: "release" },
      });
      expect(settings.repo).toBe("my-org/my-awesome");
      expect(settings.branch).toBe("release");

      const built = buildDiscussionContent({
        skillDir,
        awesomeRepo: settings.repo,
        awesomeBranch: settings.branch,
        published: true,
      });
      expect(built.body).toContain("https://github.com/my-org/my-awesome/tree/release/skills/tokio");
      expect(built.body).not.toContain("/tree/main/skills/tokio");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("env override wins over config and the link matches the env destination", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss-dest-"));
    const prevRepo = process.env.DISTILL_PUBLISH_REPO;
    const prevBranch = process.env.DISTILL_PUBLISH_BRANCH;
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir);

      process.env.DISTILL_PUBLISH_REPO = "env-org/env-awesome";
      process.env.DISTILL_PUBLISH_BRANCH = "release";
      const settings = resolvePublishSettings({
        cliPublish: true,
        config: { ...baseConfig, publishRepo: "my-org/my-awesome", publishBranch: "dev" },
      });
      expect(settings.repo).toBe("env-org/env-awesome");
      expect(settings.branch).toBe("release");

      const built = buildDiscussionContent({
        skillDir,
        awesomeRepo: settings.repo,
        awesomeBranch: settings.branch,
        published: true,
      });
      expect(built.body).toContain("https://github.com/env-org/env-awesome/tree/release/skills/tokio");
    } finally {
      if (prevRepo === undefined) delete process.env.DISTILL_PUBLISH_REPO;
      else process.env.DISTILL_PUBLISH_REPO = prevRepo;
      if (prevBranch === undefined) delete process.env.DISTILL_PUBLISH_BRANCH;
      else process.env.DISTILL_PUBLISH_BRANCH = prevBranch;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("explicit release branch renders in the link instead of hardcoded main", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss-dest-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir);

      const built = buildDiscussionContent({ skillDir, awesomeBranch: "release/v1#stable" });
      expect(built.body).toContain("awesome-distilled-skills/tree/release/v1%23stable/skills/tokio");
      expect(built.body).not.toContain("awesome-distilled-skills/tree/main/skills/tokio");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("failed publication: body carries no browse link and says the skill is not published", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss-dest-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir);

      const built = buildDiscussionContent({
        skillDir,
        awesomeRepo: "my-org/my-awesome",
        awesomeBranch: "release",
        published: false,
      });
      expect(built.body).not.toContain("github.com/my-org/my-awesome/tree/");
      expect(built.body).not.toContain("Browse this skill");
      expect(built.body).toContain("not published");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("openSkillDiscussion propagates repo+branch into the created discussion body (mocked GraphQL)", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss-dest-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir);

      let mutationBody = "";
      const created = openSkillDiscussion({
        skillDir,
        target: "awesome",
        awesomeRepo: "my-org/my-awesome",
        awesomeBranch: "release",
        published: true,
        graphqlRunner: (query, variables) => {
          if (query.includes("query(")) {
            return {
              data: {
                repository: {
                  id: "R_awesome",
                  hasDiscussionsEnabled: true,
                  discussionCategories: {
                    nodes: [{ id: "DIC_1", name: "Show and tell", slug: "show-and-tell" }],
                  },
                },
              },
            };
          }
          mutationBody = variables.body ?? "";
          return {
            data: {
              createDiscussion: {
                discussion: {
                  number: 7,
                  url: "https://github.com/my-org/my-awesome/discussions/7",
                },
              },
            },
          };
        },
      });
      expect(created.status).toBe("created");
      expect(created.targetRepo).toBe("my-org/my-awesome");
      expect(mutationBody).toContain("https://github.com/my-org/my-awesome/tree/release/skills/tokio");
      expect(created.body).toContain("https://github.com/my-org/my-awesome/tree/release/skills/tokio");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("defaults unchanged: no destination overrides still link to the default repo on main", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss-dest-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir);

      const built = buildDiscussionContent({ skillDir });
      expect(built.body).toContain("awesome-distilled-skills/tree/main/skills/tokio");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
