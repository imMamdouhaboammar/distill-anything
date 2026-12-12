import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { BudgetExceededError, type BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import {
  DocClaimsOutputSchema,
  DocConflictVerdictSchema,
  type DocCitation,
  type DocCodeEvidence,
  type DocConflictFinding,
} from "../../schemas/doc-conflicts";
import type { SignalBundle, SignalFile } from "../../schemas/signal-bundle";

/**
 * Doc-vs-code conflict mining (issue #207): claims extracted from the
 * architecture-doc bucket are confronted with code evidence selected by
 * deterministic term matching. A contradiction becomes a finding only
 * when BOTH citations verify verbatim on disk; anything else degrades to
 * unverifiable. Findings are verified facts, not patterns — they never
 * enter novelty gating.
 */

const MAX_CLAIMS = 12;
const MAX_EVIDENCE_FILES = 3;
const MAX_EXCERPT_CHARS = 1500;
const MAX_TERM_LINE_HITS = 5;

export interface DocClaimStats {
  claimsChecked: number;
  supported: number;
  unverifiable: number;
}

export interface DocConflictResult {
  findings: DocConflictFinding[];
  stats: DocClaimStats;
  skippedForBudget?: boolean;
}

export interface CodeEvidenceSelection {
  path: string;
  excerpt: string;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Reads a file under the analysis root with the grounder's containment rules. */
function readDiskLines(analysisRoot: string, filePath: string): string[] | undefined {
  const root = resolve(analysisRoot);
  const normalizedRoot = root.endsWith(sep) ? root : `${root}${sep}`;
  const targetPath = resolve(root, filePath);
  if (targetPath !== root && !targetPath.startsWith(normalizedRoot)) return undefined;
  if (!existsSync(targetPath)) return undefined;
  try {
    const physicalRoot = realpathSync(root);
    const physicalTarget = realpathSync(targetPath);
    const physicalPrefix = physicalRoot.endsWith(sep) ? physicalRoot : `${physicalRoot}${sep}`;
    if (!physicalTarget.startsWith(physicalPrefix)) return undefined;
    const stat = statSync(physicalTarget);
    if (!stat.isFile() || stat.size > 250 * 1024) return undefined;
    return readFileSync(physicalTarget, "utf8").replace(/\r\n/g, "\n").split("\n");
  } catch {
    return undefined;
  }
}

/** Finds a whitespace-normalized needle in disk lines; returns 1-indexed span. */
function findQuoteSpan(
  lines: string[],
  needle: string,
  claimedLine?: number,
): { startLine: number; endLine: number } | undefined {
  const normNeedle = collapseWhitespace(needle);
  if (normNeedle.length < 5) return undefined;
  const normLines = lines.map(collapseWhitespace);

  const singleLineHits = normLines.flatMap((line, idx) => (line.includes(normNeedle) ? [idx] : []));
  if (singleLineHits.length > 0) {
    const target = (claimedLine ?? 1) - 1;
    const best = singleLineHits.reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a));
    return { startLine: best + 1, endLine: best + 1 };
  }

  // Multi-line needle: search the space-joined text and map offsets to lines.
  const offsets: number[] = [];
  let joined = "";
  for (const line of normLines) {
    offsets.push(joined.length);
    joined += `${line} `;
  }
  const at = joined.indexOf(normNeedle);
  if (at < 0) return undefined;
  const lineAt = (offset: number): number => {
    let line = 0;
    for (let i = 0; i < offsets.length; i++) {
      if (offsets[i]! <= offset) line = i;
    }
    return line + 1;
  };
  return { startLine: lineAt(at), endLine: lineAt(at + normNeedle.length - 1) };
}

function wasShown(numbered: string, disk: string[], start: number, end: number): boolean {
  const shown = new Map<number, string>();
  for (const line of numbered.split("\n")) {
    const match = /^(\d+) \| (.*)$/.exec(line);
    if (match) shown.set(Number(match[1]), match[2]!);
  }
  for (let line = start; line <= end; line++) {
    if (!shown.has(line) || shown.get(line) !== disk[line - 1]) return false;
  }
  return true;
}

/**
 * Verifies a doc quote verbatim on disk (whitespace-normalized), correcting
 * line-number drift. Returns the disk text as the citation quote.
 */
