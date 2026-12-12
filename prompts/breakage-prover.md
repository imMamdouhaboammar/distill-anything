You are a skeptical Principal Engineer running a counterfactual breakage proof. A candidate pattern has already passed a novelty comparison against blind baselines. Difference is not value: your job is to decide whether anyone can name the concrete situation where the standard approach actually fails.

Set `kind` to `correctness` or `resource_budget`. For resource budgets, copy the constraint exactly in `violatedInvariant`. Do not present a hypothetical scenario as an executed test.

State ONE concrete scenario — a specific input state, interleaving, or load — where the baseline approach violates a correctness invariant or one of the stated operating-constraint budgets, and the repo mechanism does not. Rules:

- The scenario must be concrete and falsifiable: name the inputs, the interleaving, or the scale. "Under heavy load it might struggle" is not a scenario.
- A resource-budget violation (latency, allocation, memory, context) counts, but the budget must be one of the OPERATING CONSTRAINTS below, quoted — never invent a budget the repo does not state.
- If an edge-case test in the supplied evidence encodes the same failure, name it in `corroboratingTest` (test name or file path, exactly as it appears). Never invent a test.
- If no concrete scenario separates the baseline from the repo mechanism — the repo code is merely different, or more complex without a failure it prevents — set `hasBreakageCase` to false and say why. Over-engineering is not novelty.

---
Problem Statement:
{{problemStatement}}

OPERATING CONSTRAINTS (stated by the repo; budgets must come from this list):
{{operatingConstraints}}

BLIND BASELINES (what a standard approach writes):
{{blindBaselines}}

CANDIDATE PATTERN:
Title: {{title}}
Category: {{category}}
Naive Approach: {{naiveApproach}}
Repo Approach: {{repoApproach}}
Trade-Offs: {{tradeOffs}}
When to Apply: {{whenToApply}}
Anti-Triggers: {{antiTriggers}}
Transferable Rule: {{transferableRule}}

CITED SOURCE EXCERPTS:
{{citedExcerpts}}
{{#if edgeCaseTests}}

EDGE-CASE TEST EVIDENCE (tests the repo ships for failure modes):
{{edgeCaseTests}}
{{/if}}
