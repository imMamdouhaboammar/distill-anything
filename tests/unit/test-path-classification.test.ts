import { describe, expect, it } from "bun:test";
import { isTestFilePath } from "../../src/stages/01-ingest";

// Regression coverage for issue #68: a file under a root-level __tests__/
// directory without a .test/.spec suffix was classified as production source,
// while the same file nested under a package was classified as a test.
describe("isTestFilePath directory conventions", () => {
  const cases: Array<[string, boolean]> = [
    // Root-level test directories
    ["__tests__/helpers.ts", true],
    ["__tests__/fixtures/data.ts", true],
    ["tests/helpers.ts", true],
    ["test/helpers.ts", true],
    // Nested test directories
    ["pkg/__tests__/helpers.ts", true],
    ["pkg/tests/helpers.ts", true],
    ["pkg/test/helpers.ts", true],
    ["a/b/__tests__/deep/helpers.ts", true],
    // Case-insensitive directory match
    ["__TESTS__/helpers.ts", true],
    // Test-file suffix conventions still apply anywhere
    ["src/widget.test.ts", true],
    ["src/widget.spec.ts", true],
    // Ordinary source files are unaffected
    ["src/core.ts", false],
    ["src/__tests__utils/helpers.ts", false],
    ["src/contest/helpers.ts", false],
    ["index.ts", false],
  ];

  it.each(cases)("classifies %s as test=%s", (relPath, expected) => {
    expect(isTestFilePath(relPath)).toBe(expected);
  });
});
