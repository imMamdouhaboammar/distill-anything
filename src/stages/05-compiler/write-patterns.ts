import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractMarkdownSection } from "../../core/markdown";

const generatedName = /^\d{2,}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

/** Only paths in the preceding generated index are eligible for replacement or cleanup. */
export function writeCompiledArtifact<T>(params: {
  skillDir: string;
  files: Array<{ filename: string; markdown: string }>;
  writeMetadata: () => T;
}): T {
  const { skillDir, files, writeMetadata } = params;
  const referencesDir = join(skillDir, "references");
  const patternsDir = join(referencesDir, "patterns");
  const indexPath = join(skillDir, "SKILL.md");
  const prior = new Set<string>();
  for (const metadataPath of [indexPath, join(skillDir, "distill-report.json")]) {
    const entry = lstatSync(metadataPath, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error("The prior metadata must be an ordinary file.");
  }
  if (lstatSync(indexPath, { throwIfNoEntry: false })) {
    const decisionTable = extractMarkdownSection(readFileSync(indexPath, "utf8"), "Pattern Decision Table");
    for (const row of decisionTable.split("\n")) {
      const name = /^\|.*\[\x60([^\x60]+)\x60\]\(references\/patterns\/\1\)\s*\|\s*$/.exec(row)?.[1];
      if (name && generatedName.test(name)) prior.add(name);
    }
  }

  for (const dir of [referencesDir, patternsDir]) {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) {
      throw new Error("The generated patterns path must contain ordinary directories.");
    }
  }

  const current = new Set<string>();
  for (const { filename } of files) {
    if (!generatedName.test(filename) || current.has(filename)) {
      throw new Error(`Invalid or duplicate generated pattern filename: "${filename}".`);
    }
    const dest = join(patternsDir, filename);
    const entry = lstatSync(dest, { throwIfNoEntry: false });
    if (entry && (!prior.has(filename) || !entry.isFile())) {
      throw new Error(`Refusing to replace unmanaged pattern "${filename}".`);
    }
    current.add(filename);
  }

  mkdirSync(patternsDir, { recursive: true });
  const staged = mkdtempSync(join(patternsDir, ".distill-"));
  try {
    for (const file of files) writeFileSync(join(staged, file.filename), file.markdown);
    for (const file of files) renameSync(join(staged, file.filename), join(patternsDir, file.filename));
    const result = writeMetadata();
    for (const filename of prior) {
      const path = join(patternsDir, filename);
      if (!current.has(filename) && lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path);
    }
    return result;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
