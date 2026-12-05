import { extname } from "node:path";
import type { VerifiedPattern } from "../../schemas/novelty";
import { countTokens, truncateToTokens } from "../../core/tokens";

const PATTERN_HARD_CAP = 900;

const EXT_TO_FENCE: Record<string, string> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".h": "cpp",
  ".c": "c",
  ".cu": "cuda",
  ".cuh": "cuda",
  ".md": "markdown",
  ".sql": "sql",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
};

function inferFenceLanguage(filePath: string, fallback: string): string {
  return EXT_TO_FENCE[extname(filePath).toLowerCase()] ?? fallback;
}

function limitWords(text: string, maxWords: number): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ")}…`;
}

function formatPatternMarkdown(
  vp: VerifiedPattern,
  primaryLanguage: string,
  snippetMaxLines?: number,
  listWordLimit?: number,
  snippetMaxTokens?: number,
): string {
  const { pattern, audit } = vp;
  const lines: string[] = [
    `# ${pattern.title}`,
    "",
    `- **Category**: \`${pattern.category}\``,
    `- **Maturity**: \`${pattern.maturityTag}\``,
    `- **Evidence**: \`${pattern.evidenceStatus}\``,
    `- **Novelty Audit**: \`${audit.noveltyScore}/5\` (Transferability: \`${audit.transferabilityScore}/5\`)`,
    ...(audit.noveltyScore === 3
      ? ["- **Note**: Partial Baseline Overlap (3/5) — retained under min-novelty=3; verify value against your target model"]
      : []),
    "",
    "## Problem",
    pattern.problemStatement,
    "",
    "## Default Approach (And Why It Breaks)",
    pattern.naiveApproach,
    "",
    "## Repository Pattern",
    pattern.repoApproach,
    "",
    "## Verified Source Evidence",
  ];

  for (const c of pattern.citations) {
    const commitPart = c.commitSha ? ` · Commit \`${c.commitSha}\`` : "";
    let snippet = c.verbatimSnippet;
    let endLine = c.endLine;

    let condensedNote = "";
    if (snippetMaxLines !== undefined) {
      const sLines = snippet.split("\n");
      if (sLines.length > snippetMaxLines) {
        snippet = `${sLines.slice(0, snippetMaxLines).join("\n")}\n// ... [condensed for token budget]`;
        endLine = Math.min(c.endLine, c.startLine + snippetMaxLines - 1);
        condensedNote = " *(excerpt condensed)*";
      }
    }
    if (snippetMaxTokens !== undefined) {
      const truncated = truncateToTokens(snippet, snippetMaxTokens);
      if (truncated.truncated) {
        snippet = truncated.text;
        condensedNote = " *(excerpt condensed)*";
      }
    }

    const fenceLang = inferFenceLanguage(c.filePath, primaryLanguage);
    lines.push(
      `**\`${c.filePath}\` (Lines ${c.startLine}–${endLine})**${commitPart}${condensedNote}`,
      `\`\`\`${fenceLang}`,
      snippet,
      "```",
      "",
    );
  }

  const listText = (text: string): string =>
    listWordLimit !== undefined ? limitWords(text, listWordLimit) : text;

  lines.push("## Trade-Offs", "");
  for (const t of pattern.tradeOffs) lines.push(`* ${listText(t)}`);

  lines.push("", "## When to Apply", "");
  for (const w of pattern.whenToApply) lines.push(`* ${listText(w)}`);

  lines.push("", "## Anti-Triggers (Do NOT Apply When)", "");
  for (const a of pattern.antiTriggers) lines.push(`* ${listText(a)}`);

  return `${lines.join("\n")}\n`;
}

/** Renders an individual pattern file and enforces the <= 900 token hard cap. */
export function renderPatternFile(
  vp: VerifiedPattern,
  primaryLanguage: string,
): { markdown: string; tokenCount: number } {
  let markdown = formatPatternMarkdown(vp, primaryLanguage);
  let tokens = countTokens(markdown);
  if (tokens <= PATTERN_HARD_CAP) {
    return { markdown, tokenCount: tokens };
  }

  for (const maxLines of [25, 15, 8, 4]) {
    markdown = formatPatternMarkdown(vp, primaryLanguage, maxLines);
    tokens = countTokens(markdown);
    if (tokens <= PATTERN_HARD_CAP) {
      return { markdown, tokenCount: tokens };
    }
  }

  // Prose fallback: schema places no length bound on tradeOffs/whenToApply/
  // antiTriggers entries, so word-limit them (and finally the snippets
  // themselves) until the cap holds. Entries are truncated, never dropped,
  // so every section and citation stays present.
  const prosePasses: Array<{ listWordLimit: number; snippetMaxTokens?: number }> = [
    { listWordLimit: 30 },
    { listWordLimit: 18 },
    { listWordLimit: 10, snippetMaxTokens: 200 },
    { listWordLimit: 6, snippetMaxTokens: 100 },
  ];
  for (const pass of prosePasses) {
    markdown = formatPatternMarkdown(vp, primaryLanguage, 4, pass.listWordLimit, pass.snippetMaxTokens);
    tokens = countTokens(markdown);
    if (tokens <= PATTERN_HARD_CAP) {
      return { markdown, tokenCount: tokens };
    }
  }

  throw new Error(
    `Pattern "${vp.pattern.id}" cannot be rendered within the ${PATTERN_HARD_CAP}-token hard cap ` +
      `even after maximum deterministic compression (${tokens} tokens); refusing to emit a nonconforming artifact.`,
  );
}
