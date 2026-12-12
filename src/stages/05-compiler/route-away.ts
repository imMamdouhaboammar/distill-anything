import type { RoutingIndex, RoutingRoute } from "../../schemas/routing";

export interface RouteAwayPatternInput {
  id: string;
  title: string;
  category: string;
  whenToApply: readonly string[];
  antiTriggers: readonly string[];
  reference: string;
}

interface AntiTriggerEntry {
  clause: string;
  signature: string;
  firstIndex: number;
  specificity: number;
  targetTitle: string | null;
}

const STOPWORDS = new Set([
  "a", "an", "and", "apply", "are", "as", "at", "be", "by", "do", "for", "from", "if", "in", "into", "is", "it", "its",
  "not", "of", "on", "or", "that", "the", "then", "than", "this", "to", "use", "using", "when", "with",
]);

const SYNONYMS = new Map([
  ["async", "asynchronous"],
  ["concurrent", "concurrency"],
  ["parallelism", "parallel"],
  ["serial", "sequential"],
  ["sync", "synchronous"],
]);

const SPECIFICITY_TERMS = new Set([
  "above", "all", "below", "bounded", "every", "exactly", "fewer", "high", "large", "least", "less", "low", "more",
  "no", "none", "only", "over", "single", "small", "strict", "unbounded", "under", "without",
]);

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function stem(term: string): string {
  const synonym = SYNONYMS.get(term);
  if (synonym) return synonym;
  if (term.endsWith("ies") && term.length > 4) return `${term.slice(0, -3)}y`;
  if (term.endsWith("es") && term.length > 4) return term.slice(0, -2);
  if (term.endsWith("s") && term.length > 4) return term.slice(0, -1);
  return term;
}

function meaningfulTerms(text: string): string[] {
  const terms = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .map((term) => stem(term.trim()))
    .filter((term) => term.length >= 2 && !STOPWORDS.has(term));
  return [...new Set(terms)];
}

function overlap(a: readonly string[], b: readonly string[]): { score: number; shared: string[] } {
  const bSet = new Set(b);
  const shared = a.filter((term) => bSet.has(term));
  const score = a.length + b.length === 0 ? 0 : (2 * shared.length) / (a.length + b.length);
  return { score, shared };
}

function specificityScore(clause: string): number {
  const terms = meaningfulTerms(clause);
  const numeric = terms.filter((term) => /\d/.test(term)).length;
  const specific = terms.filter((term) => SPECIFICITY_TERMS.has(term)).length;
  return terms.length + numeric * 3 + specific;
}

function limitWords(text: string, maxWords: number): string {
  const words = normalizeWhitespace(text).split(" ").filter(Boolean);
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ")}…`;
}

