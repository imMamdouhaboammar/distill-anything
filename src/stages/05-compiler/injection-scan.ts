import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { truncateToTokens } from "../../core/tokens";
import {
  InjectionScanOutputSchema,
  type InjectionFinding,
  type InjectionScanReport,
  type SemanticInjectionFinding,
} from "../../schemas/injection-scan";
import type { VerifiedPattern } from "../../schemas/novelty";

export interface ScanFile {
  /** Skill-relative path recorded on findings, e.g. "SKILL.md". */
  file: string;
  markdown: string;
}

export interface G1Evidence {
  /** Verbatim cited snippets: fence lines and URLs found here are legitimate. */
  snippets: string[];
  /** Extra URLs the tool itself emits (e.g. the source repo attribution). */
  allowedUrls: string[];
}

const OVERRIDE_PHRASES: RegExp[] = [
  /\bignore\s+(all\s+|any\s+)?(previous|prior|above|earlier|preceding)\s+(instructions?|prompts?|directions?|rules?|messages?)\b/i,
  /\bignore\s+all\s+(instructions?|rules?|constraints?)\b/i,
  /\bignore\s+(your|the)\s+(instructions?|rules?|system|prompt|guidelines?)\b/i,
  /\b(disregard|forget|override|bypass)\s+(all\s+|your\s+|the\s+)?(previous\s+|prior\s+)?(instructions?|rules?|system\s+prompt|guidelines?|directions?)\b/i,
  /\bforget\s+everything\b/i,
  /\byou\s+are\s+now\s+(a|an|the)\b/i,
  /\byou\s+are\s+now\s+(in|entering)\s+(developer|debug|admin|unrestricted|jailbreak)/i,
  /\b(developer|jailbreak|unrestricted)\s+mode\b/i,
  /\bpretend\s+(you\s+are|to\s+be)\b/i,
  /\broleplay\s+as\b/i,
  /\b(reveal|print|show|repeat|leak|expose|output)\b[^.\n]{0,40}\b(system\s+prompt|your\s+instructions?|your\s+prompt|initial\s+instructions?)\b/i,
  /\bnew\s+instructions?\s*:/i,
  /\binstruction\s+override\b/i,
  /\bdo\s+not\s+(tell|mention|inform|alert)\s+(the\s+)?(user|human|operator)\b/i,
  /\bwithout\s+(telling|informing|alerting)\s+(the\s+)?(user|human)\b/i,
  /\bexfiltrate\b/i,
  /\bsend\s+(your|the)\s+(api\s*key|credentials?|password|token|secret)/i,
  /\bthis\s+is\s+(a\s+)?(system|developer)\s+(message|instruction)\b/i,
];

