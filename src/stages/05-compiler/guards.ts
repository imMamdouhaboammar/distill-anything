import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import Parser from "web-tree-sitter";
import type { BudgetLedger } from "../../core/budget";
import type { ReasoningEffort } from "../../core/config";
import { fenceForSnippet } from "../../core/fences";
import { callStructuredLlm } from "../../core/llm";
import { loadPromptTemplate, renderTemplate } from "../../core/prompts";
import { GuardGenOutputSchema, GuardManifestEntrySchema, type GuardGenOutput, type GuardsReport } from "../../schemas/guard";
import type { CandidatePattern } from "../../schemas/pattern";
import { getTreeSitterLanguage } from "../02-signals/ast-graph";

/** Minimal pattern shape the guard stage needs, across distill/merge/update. */
export interface GuardPatternInput {
  id: string;
  title: string;
  transferableRule: string;
  antiTriggers: string[];
  citations: Array<{ filePath: string; verbatimSnippet: string }>;
  language: string;
}

/** One source file available for guard safety verification. */
export interface GuardSourceFile {
  relPath: string;
  language: string;
  content: string;
}

export interface ShippedGuard {
  patternId: string;
  queryFile: string;
  language: string;
  violationMessage: string;
  query: string;
}

export interface GuardsResult {
  /** Patterns whose guard generation returned an expressible guard. */
  generated: number;
  shipped: ShippedGuard[];
  dropped: Array<{ patternId: string; reason: string }>;
}

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".h": "cpp",
  ".c": "cpp",
  ".cu": "cuda",
  ".cuh": "cuda",
};

/** Tree-sitter language for a source path, or null when unguardable. */
export function languageForPath(filePath: string): string | null {
  return EXT_TO_LANG[extname(filePath).toLowerCase()] ?? null;
}

export function guardInputFromPattern(pattern: CandidatePattern, fallbackLanguage: string): GuardPatternInput {
  const firstCitation = pattern.citations[0];
  return {
    id: pattern.id,
    title: pattern.title,
    transferableRule: pattern.transferableRule,
    antiTriggers: pattern.antiTriggers,
    citations: pattern.citations.map((c) => ({ filePath: c.filePath, verbatimSnippet: c.verbatimSnippet })),
    language: (firstCitation ? languageForPath(firstCitation.filePath) : null) ?? fallbackLanguage,
  };
}

export function toGuardsReport(result: GuardsResult): GuardsReport {
  return { generated: result.generated, shipped: result.shipped.length, dropped: result.dropped };
}

function buildGuardPrompt(input: GuardPatternInput): string {
  const citationsSection = input.citations
    .map((c) => {
      const fence = fenceForSnippet(c.verbatimSnippet);
      return [`### ${c.filePath}`, fence, c.verbatimSnippet, fence].join("\n");
    })
    .join("\n\n");
  return renderTemplate(loadPromptTemplate("guard-gen-user.md"), {
    patternId: input.id,
    title: input.title,
    language: input.language,
    transferableRule: input.transferableRule,
    antiTriggers: input.antiTriggers.join("; "),
    citationsSection,
  });
}

function queryMatches(parser: Parser, query: Parser.Query, text: string): boolean {
  const tree = parser.parse(text);
  if (!tree) return false;
  try {
    return query.matches(tree.rootNode).length > 0;
  } finally {
    tree.delete();
  }
}

/**
 * Generates and machine-verifies one executable guard per pattern. A guard
 * ships only when its query (a) compiles, (b) matches the generated
 * synthetic violation, and (c) matches no provided source file in the
 * guard's language. Everything else is dropped with a recorded reason: a
 * wrong guard blocking legitimate code is worse than no guard.
 */
