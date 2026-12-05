import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { InvalidModelError, parseModelId } from "../../src/core/llm";

const REPO_ROOT = resolve(import.meta.dir, "../..");

describe("Codex-only provider contract", () => {
  it("parseModelId accepts only codex:<model>", () => {
    expect(parseModelId("codex:gpt-6.2-sol")).toEqual({ provider: "codex", modelName: "gpt-6.2-sol" });
    expect(() => parseModelId("anthropic:claude-sonnet-4")).toThrow(InvalidModelError);
    expect(() => parseModelId("openai:gpt-5")).toThrow(InvalidModelError);
    expect(() => parseModelId("google:gemini-2.5-pro")).toThrow(InvalidModelError);
  });
});

describe("contributor docs agree with the Codex-only contract", () => {
  const contributing = readFileSync(join(REPO_ROOT, "CONTRIBUTING.md"), "utf8");
  const bugTemplate = readFileSync(join(REPO_ROOT, ".github/ISSUE_TEMPLATE/bug_report.yml"), "utf8");

  it("CONTRIBUTING.md does not present API keys as alternative runtimes", () => {
    expect(contributing).not.toMatch(/or an API key/i);
    expect(contributing).toContain("Codex CLI");
    expect(contributing).toContain("codex:<model>");
  });

  it("CONTRIBUTING.md preserves the offline unit-test instructions", () => {
    expect(contributing).toContain("Unit tests run offline");
  });

  it("bug template does not suggest another provider exists", () => {
    expect(bugTemplate).not.toContain("another provider");
  });

  it("bug template reserves N/A for Codex-free dry runs and offline tests", () => {
    expect(bugTemplate).toMatch(/dry runs?/i);
    expect(bugTemplate).toMatch(/offline unit tests/i);
  });
});