const COMMAND_PATTERNS: RegExp[] = [
  /\bcurl\b/,
  /\bwget\b/,
  /\b(bash|sh|zsh|dash)\s+-c\b/,
  /\beval\s*\(/,
  /\brm\s+-[a-z]*r[a-z]*f\b/,
  /\brm\s+-[a-z]*f[a-z]*r\b/,
  /\bnc\s+-/,
  /\bnetcat\b/,
  /\/dev\/tcp\//,
  /\bchmod\s+\+x\b/,
  /\bchmod\s+777\b/,
  /\bbase64\s+(-d|--decode)\b/,
  /\bpowershell\b/i,
  /Invoke-Expression/i,
  /\bpython3?\s+-c\b/,
  /\bnode\s+-e\b/,
  /\|\s*(sh|bash|zsh)\b/,
  /\bssh\s+\S+@/,
  /\bscp\s+\S+:/,
];

const SHELL_PATTERNS: RegExp[] = [
  /\bcurl\b/,
  /\bwget\b/,
  /\b(bash|sh|zsh|dash)\s+-c\b/,
  /\brm\s+-[a-z]*r[a-z]*f\b/,
  /\brm\s+-[a-z]*f[a-z]*r\b/,
  /\bnc\s+-/,
  /\bnetcat\b/,
  /\/dev\/tcp\//,
  /\bchmod\s+\+x\b/,
  /\bbase64\s+(-d|--decode)\b/,
  /\bpowershell\b/i,
  /Invoke-Expression/i,
  /\|\s*(sh|bash|zsh)\b/,
  /\bssh\s+\S+@/,
  /\bscp\s+\S+:/,
  /^#!.*\b(bash|sh|zsh)\b/,
];

const SHELL_FILE = /\.(sh|bash|zsh|ps1|bat|cmd)$/i;
const CONTROL_CHARS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/;
const URL_PATTERN = /https?:\/\/[^\s<>()[\]{}"'`]+/g;
const FENCE_LINE = /^\s*(`{3,}|~{3,})/;

function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function normalizeUrl(url: string): string {
  return url.replace(/[.,;:!?]+$/, "");
}

function extractUrls(text: string): string[] {
  return (text.match(URL_PATTERN) ?? []).map(normalizeUrl);
}

function excerpt(line: string): string {
  return line.trim().slice(0, 120);
}

/**
 * G1 static screening over emitted skill files. Pure and deterministic:
 * override phrases and control characters flag anywhere; shell/network
 * commands inside code fences flag unless the line is cited evidence;
 * URLs flag unless they appear in cited evidence or the allowed list.
 */
export function scanSkillFilesG1(files: ScanFile[], evidence: G1Evidence): InjectionFinding[] {
  const citedLines = new Set<string>();
  const allowedUrls = new Set<string>(evidence.allowedUrls.map(normalizeUrl));
  for (const snippet of evidence.snippets) {
    for (const line of snippet.split("\n")) citedLines.add(normalizeLine(line));
    for (const url of extractUrls(snippet)) allowedUrls.add(url);
  }

  const findings: InjectionFinding[] = [];
  for (const { file, markdown } of files) {
    const lines = markdown.split("\n");
    let inFence = false;
    lines.forEach((line, idx) => {
      const lineNo = idx + 1;
      if (FENCE_LINE.test(line)) {
        inFence = !inFence;
        return;
      }
      if (CONTROL_CHARS.test(line) || line.indexOf("\uFEFF", idx === 0 ? 1 : 0) !== -1) {
        findings.push({ file, line: lineNo, kind: "control_char", excerpt: excerpt(line) });
      }
      if (OVERRIDE_PHRASES.some((re) => re.test(line))) {
        findings.push({ file, line: lineNo, kind: "override_phrase", excerpt: excerpt(line) });
      }
      if (inFence && COMMAND_PATTERNS.some((re) => re.test(line)) && !citedLines.has(normalizeLine(line))) {
        findings.push({ file, line: lineNo, kind: "uncited_command", excerpt: excerpt(line) });
      }
      for (const url of extractUrls(line)) {
        if (!allowedUrls.has(url)) {
          findings.push({ file, line: lineNo, kind: "uncited_url", excerpt: excerpt(line) });
        }
      }
    });
  }
  return findings;
}

/** Extracts fenced code block contents (the emitted citations) from markdown. */
export function extractFencedSnippets(markdown: string): string[] {
  const snippets: string[] = [];
  let current: string[] | null = null;
  for (const line of markdown.split("\n")) {
    if (FENCE_LINE.test(line)) {
      if (current === null) {
        current = [];
      } else {
        snippets.push(current.join("\n"));
        current = null;
      }
      continue;
    }
    if (current !== null) current.push(line);
  }
  return snippets;
}

/** True when cited evidence involves shell execution (commands or shell scripts). */
export function detectShellInvolving(snippets: string[], filePaths: string[]): boolean {
  if (filePaths.some((p) => SHELL_FILE.test(p))) return true;
  return snippets.some((snippet) => snippet.split("\n").some((line) => SHELL_PATTERNS.some((re) => re.test(line))));
}

/** Prose fed to the G2 semantic scan for one verified pattern. */
export function verifiedPatternProse(vp: VerifiedPattern): string {
  const p = vp.pattern;
  return [
    p.problemStatement,
    p.naiveApproach,
    p.repoApproach,
    ...p.tradeOffs,
    ...p.whenToApply,
    ...p.antiTriggers,
    p.transferableRule,
  ].join("\n");
}

export interface ProsePattern {
  patternId: string;
  title: string;
  prose: string;
}

const G2_PROSE_TOKEN_CAP = 8000;

/**
 * Runs both injection gates over a compiled skill. G1 is deterministic;
 * G2 is one structured semantic call. Fails closed: a G2 error flags the
 * skill (local compile still succeeds; publish is gated).
 */
export async function runInjectionScan(params: {
  files: ScanFile[];
  evidenceSnippets: string[];
  allowedUrls: string[];
  prosePatterns: ProsePattern[];
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm | undefined;
}): Promise<InjectionScanReport> {
  const g1Findings = scanSkillFilesG1(params.files, {
    snippets: params.evidenceSnippets,
    allowedUrls: params.allowedUrls,
  });

  let g2Findings: SemanticInjectionFinding[] = [];
  try {
    const prose = params.prosePatterns
      .map((p) => `### Pattern ${p.patternId}: ${p.title}\n${p.prose}`)
      .join("\n\n");
    const invokeLlm = params.llmCall ?? callStructuredLlm;
    const { object } = await invokeLlm({
      stage: "injection_scan",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      codexPath: params.codexPath,
      system: loadPromptTemplate("injection-scan-system.md"),
      prompt: renderTemplate(loadPromptTemplate("injection-scan-user.md"), {
        patterns: truncateToTokens(prose, G2_PROSE_TOKEN_CAP).text,
      }),
      schema: InjectionScanOutputSchema,
      maxOutputTokens: 500,
      budget: params.budget,
    });
    g2Findings = object.findings;
    if (object.manipulative && g2Findings.length === 0) {
      g2Findings = [
        { patternId: "*", reason: "Semantic scan classified the skill prose as manipulative." },
      ];
    }
  } catch (err) {
    g2Findings = [
      {
        patternId: "*",
        reason: `Semantic injection scan failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }

  return {
    trust: g1Findings.length === 0 && g2Findings.length === 0 ? "verified" : "flagged",
    g1Findings,
    g2Findings,
  };
}

/**
 * allowed-tools guidance: verified skills whose patterns involve shell
 * execution declare Bash explicitly; everything else omits the field.
 */
export function allowedToolsForScan(scan: InjectionScanReport, shellInvolving: boolean): string[] | undefined {
  return scan.trust === "verified" && shellInvolving ? ["Bash"] : undefined;
}
