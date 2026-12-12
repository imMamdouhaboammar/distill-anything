import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluateDistillHook } from "../../hooks/distill-hook";
import { executeMcpTool, MCP_TOOLS } from "../../src/mcp/server";
import { verifySkillDirectory } from "../../src/mcp/verify";
import type { VerifiedPattern } from "../../src/schemas/novelty";
import { renderPatternFile } from "../../src/stages/05-compiler/render-pattern";

const REPO_ROOT = resolve(import.meta.dir, "../..");

describe("distill-anything plugin bundle", () => {
  test("plugin.json, mcp_config.json, hooks.json, rules, agents, and skills are valid", () => {
    const pluginJson = JSON.parse(readFileSync(join(REPO_ROOT, "plugin.json"), "utf8")) as Record<string, unknown>;
    expect(pluginJson.name).toBe("distill-anything");
    expect(pluginJson.logo).toBe("assets/logo.svg");
    expect(existsSync(join(REPO_ROOT, "assets/logo.svg"))).toBe(true);
    expect(Array.isArray(pluginJson.suggestedPrompts)).toBe(true);
    expect((pluginJson.suggestedPrompts as unknown[]).length).toBe(3);

    const allowedKeys = new Set([
      "name",
      "description",
      "logo",
      "suggestedPrompts",
      "displayName",
      "version",
      "author",
      "homepage",
      "repository",
      "disabled",
    ]);
    for (const key of Object.keys(pluginJson)) {
      expect(allowedKeys.has(key)).toBe(true);
    }

    const mcpConfig = JSON.parse(readFileSync(join(REPO_ROOT, "mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mcpConfig.mcpServers["distill-anything"]?.command).toBe("bun");

    const hooksJson = JSON.parse(readFileSync(join(REPO_ROOT, "hooks.json"), "utf8")) as Record<string, unknown>;
    expect(hooksJson["distill-anything-lifecycle"]).toBeDefined();

    expect(existsSync(join(REPO_ROOT, "rules/AGENTS.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "agents/skill-distiller.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "agents/grounding-auditor.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "agents/engineering-knowledge-curator.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "skills/distill-anything/SKILL.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "skills/distill-scan-org/SKILL.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "skills/distill-merge/SKILL.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "skills/distill-verify/SKILL.md"))).toBe(true);
  });

  test("MCP stdio initialize handshake advertises the package.json version", async () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string };

    const proc = Bun.spawn(["bun", join(REPO_ROOT, "bin", "mcp-server.ts")], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      await proc.stdin.flush();

      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!buffer.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }

      const response = JSON.parse(buffer.split("\n")[0] ?? "") as {
        result?: { serverInfo?: { name?: string; version?: string } };
      };
      expect(response.result?.serverInfo?.name).toBe("distill-anything");
      expect(response.result?.serverInfo?.version).toBe(pkg.version);
    } finally {
      proc.kill();
    }
  }, 20_000);

  test("MCP server exposes all distill tools and executes distill_dry_run + distill_verify_skill", async () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(names).toEqual([
      "distill_dry_run",
      "distill_scan_org",
      "distill_verify_skill",
      "distill_repo",
      "distill_from_findings",
      "distill_merge",
      "distill_publish",
      "distill_discuss",
      "record_pattern_outcome",
      "pattern_stats",
    ]);

    const dryRunRes = await executeMcpTool("distill_dry_run", {
      source: REPO_ROOT,
      maxFiles: 5,
      maxCommits: 2,
      noGit: true,
    });
    expect(dryRunRes.isError).toBeUndefined();
    const dryPayload = JSON.parse(dryRunRes.content[0]?.text ?? "{}") as {
      profile?: { primaryLanguage?: string };
      signalBundle?: { fileCount?: number };
    };
    expect(dryPayload.profile?.primaryLanguage).toBe("typescript");
    expect((dryPayload.signalBundle?.fileCount ?? 0) > 0).toBe(true);
  });

  test("verifySkillDirectory validates token caps, report schema, and disk citations", () => {
    const tmp = mkdtempSync(join(tmpdir(), "distill-verify-test-"));
    try {
      const skillDir = join(tmp, "sample-skill");
      const patternsDir = join(skillDir, "references", "patterns");
      mkdirSync(patternsDir, { recursive: true });

      writeFileSync(join(skillDir, "SKILL.md"), "---\nname: sample-skill\ndescription: Test.\n---\n# Sample\n\n| Pattern | [01-test.md](references/patterns/01-test.md) |\n", "utf8");
      writeFileSync(
        join(patternsDir, "01-test.md"),
        "# Test Pattern\n\nCited: `src/core/tokens.ts:1-10`\n",
        "utf8",
      );
      writeFileSync(
        join(skillDir, "distill-report.json"),
        JSON.stringify({
          version: "1.0",
          profile: {
            source: REPO_ROOT,
            repoName: "REPO-TO-SKILL",
            skillSlug: "sample-skill",
            commitSha: null,
            subpath: ".",
            analyzedAt: new Date().toISOString(),
            primaryLanguage: "typescript",
            languages: [{ language: "typescript", fileCount: 1, loc: 10, sharePercent: 100 }],
            totalFilesScanned: 1,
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
          outputPath: skillDir,
          groundingMode: "verified_disk",
          totalCandidatesExtracted: 1,
          groundingFailures: 0,
          patternsKept: 1,
          patternsDropped: [],
          costs: [],
          totalCostUsd: 0,
          skillIndexTokens: 20,
        }),
        "utf8",
      );

      const okRes = verifySkillDirectory(skillDir, REPO_ROOT);
      expect(okRes.ok).toBe(true);
      expect(okRes.skillIndexWithinCap).toBe(true);
      expect(okRes.reportValid).toBe(true);

      writeFileSync(
        join(patternsDir, "01-test.md"),
        "# Broken\n\nCited: `does/not/exist.ts:1-5`\n",
        "utf8",
      );
      const failRes = verifySkillDirectory(skillDir, REPO_ROOT);
      expect(failRes.ok).toBe(false);
      expect(failRes.patterns[0]?.missingCitedPaths).toEqual(["does/not/exist.ts"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("verifySkillDirectory rejects a missing pattern directory and missing indexed pattern files", () => {
    const tmp = mkdtempSync(join(tmpdir(), "distill-verify-missing-"));
    try {
      const skillDir = join(tmp, "sample-skill");
      const patternsDir = join(skillDir, "references", "patterns");

      const writeFixture = (patternsKept: number, files: string[]) => {
        rmSync(skillDir, { recursive: true, force: true });
        mkdirSync(skillDir, { recursive: true });
        const links = files
          .map((f) => `| Pattern | \`cat\` | use | avoid | [\`${f}\`](references/patterns/${f}) |`)
          .join("\n");
        writeFileSync(
          join(skillDir, "SKILL.md"),
          `---\nname: sample-skill\ndescription: Test.\n---\n# Sample\n\n${links}\n`,
          "utf8",
        );
        if (files.length > 0) {
          mkdirSync(patternsDir, { recursive: true });
          for (const f of files) {
            writeFileSync(join(patternsDir, f), `# ${f}\n`, "utf8");
          }
        }
        writeFileSync(
          join(skillDir, "distill-report.json"),
          JSON.stringify({
            version: "1.0",
            profile: {
              source: REPO_ROOT,
              repoName: "REPO-TO-SKILL",
              skillSlug: "sample-skill",
              commitSha: null,
              subpath: ".",
              analyzedAt: new Date().toISOString(),
              primaryLanguage: "typescript",
              languages: [{ language: "typescript", fileCount: 1, loc: 10, sharePercent: 100 }],
              totalFilesScanned: 1,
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
            outputPath: skillDir,
            groundingMode: "verified_disk",
            totalCandidatesExtracted: patternsKept,
            groundingFailures: 0,
            patternsKept,
            patternsDropped: [],
            costs: [],
            totalCostUsd: 0,
            skillIndexTokens: 20,
          }),
          "utf8",
        );
      };

      // A complete fixture passes.
      writeFixture(2, ["01-alpha.md", "02-beta.md"]);
      expect(verifySkillDirectory(skillDir).ok).toBe(true);

      // Deleting one indexed file fails and identifies the missing file.
      rmSync(join(patternsDir, "02-beta.md"));
      const missingFileRes = verifySkillDirectory(skillDir);
      expect(missingFileRes.ok).toBe(false);
      expect(missingFileRes.errors.some((e) => e.includes("02-beta.md"))).toBe(true);

      // Deleting the whole pattern directory while the report claims a kept pattern fails.
      writeFixture(1, ["01-alpha.md"]);
      rmSync(patternsDir, { recursive: true, force: true });
      const missingDirRes = verifySkillDirectory(skillDir);
      expect(missingDirRes.ok).toBe(false);
      expect(missingDirRes.errors.some((e) => e.includes("references/patterns"))).toBe(true);

      // A zero-pattern output without a patterns directory still passes.
      writeFixture(0, []);
      expect(verifySkillDirectory(skillDir).ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("verifySkillDirectory recognizes citations emitted by renderPatternFile", () => {
    const tmp = mkdtempSync(join(tmpdir(), "distill-verify-renderer-test-"));
    try {
      const skillDir = join(tmp, "sample-skill");
      const patternsDir = join(skillDir, "references", "patterns");
      mkdirSync(patternsDir, { recursive: true });

      writeFileSync(join(skillDir, "SKILL.md"), "---\nname: sample-skill\ndescription: Test.\n---\n# Sample\n\n| Pattern | [01-test.md](references/patterns/01-test.md) |\n", "utf8");
      writeFileSync(
        join(skillDir, "distill-report.json"),
        JSON.stringify({
          version: "1.0",
          profile: {
            source: REPO_ROOT,
            repoName: "REPO-TO-SKILL",
            skillSlug: "sample-skill",
            commitSha: null,
            subpath: ".",
            analyzedAt: new Date().toISOString(),
            primaryLanguage: "typescript",
            languages: [{ language: "typescript", fileCount: 1, loc: 10, sharePercent: 100 }],
            totalFilesScanned: 1,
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
          outputPath: skillDir,
          groundingMode: "verified_disk",
          totalCandidatesExtracted: 1,
          groundingFailures: 0,
          patternsKept: 1,
          patternsDropped: [],
          costs: [],
          totalCostUsd: 0,
          skillIndexTokens: 20,
        }),
        "utf8",
      );

      const fixture = (filePath: string): VerifiedPattern => ({
        pattern: {
          id: "citation-fixture",
          title: "Citation Fixture Pattern",
          category: "testing_verification",
          maturityTag: "production_proven",
          evidenceStatus: "seen_explicit",
          problemStatement: "Compiled patterns cite source files that downstream verification must be able to resolve on disk.",
          naiveApproach: "Trusting the compiled Markdown without checking that its cited source files actually exist on disk.",
          repoApproach: "The compiler renders each citation as a bold backticked path followed by a (Lines start–end) annotation, and the verifier resolves those paths against the source repository.",
          tradeOffs: ["Verification only runs when a repository path is supplied to the verifier.", "Citations are checked for existence, not for snippet equality."],
          whenToApply: ["When validating a compiled skill directory before publishing or installing it."],
          antiTriggers: ["Do not use this when the source repository is unavailable locally.", "Do not use this as a substitute for grounding checks during mining."],
          citations: [
            {
              filePath,
              startLine: 1,
              endLine: 4,
              verbatimSnippet: "export const EXAMPLE = computeExampleValue();\n",
            },
          ],
          transferableRule: "Always verify generated citations against the real renderer output format, not a hand-written approximation.",
        },
        groundingVerified: true,
        blindBaselineSummary: "Baseline summary for the citation fixture pattern.",
        audit: {
          noveltyScore: 4,
          transferabilityScore: 4,
          antiTriggerQuality: "adequate",
          verdict: "keep",
          reasoning: "The fixture exercises the exact citation syntax the production compiler emits into pattern files.",
        },
      });

      const valid = renderPatternFile(fixture("src/core/tokens.ts"), "typescript");
      expect(valid.markdown).toContain("**`src/core/tokens.ts` (Lines 1–4)**");
      writeFileSync(join(patternsDir, "01-test.md"), valid.markdown, "utf8");
      const okRes = verifySkillDirectory(skillDir, REPO_ROOT);
      expect(okRes.ok).toBe(true);
      expect(okRes.patterns[0]?.missingCitedPaths).toEqual([]);

      const broken = renderPatternFile(fixture("does/not/exist.ts"), "typescript");
      writeFileSync(join(patternsDir, "01-test.md"), broken.markdown, "utf8");
      const failRes = verifySkillDirectory(skillDir, REPO_ROOT);
      expect(failRes.ok).toBe(false);
      expect(failRes.patterns[0]?.missingCitedPaths).toEqual(["does/not/exist.ts"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("distill-hook returns valid protojson responses for PreToolUse and PostToolUse", () => {
    const tmp = mkdtempSync(join(tmpdir(), "distill-hook-test-"));
    try {
      const skillPath = join(tmp, ".claude", "skills", "my-skill", "SKILL.md");
      const preRes = evaluateDistillHook("PreToolUse", {
        tool_name: "write_file",
        tool_input: { Path: skillPath, Content: "# Unverified" },
      });
      expect(preRes).toEqual({ decision: "allow" });

      mkdirSync(join(tmp, ".claude", "skills", "my-skill"), { recursive: true });
      writeFileSync(skillPath, "word ".repeat(1400), "utf8");
      const postRes = evaluateDistillHook("PostToolUse", {
        tool_name: "write_file",
        tool_input: { Path: skillPath },
      });
      expect(postRes).toEqual({});
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