/** Normalizes an anti-trigger into the condition clause used after "Do NOT use when". */
export function normalizeAntiTriggerClause(text: string): string {
  return normalizeWhitespace(text)
    .replace(/[.\s]+$/g, "")
    .replace(/^(?:do not|don't|never)\s+(?:apply|use)\s+when\s+/i, "")
    .replace(/^(?:avoid|skip)\s+when\s+/i, "")
    .replace(/^when\s+/i, "");
}

function aggregateEntries(patterns: readonly RouteAwayPatternInput[], routesByPattern: RoutingIndex["patterns"]): AntiTriggerEntry[] {
  const bySignature = new Map<string, AntiTriggerEntry>();
  let firstIndex = 0;
  patterns.forEach((pattern, patternIdx) => {
    pattern.antiTriggers.forEach((antiTrigger, antiIdx) => {
      const clause = normalizeAntiTriggerClause(antiTrigger);
      if (!clause) return;
      const signature = meaningfulTerms(clause).sort().join(" ") || clause.toLowerCase();
      if (!bySignature.has(signature)) {
        bySignature.set(signature, {
          clause,
          signature,
          firstIndex: firstIndex++,
          specificity: specificityScore(clause),
          targetTitle: routesByPattern[patternIdx]?.routes[antiIdx]?.insteadUseTitle ?? null,
        });
      }
    });
  });
  return [...bySignature.values()].sort((a, b) => b.specificity - a.specificity || a.firstIndex - b.firstIndex);
}

/** Aggregates kept patterns' anti-triggers into at most five deduped, specificity-ranked clauses. */
export function aggregateAntiTriggerClauses(patterns: readonly RouteAwayPatternInput[], limit = 5): string[] {
  return buildRoutingIndex(patterns).antiTriggers.slice(0, limit);
}

function findRouteTarget(
  source: RouteAwayPatternInput,
  antiTrigger: string,
  patterns: readonly RouteAwayPatternInput[],
): { target: RouteAwayPatternInput; score: number; shared: string[] } | null {
  const antiTerms = meaningfulTerms(antiTrigger);
  let best: { target: RouteAwayPatternInput; score: number; shared: string[] } | null = null;

  for (const candidate of patterns) {
    if (candidate.id === source.id || candidate.category !== source.category) continue;
    const blocked = candidate.antiTriggers.some((candidateAnti) => {
      const blockedOverlap = overlap(antiTerms, meaningfulTerms(candidateAnti));
      return blockedOverlap.shared.length >= 2 && blockedOverlap.score >= 0.5;
    });
    if (blocked) continue;

    for (const trigger of candidate.whenToApply) {
      const negated = (text: string) => /\b(?:no|not|never|without|cannot|mustn.t)\b/i.test(text);
      if (negated(antiTrigger) !== negated(trigger)) continue;
      const candidateOverlap = overlap(antiTerms, meaningfulTerms(trigger));
      const enoughShared = candidateOverlap.shared.length >= 2 || (antiTerms.length === 1 && candidateOverlap.shared.length === 1);
      if (!enoughShared || candidateOverlap.score < 0.4) continue;
      if (
        !best ||
        candidateOverlap.score > best.score ||
        (candidateOverlap.score === best.score && candidateOverlap.shared.length > best.shared.length)
      ) {
        best = { target: candidate, score: candidateOverlap.score, shared: candidateOverlap.shared };
      }
    }
  }

  return best ? { target: best.target, score: best.score, shared: best.shared } : null;
}

/** Builds deterministic route-away metadata for a compiled skill's kept patterns. */
export function buildRoutingIndex(patterns: readonly RouteAwayPatternInput[]): RoutingIndex {
  const routedPatterns = patterns.map((pattern) => ({
    patternId: pattern.id,
    title: pattern.title,
    reference: pattern.reference,
    routes: pattern.antiTriggers.map((antiTrigger): RoutingRoute => {
      const found = findRouteTarget(pattern, antiTrigger, patterns);
      return {
        antiTrigger,
        clause: normalizeAntiTriggerClause(antiTrigger),
        insteadUsePatternId: found?.target.id ?? null,
        insteadUseTitle: found?.target.title ?? null,
        insteadUseReference: found?.target.reference ?? null,
        score: found ? Number(found.score.toFixed(3)) : null,
        reason: found ? "trigger-overlap" : "unlinked",
      };
    }),
  }));
  const entries = aggregateEntries(patterns, routedPatterns).slice(0, 5);
  const index: RoutingIndex = {
    version: 1,
    antiTriggers: entries.map((entry) => entry.clause),
    antiTriggerSummary: "",
    patterns: routedPatterns,
  };
  index.antiTriggerSummary = formatAntiTriggerSummary(index);
  return index;
}

export function selectAntiTriggerEntries(
  index: RoutingIndex,
  options: { maxClauses?: number; maxWordsPerClause?: number } = {},
): Array<{ clause: string; targetTitle: string | null }> {
  const targetByClause = new Map<string, string | null>();
  for (const pattern of index.patterns) {
    for (const route of pattern.routes) {
      const signature = meaningfulTerms(route.clause).sort().join(" ") || route.clause.toLowerCase();
      if (!targetByClause.has(signature)) targetByClause.set(signature, route.insteadUseTitle);
    }
  }
  return index.antiTriggers.slice(0, options.maxClauses ?? 5).map((clause) => {
    const signature = meaningfulTerms(clause).sort().join(" ") || clause.toLowerCase();
    return {
      clause: options.maxWordsPerClause ? limitWords(clause, options.maxWordsPerClause) : clause,
      targetTitle: targetByClause.get(signature) ?? null,
    };
  });
}

/** Formats the selection-time negative-trigger summary used in SKILL.md descriptions and registry entries. */
export function formatAntiTriggerSummary(
  index: RoutingIndex,
  options: { maxClauses?: number; maxWordsPerClause?: number } = {},
): string {
  const entries = selectAntiTriggerEntries(index, options);
  if (entries.length === 0) return "";
  const parts = entries.map((entry, idx) => {
    const prefix = idx === 0 ? "Pattern exclusions (review per pattern):" : "when";
    const route = entry.targetTitle ? ` — consider ${entry.targetTitle}` : "";
    return `${prefix} ${entry.clause}${route}`;
  });
  return parts.join("; ");
}

/** Deterministic negative-routing check: rendered SKILL.md must carry the anti-trigger condition it claims to route away from. */
export function antiTriggerTextCovered(skillMd: string, antiTriggerText: string): boolean {
  const clause = normalizeAntiTriggerClause(antiTriggerText);
  const normalizedSkill = normalizeWhitespace(skillMd.toLowerCase().replace(/[^a-z0-9]+/g, " "));
  const normalizedClause = normalizeWhitespace(clause.toLowerCase().replace(/[^a-z0-9]+/g, " "));
  if (normalizedClause && normalizedSkill.includes(normalizedClause)) return true;
  if (!normalizedSkill.includes("anti trigger")) return false;
  const clauseTerms = meaningfulTerms(clause);
  if (clauseTerms.length === 0) return false;
  const skillTerms = new Set(meaningfulTerms(skillMd));
  const covered = clauseTerms.filter((term) => skillTerms.has(term)).length;
  return covered / clauseTerms.length >= 0.8;
}
