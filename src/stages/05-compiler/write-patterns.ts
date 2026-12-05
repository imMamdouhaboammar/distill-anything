import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VerifiedPattern } from "../../schemas/novelty";
import { renderPatternFile } from "./render-pattern";

/** Generated pattern files are named "NN-<pattern-id>.md" (zero-padded index). */
export function patternFilename(pattern: VerifiedPattern["pattern"], idx: number): string {
  return `${String(idx + 1).padStart(2, "0")}-${pattern.id}.md`;
}

// Only files following the generated naming scheme are managed by the writer;
// anything else in the directory is treated as user-owned and left untouched.
const GENERATED_PATTERN_FILE = /^\d{2,}-.+\.md$/;

/**
 * Renders every kept pattern in memory first, then replaces the generated
 * pattern set in `patternsDir`: stale generated files from a previous run are
 * removed so the directory matches the new index and report, while files that
 * do not follow the generated naming scheme are preserved. Rendering before
 * any disk mutation means a render failure leaves the previous valid output
 * untouched.
 */
export function writePatternFiles(params: {
  patternsDir: string;
  patterns: VerifiedPattern[];
  primaryLanguage: string;
}): string[] {
  const rendered = params.patterns.map((vp, idx) => ({
    filename: patternFilename(vp.pattern, idx),
    markdown: renderPatternFile(vp, params.primaryLanguage).markdown,
  }));
  const current = new Set(rendered.map((file) => file.filename));

  mkdirSync(params.patternsDir, { recursive: true });
  for (const entry of readdirSync(params.patternsDir)) {
    if (GENERATED_PATTERN_FILE.test(entry) && !current.has(entry)) {
      rmSync(join(params.patternsDir, entry));
    }
  }
  for (const file of rendered) {
    writeFileSync(join(params.patternsDir, file.filename), file.markdown);
  }
  return rendered.map((file) => file.filename);
}
