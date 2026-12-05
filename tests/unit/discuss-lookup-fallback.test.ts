import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscussError, openSkillDiscussion } from "../../src/stages/publish/discuss";
import { DEFAULT_AWESOME_REPO } from "../../src/stages/publish/publisher";

function createSampleSkillDir(dir: string, source: string, slug = "sample-engine"): void {
  mkdirSync(join(dir, "references/patterns"), { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---
name: ${slug}
description: Distilled playbook for ${slug}.
---

# ${slug} Engineering Playbook

- **Source**: [\`example/${slug}\`](${source}) @ \`abcdef12\` (by [@example](https://github.com/example))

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
          source,
          repoName: slug,
          skillSlug: slug,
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

function enabledRepo(id: string): Record<string, unknown> {
  return {
    data: {
      repository: {
        id,
        hasDiscussionsEnabled: true,
        discussionCategories: {
          nodes: [{ id: "DIC_1", name: "Show and tell", slug: "show-and-tell" }],
        },
      },
    },
  };
}

const AWESOME_OWNER = DEFAULT_AWESOME_REPO.split("/")[0]!;

describe("discussion target discovery lookup failures (issue #76)", () => {
  test("auto mode continues to the fallback candidate when the source lookup throws", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss76-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir, "https://github.com/tokio-rs/tokio", "tokio");

      const created = openSkillDiscussion({
        skillDir,
        target: "auto",
        graphqlRunner: (query, variables) => {
          if (query.includes("query(")) {
            if (variables.owner === "tokio-rs") {
              throw new DiscussError("GitHub GraphQL request failed: Resource not accessible");
            }
            expect(variables.owner).toBe(AWESOME_OWNER);
            return enabledRepo("R_awesome");
          }
          return {
            data: {
              createDiscussion: {
                discussion: {
                  number: 7,
                  url: `https://github.com/${DEFAULT_AWESOME_REPO}/discussions/7`,
                },
              },
            },
          };
        },
      });

      expect(created.status).toBe("created");
      expect(created.targetRepo).toBe(DEFAULT_AWESOME_REPO);
      expect(created.discussionNumber).toBe(7);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("explicit source selection reports the original lookup error", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss76-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir, "https://github.com/tokio-rs/tokio", "tokio");

      let caught: unknown;
      try {
        openSkillDiscussion({
          skillDir,
          target: "source",
          graphqlRunner: () => {
            throw new DiscussError("original lookup boom");
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DiscussError);
      expect((caught as Error).message).toBe("original lookup boom");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("an ambiguous create failure never retries creation on the fallback candidate", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss76-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir, "https://github.com/tokio-rs/tokio", "tokio");

      const lookupOwners: string[] = [];
      let mutationCalls = 0;
      let caught: unknown;
      try {
        openSkillDiscussion({
          skillDir,
          target: "auto",
          graphqlRunner: (query, variables) => {
            if (query.includes("query(")) {
              lookupOwners.push(variables.owner!);
              return enabledRepo("R_source");
            }
            mutationCalls += 1;
            throw new DiscussError("network timeout after mutation was sent");
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DiscussError);
      expect((caught as Error).message).toContain("network timeout after mutation was sent");
      expect(mutationCalls).toBe(1);
      expect(lookupOwners).toEqual(["tokio-rs"]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("auto mode records thrown lookups when every candidate lookup fails", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "distill-discuss76-"));
    try {
      const skillDir = join(sandbox, "tokio");
      createSampleSkillDir(skillDir, "https://github.com/tokio-rs/tokio", "tokio");

      let caught: unknown;
      try {
        openSkillDiscussion({
          skillDir,
          target: "auto",
          graphqlRunner: (query, variables) => {
            if (query.includes("query(")) {
              throw new DiscussError(`lookup exploded for ${variables.owner}`);
            }
            throw new Error("mutation must not run when all lookups fail");
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DiscussError);
      const message = (caught as Error).message;
      expect(message).toContain("tokio-rs/tokio");
      expect(message).toContain("lookup exploded for tokio-rs");
      expect(message).toContain(DEFAULT_AWESOME_REPO);
      expect(message).toContain(`lookup exploded for ${AWESOME_OWNER}`);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
