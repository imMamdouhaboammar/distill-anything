import type { RepoProfile } from "../../schemas/repo-profile";
import type { VerifiedPattern } from "../../schemas/novelty";
import type { GroundingMode } from "../../schemas/report";
import { formatSourceAttribution } from "../../core/attribution";
import { countTokens } from "../../core/tokens";
import type { RoutingIndex } from "../../schemas/routing";
import {
  buildRoutingIndex,
  formatAntiTriggerSummary,
  selectAntiTriggerEntries,
  type RouteAwayPatternInput,
} from "./route-away";

const SKILL_INDEX_HARD_CAP = 1200;

// JSON string syntax is a subset of YAML double-quoted scalar style, so this emits a scalar any YAML parser reads back verbatim.
function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function limitWords(text: string, maxWords: number): string {
  const words = text.replace(/\|/g, "/").replace(/\s+/g, " ").trim().split(" ");
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ")}…`;
}

function buildSkillMarkdown(params: {
  profile: RepoProfile;
  operatingConstraints: string[];
  patterns: VerifiedPattern[];
  routingIndex: RoutingIndex;
  maxCellWords?: number;
  includeQuickRules: boolean;
  quickRulesLimit?: number;
  antiTriggerClauseLimit?: number;
  antiTriggerClauseWords?: number;
  descriptionConstraintWords?: number;
  unverified?: boolean;
  groundingMode?: GroundingMode;
  semanticGroundingSkipped?: boolean;
}): string {
  const { profile, operatingConstraints, patterns, routingIndex, maxCellWords, includeQuickRules, quickRulesLimit, antiTriggerClauseLimit, antiTriggerClauseWords, descriptionConstraintWords, unverified, groundingMode, semanticGroundingSkipped } = params;
  const topCategories = Array.from(new Set(patterns.map((p) => p.pattern.category))).slice(0, 3).join(", ");
  const constraintsSummary = limitWords(operatingConstraints[0] ?? "high reliability or performance is required", descriptionConstraintWords ?? 16);
  const antiTriggerOptions = {
    ...(antiTriggerClauseLimit !== undefined ? { maxClauses: antiTriggerClauseLimit } : {}),
    ...(antiTriggerClauseWords !== undefined ? { maxWordsPerClause: antiTriggerClauseWords } : {}),
  };
  const antiTriggerSummary = formatAntiTriggerSummary(routingIndex, antiTriggerOptions);
  const antiTriggerClauses = selectAntiTriggerEntries(routingIndex, antiTriggerOptions).map((entry) => entry.clause);

  const rows = patterns.map((vp, idx) => {
    const num = String(idx + 1).padStart(2, "0");
    const filename = `${num}-${vp.pattern.id}.md`;
    const trigger = maxCellWords
      ? limitWords(vp.pattern.whenToApply[0] ?? "", maxCellWords)
      : (vp.pattern.whenToApply[0] ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
    const anti = maxCellWords
      ? limitWords(vp.pattern.antiTriggers[0] ?? "", maxCellWords)
      : (vp.pattern.antiTriggers[0] ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
    // Title is schema-free text: normalize pipes/line breaks like the trigger cells so the 6-column table cannot break.
    const title = vp.pattern.title.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
    const route = routingIndex.patterns[idx]?.routes[0];
    const insteadUse = route?.insteadUsePatternId && route.insteadUseReference
      ? `[${(route.insteadUseTitle ?? route.insteadUsePatternId).replace(/\|/g, "/").replace(/\s+/g, " ").trim()}](${route.insteadUseReference})`
      : "—";
    return `| ${title} | \`${vp.pattern.category}\` | ${trigger} | ${anti} | ${insteadUse} | [\`${filename}\`](references/patterns/${filename}) |`;
  });

  const lines: string[] = [
    "---",
    `name: ${yamlScalar(profile.skillSlug)}`,
    `description: ${yamlScalar(`Engineering playbook distilled from ${profile.repoName} (${profile.primaryLanguage}, ${profile.maturity.classification}). Use when designing or reviewing ${topCategories || "systems"} where ${constraintsSummary}.${antiTriggerSummary ? ` ${antiTriggerSummary}.` : ""}`)}`,
    ...(antiTriggerClauses.length > 0
      ? ["anti-triggers:", ...antiTriggerClauses.map((clause) => `  - ${yamlScalar(clause)}`)]
      : []),
    "---",
    "",
    `# ${profile.repoName} Engineering Playbook${unverified ? " (Unverified — Novelty Gate Skipped)" : ""}`,
    "",
    `- **Source**: ${formatSourceAttribution(profile.source, profile.commitSha, profile.worktreeDirty, profile.worktreeStatus === "unknown")}`,
    `- **Maturity**: \`${profile.maturity.classification}\``,
    ...(semanticGroundingSkipped ? ["- **Semantic Grounding**: not evaluated"] : []),
    ...(groundingMode === "ungrounded_notes"
      ? ["- **Evidence**: `ungrounded_notes` (snippets not verified against disk)"]
      : []),
    `- **Operating Context**: ${operatingConstraints.join("; ")}`,
    ...(routingIndex.patterns.some((pattern) => pattern.routes.some((route) => route.insteadUsePatternId))
      ? ["- **Routing Index**: `distill-report.json#routingIndex`"]
      : []),
    "",
    "## Pattern Decision Table",
    "Load a pattern file from `references/patterns/` ONLY when the trigger condition matches your current task AND no anti-trigger applies. If an anti-trigger applies, open the Instead Use pattern when one is named; otherwise proceed normally using standard engineering practices.",
    "",
    "| Pattern | Category | Load When (Trigger) | Skip When (Anti-Trigger) | Instead Use | Reference |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ...rows,
  ];

  if (includeQuickRules) {
    const ruleSlice = quickRulesLimit !== undefined ? patterns.slice(0, quickRulesLimit) : patterns;
    if (ruleSlice.length > 0) {
      lines.push("", "## Quick Transferable Rules");
      for (const vp of ruleSlice) {
        lines.push(`- **${vp.pattern.title}**: ${vp.pattern.transferableRule}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

/** Renders SKILL.md and deterministically enforces the <= 1,200 token hard cap. */
export function renderSkillIndex(params: {
  profile: RepoProfile;
  operatingConstraints: string[];
  patterns: VerifiedPattern[];
  unverified?: boolean;
  groundingMode?: GroundingMode;
  semanticGroundingSkipped?: boolean;
}): { markdown: string; tokenCount: number; routingIndex: RoutingIndex } {
  const routeInputs: RouteAwayPatternInput[] = params.patterns.map((vp, idx) => ({
    id: vp.pattern.id,
    title: vp.pattern.title,
    category: vp.pattern.category,
    whenToApply: vp.pattern.whenToApply,
    antiTriggers: vp.pattern.antiTriggers,
    reference: `references/patterns/${String(idx + 1).padStart(2, "0")}-${vp.pattern.id}.md`,
  }));
  const routingIndex = buildRoutingIndex(routeInputs);
  const renderParams = { ...params, routingIndex };

  let markdown = buildSkillMarkdown({
    ...renderParams,
    includeQuickRules: true,
  });

  if (countTokens(markdown) <= SKILL_INDEX_HARD_CAP) {
    return { markdown, tokenCount: countTokens(markdown), routingIndex };
  }

  // Pass 1: Compress table cells to <= 18 words
  markdown = buildSkillMarkdown({
    ...renderParams,
    maxCellWords: 18,
    includeQuickRules: true,
  });
  if (countTokens(markdown) <= SKILL_INDEX_HARD_CAP) {
    return { markdown, tokenCount: countTokens(markdown), routingIndex };
  }

  // Pass 2: Trim Quick Transferable Rules one by one until <= 1,200 tokens
  for (let limit = params.patterns.length - 1; limit >= 0; limit--) {
    markdown = buildSkillMarkdown({
      ...renderParams,
      maxCellWords: 18,
      includeQuickRules: limit > 0,
      quickRulesLimit: limit,
    });
    const tokens = countTokens(markdown);
    if (tokens <= SKILL_INDEX_HARD_CAP) {
      return { markdown, tokenCount: tokens, routingIndex };
    }
  }

  // Pass 3: Tighten positive table/description prose before touching anti-trigger clauses.
  for (const words of [12, 8]) {
    markdown = buildSkillMarkdown({
      ...renderParams,
      maxCellWords: words,
      includeQuickRules: false,
      descriptionConstraintWords: 8,
    });
    const tokens = countTokens(markdown);
    if (tokens <= SKILL_INDEX_HARD_CAP) {
      return { markdown, tokenCount: tokens, routingIndex };
    }
  }

  // Pass 4: Only after positive prose is compressed, shorten anti-trigger clauses.
  for (const antiWords of [12, 8]) {
    markdown = buildSkillMarkdown({
      ...renderParams,
      maxCellWords: 8,
      includeQuickRules: false,
      descriptionConstraintWords: 8,
      antiTriggerClauseWords: antiWords,
    });
    const tokens = countTokens(markdown);
    if (tokens <= SKILL_INDEX_HARD_CAP) {
      return { markdown, tokenCount: tokens, routingIndex };
    }
  }

  for (const clauseLimit of [3, 1]) {
    markdown = buildSkillMarkdown({
      ...renderParams,
      maxCellWords: 8,
      includeQuickRules: false,
      descriptionConstraintWords: 8,
      antiTriggerClauseWords: 8,
      antiTriggerClauseLimit: clauseLimit,
    });
    const tokens = countTokens(markdown);
    if (tokens <= SKILL_INDEX_HARD_CAP) {
      return { markdown, tokenCount: tokens, routingIndex };
    }
  }

  throw new Error(`SKILL.md for "${params.profile.skillSlug}" exceeds the ${SKILL_INDEX_HARD_CAP}-token cap (${countTokens(markdown)} tokens) without shortening its operating constraints.`);
}
