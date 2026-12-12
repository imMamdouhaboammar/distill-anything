import type { DiscoveredFile } from "../01-ingest";
import type { RepoSkeleton, SkeletonFile } from "../../schemas/signal-bundle";
import { countTokens } from "../../core/tokens";

export interface SkeletonOptions {
  /** Hard cap on rendered skeleton tokens. */
  maxTokens?: number;
  /** Max rendered lines (symbols + doc lines) per file. */
  maxLinesPerFile?: number;
  /** Core-file scores used to order files (higher first). */
  priorityScores?: Map<string, number>;
}

const DEFAULT_MAX_TOKENS = 12_000;
const DEFAULT_MAX_LINES_PER_FILE = 40;
const MAX_SIGNATURE_CHARS = 160;
const MAX_DOC_LINES = 3;

interface DeclarationRule {
  pattern: RegExp;
  nameGroup: number;
}

// Line-based declaration extraction per language family. The skeleton is a
// navigation map for fetch requests, not program analysis: coarse but
// deterministic, and every entry carries its true 1-indexed start line so
// symbol fetches can slice exact ranges.
const DECLARATION_RULES: Record<string, DeclarationRule[]> = {
  typescript: [
    { pattern: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:export\s+)?interface\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:export\s+)?type\s+(\w+)\s*=/, nameGroup: 1 },
    { pattern: /^\s*(?:export\s+)?enum\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:export\s+)?const\s+(\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?\(/, nameGroup: 1 },
  ],
  javascript: [
    { pattern: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:export\s+)?class\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?\(/, nameGroup: 1 },
  ],
  python: [
    { pattern: /^\s*(?:async\s+)?def\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*class\s+(\w+)/, nameGroup: 1 },
  ],
  rust: [
    { pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?(\w+)/, nameGroup: 1 },
  ],
  go: [
    { pattern: /^func\s+(?:\(\w+\s+\*?\w+\)\s+)?(\w+)/, nameGroup: 1 },
    { pattern: /^type\s+(\w+)\s+(?:struct|interface)/, nameGroup: 1 },
  ],
  cpp: [
    { pattern: /^\s*(?:class|struct)\s+(\w+)/, nameGroup: 1 },
    { pattern: /^\w[\w:<>*& ]+?\s+(\w+)\s*\([^;]*\)\s*\{?\s*$/, nameGroup: 1 },
  ],
};
DECLARATION_RULES.tsx = DECLARATION_RULES.typescript ?? [];
DECLARATION_RULES.cuda = DECLARATION_RULES.cpp ?? [];

const COMMENT_PREFIX = /^\s*(?:\/\/|#|\/\*|\*|""")/;

function leadingDocLines(lines: string[]): string[] {
  const docs: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      if (docs.length > 0) break;
      continue;
    }
    if (!COMMENT_PREFIX.test(line)) break;
    docs.push(trimmed.replace(/^(?:\/\/+|#+|\/\*+|\*+|""")\s?/, "").slice(0, MAX_SIGNATURE_CHARS));
    if (docs.length >= MAX_DOC_LINES) break;
  }
  return docs;
}

function extractSkeletonFile(file: DiscoveredFile, maxLines: number): SkeletonFile | null {
  const rules = DECLARATION_RULES[file.language];
  if (!rules) return null;
  const lines = file.content.replace(/\r\n/g, "\n").split("\n");
  const docLines = leadingDocLines(lines);
  const symbols: SkeletonFile["symbols"] = [];
  const symbolBudget = Math.max(0, maxLines - docLines.length);
  for (let i = 0; i < lines.length && symbols.length < symbolBudget; i++) {
    const line = lines[i] ?? "";
    for (const rule of rules) {
      const match = rule.pattern.exec(line);
      if (match) {
        const name = match[rule.nameGroup];
        if (name) {
          symbols.push({
            name,
            signature: line.trim().slice(0, MAX_SIGNATURE_CHARS),
            startLine: i + 1,
          });
        }
        break;
      }
    }
  }
  if (symbols.length === 0 && docLines.length === 0) return null;
  return { path: file.relPath, language: file.language, symbols, docLines };
}

function renderSkeletonFile(file: SkeletonFile): string {
  const lines = [`### ${file.path} (${file.language})`];
  for (const doc of file.docLines) lines.push(`  doc: ${doc}`);
  for (const symbol of file.symbols) lines.push(`  L${symbol.startLine} ${symbol.signature}`);
  return lines.join("\n");
}

/** Renders the skeleton as the compact map shown to the drill-down model. */
export function renderSkeleton(skeleton: RepoSkeleton): string {
  return skeleton.files.map(renderSkeletonFile).join("\n\n");
}

/**
 * Builds the deterministic repo skeleton: every code file's declarations and
 * leading docs, prioritized by core score, under a hard token cap.
 */
export function buildRepoSkeleton(files: DiscoveredFile[], options: SkeletonOptions = {}): RepoSkeleton {
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const maxLines = options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE;
  const priorities = options.priorityScores ?? new Map<string, number>();

  const candidates = files
    .filter((f) => f.language !== "markdown")
    .sort((a, b) => {
      const byPriority = (priorities.get(b.relPath) ?? 0) - (priorities.get(a.relPath) ?? 0);
      return byPriority !== 0 ? byPriority : a.relPath.localeCompare(b.relPath);
    });

  const selected: SkeletonFile[] = [];
  let totalTokens = 0;
  let truncatedFiles = 0;
  for (const file of candidates) {
    const skeletonFile = extractSkeletonFile(file, maxLines);
    if (!skeletonFile) continue;
    const cost = countTokens(renderSkeletonFile(skeletonFile)) + 2;
    if (totalTokens + cost > maxTokens) {
      truncatedFiles += 1;
      continue;
    }
    selected.push(skeletonFile);
    totalTokens += cost;
  }

  return { files: selected, totalTokens, truncatedFiles };
}