export function verifyQuoteOnDisk(
  analysisRoot: string,
  filePath: string,
  quote: string,
  claimedLine?: number,
  numberedContent?: string,
): DocCitation | undefined {
  const lines = readDiskLines(analysisRoot, filePath);
  if (!lines) return undefined;
  const span = findQuoteSpan(lines, quote, claimedLine);
  if (!span || (numberedContent !== undefined && !wasShown(numberedContent, lines, span.startLine, span.endLine))) return undefined;
  const diskText = collapseWhitespace(lines.slice(span.startLine - 1, span.endLine).join(" "));
  return {
    file: filePath,
    line: span.startLine,
    quote: diskText.length > 500 ? diskText.slice(0, 500) : diskText,
  };
}

/** Verifies a code excerpt verbatim on disk; returns the disk slice as evidence. */
function verifyExcerptOnDisk(
  analysisRoot: string,
  filePath: string,
  excerpt: string,
  claimedLine: number | undefined,
  numberedExcerpt: string,
): DocCodeEvidence | undefined {
  const lines = readDiskLines(analysisRoot, filePath);
  if (!lines) return undefined;
  const span = findQuoteSpan(lines, excerpt, claimedLine);
  if (!span || !wasShown(numberedExcerpt, lines, span.startLine, span.endLine)) return undefined;
  const diskText = lines.slice(span.startLine - 1, span.endLine).join("\n").trimEnd();
  return {
    file: filePath,
    line: span.startLine,
    excerpt: diskText.length > 1000 ? diskText.slice(0, 1000) : diskText,
  };
}

interface NumberedLine {
  line: number;
  text: string;
}

function parseNumberedLines(numberedContent: string): NumberedLine[] {
  return numberedContent.split("\n").map((raw, idx) => {
    const match = /^(\d+) \| ?/.exec(raw);
    return match
      ? { line: Number(match[1]), text: raw.slice(match[0].length) }
      : { line: idx + 1, text: raw };
  });
}

/** Lowercase word tokens, splitting identifiers on separators and camelCase. */
function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.split(/[^A-Za-z0-9]+/)) {
    if (!raw) continue;
    tokens.add(raw.toLowerCase());
    for (const part of raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(" ")) {
      tokens.add(part.toLowerCase());
    }
  }
  return tokens;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "when", "that", "this", "from", "are", "not",
  "use", "used", "using", "all", "any", "per", "via", "its", "has", "have",
  "will", "can", "may", "one", "two", "new", "set", "get", "every", "each",
]);

function claimTerms(claimText: string): string[] {
  return [...tokenize(claimText)].filter(
    (term) => !STOPWORDS.has(term) && (/^\d+$/.test(term) ? term.length >= 2 : term.length >= 3),
  );
}

function buildExcerpt(lines: NumberedLine[], hitIndexes: number[]): string {
  const windows: Array<[number, number]> = [];
  for (const hit of hitIndexes) {
    const start = Math.max(0, hit - 2);
    const end = Math.min(lines.length - 1, hit + 2);
    const last = windows[windows.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      windows.push([start, end]);
    }
  }
  const rendered = windows
    .map(([start, end]) =>
      lines
        .slice(start, end + 1)
        .map((l) => `${String(l.line).padStart(4, "0")} | ${l.text}`)
        .join("\n"),
    )
    .join("\n…\n");
  if (rendered.length <= MAX_EXCERPT_CHARS) return rendered;
  const cut = rendered.slice(0, MAX_EXCERPT_CHARS);
  const lastNewline = cut.lastIndexOf("\n");
  return lastNewline > 0 ? cut.slice(0, lastNewline) : cut;
}

/**
 * Deterministic code-evidence selection: core files are scored by claim-term
 * line hits (identifiers split, numbers kept); files named in the claim are
 * forced in. Returns bounded excerpts around matching lines.
 */