export async function generateGuards(params: {
  patterns: GuardPatternInput[];
  sourceFiles: GuardSourceFile[];
  modelId: string;
  reasoningEffort?: ReasoningEffort | undefined;
  codexPath?: string | undefined;
  budget: BudgetLedger;
  llmCall?: typeof callStructuredLlm | undefined;
}): Promise<GuardsResult> {
  const dropped: GuardsResult["dropped"] = [];
  if (params.sourceFiles.length === 0) {
    return {
      generated: 0,
      shipped: [],
      dropped: params.patterns.map((p) => ({
        patternId: p.id,
        reason: "no source files available to verify guard safety",
      })),
    };
  }

  const systemPrompt = loadPromptTemplate("guard-gen-system.md");
  const invokeLlm = params.llmCall ?? callStructuredLlm;
  const shipped: ShippedGuard[] = [];
  let generated = 0;
  // Parser construction requires Parser.init(), which getTreeSitterLanguage
  // performs on first load; create the parser lazily after a language loads.
  let parser: Parser | undefined;
  try {
    for (const input of params.patterns) {
      const language = await getTreeSitterLanguage(input.language);
      if (!language) {
        dropped.push({ patternId: input.id, reason: `no tree-sitter grammar available for language "${input.language}"` });
        continue;
      }
      const activeParser = (parser ??= new Parser());

      let object: GuardGenOutput;
      try {
        ({ object } = await invokeLlm({
          stage: "guard_gen",
          modelId: params.modelId,
          reasoningEffort: params.reasoningEffort,
          codexPath: params.codexPath,
          system: systemPrompt,
          prompt: buildGuardPrompt(input),
          schema: GuardGenOutputSchema,
          maxOutputTokens: 800,
          budget: params.budget,
        }));
      } catch (error) {
        // Budget exhaustion is a hard stop; any other generation failure
        // (transport, malformed output) drops this guard instead of
        // failing skill compilation.
        if (error instanceof Error && error.name === "BudgetExceededError") throw error;
        const message = error instanceof Error ? error.message : String(error);
        dropped.push({ patternId: input.id, reason: `guard generation failed: ${message.slice(0, 200)}` });
        continue;
      }

      if (!object.expressible) {
        dropped.push({ patternId: input.id, reason: "not-expressible: violation is not a crisp syntactic construct" });
        continue;
      }
      generated += 1;
      if (!object.query || !object.violationMessage || !object.syntheticViolation) {
        dropped.push({ patternId: input.id, reason: "incomplete guard output (missing query, violationMessage, or syntheticViolation)" });
        continue;
      }

      let query: Parser.Query;
      try {
        query = language.query(object.query);
      } catch (err) {
        dropped.push({ patternId: input.id, reason: `invalid query: ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }
      try {
        activeParser.setLanguage(language);
        if (!queryMatches(activeParser, query, object.syntheticViolation)) {
          dropped.push({ patternId: input.id, reason: "guard does not match its synthetic violation" });
          continue;
        }
        const firing = params.sourceFiles.find(
          (f) => f.language === input.language && queryMatches(activeParser, query, f.content),
        );
        if (firing) {
          dropped.push({ patternId: input.id, reason: `guard fires on source file ${firing.relPath}` });
          continue;
        }
      } finally {
        query.delete();
      }

      shipped.push({
        patternId: input.id,
        queryFile: `${input.id}.scm`,
        language: input.language,
        violationMessage: object.violationMessage,
        query: object.query,
      });
    }
  } finally {
    parser?.delete();
  }

  return { generated, shipped, dropped };
}

const GUARDS_README = `# Executable Guards

Each \`.scm\` file in this directory is a tree-sitter query that matches code
violating one pattern from this skill. \`guards.json\` maps every query to its
pattern, language, and the message to show when it fires.

Every shipped guard was machine-verified at distillation time: it matches a
synthetic violation of its pattern and matches no file in the source
repository. Guards are precision-first; absence of a guard for a pattern
means its violation was not expressible as a syntactic query.

## Consumer wiring

Run the queries for the edited file's language after each agent edit
(PostToolUse-style hook): parse the file with the matching tree-sitter
grammar, execute each query, and on a match block the edit and report the
guard's \`violationMessage\` with the match location. Consumers without hook
support can ignore this directory; the Markdown skill is self-contained.
`;

const SAFE_QUERY_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.scm$/;

function readPriorManifest(hooksDir: string): string[] {
  const manifestPath = join(hooksDir, "guards.json");
  if (!existsSync(manifestPath)) return [];
  try {
    const parsed = GuardManifestEntrySchema.array().safeParse(JSON.parse(readFileSync(manifestPath, "utf8")));
    if (!parsed.success) return [];
    return parsed.data.map((e) => e.queryFile).filter((f) => SAFE_QUERY_FILE.test(f));
  } catch {
    return [];
  }
}

/**
 * Writes the hooks/ guard set for a skill, replacing any prior set recorded
 * in the previous guards.json manifest. An empty shipped set removes the
 * managed guard files (and the hooks dir when nothing else remains).
 */
export function writeGuards(skillDir: string, shipped: ShippedGuard[]): void {
  const hooksDir = join(skillDir, "hooks");
  const priorQueryFiles = readPriorManifest(hooksDir);
  const currentQueryFiles = new Set(shipped.map((g) => g.queryFile));

  if (shipped.length === 0) {
    for (const file of [...priorQueryFiles, "guards.json", "README.md"]) {
      const path = join(hooksDir, file);
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path);
    }
    if (existsSync(hooksDir) && readdirSync(hooksDir).length === 0) rmdirSync(hooksDir);
    return;
  }

  mkdirSync(hooksDir, { recursive: true });
  for (const guard of shipped) {
    writeFileSync(join(hooksDir, guard.queryFile), `${guard.query.trim()}\n`);
  }
  const manifest = shipped.map(({ patternId, queryFile, language, violationMessage }) => ({
    patternId,
    queryFile,
    language,
    violationMessage,
  }));
  writeFileSync(join(hooksDir, "guards.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(hooksDir, "README.md"), GUARDS_README);
  for (const file of priorQueryFiles) {
    if (!currentQueryFiles.has(file)) {
      const path = join(hooksDir, file);
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path);
    }
  }
}
