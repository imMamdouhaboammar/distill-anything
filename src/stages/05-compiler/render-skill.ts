import type { RepoProfile } from "../../schemas/repo-profile";
import type { DocConflictFinding } from "../../schemas/doc-conflicts";
import type { VerifiedPattern } from "../../schemas/novelty";
import type { GroundingMode } from "../../schemas/report";
import type { BattleScar } from "../../schemas/signal-bundle";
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

function scarLine(scar: BattleScar): string {
  const commit = scar.triedSha.slice(0, 8);
  return scar.kind === "revert" && scar.revertSha
    ? `- Explicit revert: ${commit} → ${scar.revertSha.slice(0, 8)}. Cause and replacement not established.`
    : `- Historical change: ${commit}. Investigate before drawing a conclusion.`;
}

function buildSkillMarkdown(params: {
  profile: RepoProfile;
  operatingConstraints: string[];
  patterns: VerifiedPattern[];
  routingIndex: RoutingIndex;
  maxCellWords?: number;
  titleWords?: number;
  includeQuickRules: boolean;
  quickRulesLimit?: number;
  docConflicts?: DocConflictFinding[] | undefined;
  conflictLimit?: number;
  battleScars?: BattleScar[];
  battleScarsLimit?: number;
  antiTriggerClauseLimit?: number;
  antiTriggerClauseWords?: number;
  descriptionConstraintWords?: number;
  unverified?: boolean;
  groundingMode?: GroundingMode;
  semanticGroundingSkipped?: boolean;
}): string {
  const { profile, operatingConstraints, patterns, routingIndex, descriptionConstraintWords, maxCellWords, titleWords, includeQuickRules, quickRulesLimit, docConflicts, conflictLimit, battleScars, battleScarsLimit, unverified, groundingMode, semanticGroundingSkipped } = params;
  const topCategories = Array.from(new Set(patterns.map((p) => p.pattern.category))).slice(0, 3).join(", ");
  const constraintsSummary = limitWords(operatingConstraints[0] ?? "high reliability or performance is required", descriptionConstraintWords ?? 16);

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
    const fullTitle = vp.pattern.title.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
    const title = titleWords ? limitWords(fullTitle, titleWords) : fullTitle;
    const route = routingIndex.patterns[idx]?.routes[0];
    const insteadUseText = (route?.insteadUseTitle ?? route?.insteadUsePatternId ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
    const insteadUse = route?.insteadUsePatternId && route.insteadUseReference
      ? `[${titleWords ? limitWords(insteadUseText, titleWords) : insteadUseText}](${route.insteadUseReference})`
      : "—";
    return `| ${title} | \`${vp.pattern.category}\` | ${trigger} | ${anti} | ${insteadUse} | [\`${filename}\`](references/patterns/${filename}) |`;
  });

  const lines: string[] = [
    "---",
    `name: ${yamlScalar(profile.skillSlug)}`,
    `description: ${yamlScalar(`Engineering playbook distilled from ${profile.repoName} (${profile.primaryLanguage}, ${profile.maturity.classification}). Use when designing or reviewing ${topCategories || "systems"} where ${constraintsSummary}.`)}`,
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
    "Load a pattern file from `references/patterns/` ONLY when the trigger condition matches your current task AND no anti-trigger applies. Instead Use lists unverified candidates: only consider one when its own trigger matches and none of its exclusions apply. Otherwise use standard practice.",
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

  const conflictSlice =
    conflictLimit !== undefined ? (docConflicts ?? []).slice(0, conflictLimit) : (docConflicts ?? []);
  if (conflictSlice.length > 0) {
    lines.push(
      "",
      "## Documentation Conflicts",
      "Potential disagreements, based on bounded excerpts. Verify both sources before relying on either.",
      "",
    );
    for (const finding of conflictSlice) {
      lines.push(
        `- Docs claim "${limitWords(finding.docCitation.quote, 24)}" (\`${finding.docCitation.file}:${finding.docCitation.line}\`). Code excerpt \`${limitWords(finding.codeCitation.excerpt, 20)}\` (\`${finding.codeCitation.file}:${finding.codeCitation.line}\`) — ${limitWords(finding.reasoning, 18)}`,
      );
    }
  }

  const scarSlice = (battleScars ?? []).slice(0, battleScarsLimit ?? battleScars?.length ?? 0);
  if (scarSlice.length > 0) {
    lines.push(
      "",
      "## Battle Scars (Historical Hints)",
      "Commit history is context only, not proof of a failure or engineering recommendation.",
    );
    for (const scar of scarSlice) {
      lines.push(scarLine(scar));
    }
  }

  return `${lines.join("\n")}\n`;
}

/** Renders SKILL.md and deterministically enforces the <= 1,200 token hard cap. */
export function renderSkillIndex(params: {
  profile: RepoProfile;
  operatingConstraints: string[];
  patterns: VerifiedPattern[];
  docConflicts?: DocConflictFinding[] | undefined;
  battleScars?: BattleScar[];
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

  // Pass 2b: Trim Documentation Conflicts entries, keeping at least one warning
  const conflictCount = params.docConflicts?.length ?? 0;
  for (let limit = conflictCount - 1; limit >= 1; limit--) {
    markdown = buildSkillMarkdown({
      ...renderParams,
      maxCellWords: 18,
      includeQuickRules: false,
      conflictLimit: limit,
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

  // Pass 3: Tighten table cells further if many patterns; conflicts keep one
  // entry while it fits, then drop entirely before giving up.
  for (const words of [12, 8]) {
    for (const conflictLimit of conflictCount > 0 ? [1, 0] : [0]) {
      markdown = buildSkillMarkdown({
        ...renderParams,
        maxCellWords: words,
        includeQuickRules: false,
        conflictLimit,
        battleScarsLimit: 0,
      });
      const tokens = countTokens(markdown);
      if (tokens <= SKILL_INDEX_HARD_CAP) {
        return { markdown, tokenCount: tokens, routingIndex };
      }
    }
  }

  // Pass 5: Shorten decision-table titles and Instead Use link text (full
  // titles stay in the pattern files) so large kept sets fit without
  // dropping patterns.
  for (const titleWords of [6, 4, 3]) {
    for (const words of [8, 6]) {
      markdown = buildSkillMarkdown({
        ...renderParams,
        maxCellWords: words,
        titleWords,
        includeQuickRules: false,
        conflictLimit: 0,
        battleScarsLimit: 0,
        descriptionConstraintWords: 8,
      });
      const tokens = countTokens(markdown);
      if (tokens <= SKILL_INDEX_HARD_CAP) {
        return { markdown, tokenCount: tokens, routingIndex };
      }
    }
  }

  throw new Error(`SKILL.md for "${params.profile.skillSlug}" exceeds the ${SKILL_INDEX_HARD_CAP}-token cap (${countTokens(markdown)} tokens) without shortening its operating constraints.`);
}