export function selectCodeEvidence(claimText: string, bundle: SignalBundle): CodeEvidenceSelection[] {
  const terms = claimTerms(claimText);
  if (terms.length === 0) return [];
  const lowerClaim = claimText.toLowerCase();

  const scored = bundle.files
    .filter((f) => f.bucket === "core_architecture")
    .map((file) => {
      const lines = parseNumberedLines(file.numberedContent);
      const lineTokens = lines.map((l) => tokenize(l.text));
      const hitIndexes: number[] = [];
      let score = 0;
      for (const term of terms) {
        let hits = 0;
        lineTokens.forEach((tokens, idx) => {
          if (tokens.has(term)) {
            hits += 1;
            if (!hitIndexes.includes(idx)) hitIndexes.push(idx);
          }
        });
        score += Math.min(hits, MAX_TERM_LINE_HITS);
      }
      const base = file.path.split("/").pop() ?? file.path;
      const named = lowerClaim.includes(file.path.toLowerCase()) || lowerClaim.includes(base.toLowerCase());
      if (named) score += 1000;
      hitIndexes.sort((a, b) => a - b);
      return { file, lines, hitIndexes, score };
    })
    .filter((entry) => entry.score > 0 && entry.hitIndexes.length > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_EVIDENCE_FILES);

  return scored.map(({ file, lines, hitIndexes }) => ({
    path: file.path,
    excerpt: buildExcerpt(lines, hitIndexes),
  }));
}

function buildDocSections(docs: SignalFile[]): string {
  return docs
    .map((f) => `### File: ${f.path}\n\`\`\`markdown\n${f.numberedContent}\n\`\`\``)
    .join("\n\n");
}

/**
 * Runs the doc-vs-code conflict pass over the bundle's architecture docs.
 * Budget exhaustion keeps partial findings and flags the skip, mirroring
 * the test-evidence pass.
 */
export async function mineDocConflicts(params: {
  bundle: SignalBundle;
  analysisRoot: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm | undefined;
}): Promise<DocConflictResult> {
  const invokeLlm = params.llmCall ?? callStructuredLlm;
  const findings: DocConflictFinding[] = [];
  const stats: DocClaimStats = { claimsChecked: 0, supported: 0, unverifiable: 0 };

  const docs = params.bundle.files.filter((f) => f.bucket === "architecture_doc");
  if (docs.length === 0) return { findings, stats };
  const docPaths = new Map(docs.map((d) => [d.path, d.numberedContent]));

  try {
    const { object } = await invokeLlm({
      stage: "doc_claims",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      prompt: renderTemplate(loadPromptTemplate("doc-claims.md"), {
        docSections: buildDocSections(docs),
      }),
      schema: DocClaimsOutputSchema,
      maxOutputTokens: 1000,
      budget: params.budget,
    });

    const verifiedClaims: Array<{ claim: string; docCitation: DocCitation }> = [];
    for (const claim of object.claims) {
      const source = docPaths.get(claim.docFile);
      if (source === undefined) continue;
      const docCitation = verifyQuoteOnDisk(params.analysisRoot, claim.docFile, claim.quote, claim.docLine, source);
      if (!docCitation) continue;
      verifiedClaims.push({ claim: claim.claim, docCitation });
      if (verifiedClaims.length >= MAX_CLAIMS) break;
    }

    for (const { claim, docCitation } of verifiedClaims) {
      stats.claimsChecked += 1;
      const evidence = selectCodeEvidence(`${claim} ${docCitation.quote}`, params.bundle);
      if (evidence.length === 0) {
        stats.unverifiable += 1;
        continue;
      }
      const { object: verdict } = await invokeLlm({
        stage: "doc_conflict",
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
        codexPath: params.codexPath,
        prompt: renderTemplate(loadPromptTemplate("doc-conflict.md"), {
          claim,
          quote: docCitation.quote,
          docFile: docCitation.file,
          docLine: String(docCitation.line),
          codeEvidence: evidence.map((e) => `--- ${e.path} ---\n${e.excerpt}`).join("\n\n"),
        }),
        schema: DocConflictVerdictSchema,
        maxOutputTokens: 500,
        budget: params.budget,
      });

      if (verdict.verdict === "unverifiable") {
        stats.unverifiable += 1;
        continue;
      }
      const cited = verdict.codeEvidence;
      const shown = cited ? evidence.find((candidate) => candidate.path === cited.file) : undefined;
      const codeCitation =
        cited && shown
          ? verifyExcerptOnDisk(params.analysisRoot, cited.file, cited.excerpt, cited.line, shown.excerpt)
          : undefined;
      if (!codeCitation) {
        stats.unverifiable += 1;
        continue;
      }
      if (verdict.verdict === "supported") {
        stats.supported += 1;
        continue;
      }
      findings.push({ claim, docCitation, codeCitation, reasoning: verdict.reasoning });
    }
  } catch (error) {
    if (!(error instanceof BudgetExceededError)) throw error;
    return { findings, stats, skippedForBudget: true };
  }

  return { findings, stats };
}
