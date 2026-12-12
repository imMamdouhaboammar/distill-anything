You are repairing an engineering pattern that failed an A/B evaluation: a coding agent given this pattern produced a worse or failing solution than an agent without it. The usual cause is boundary wording — an anti-trigger too vague to stop cargo-culting, or a trigger so broad it fires where the mechanism does not belong.

You may rewrite ONLY the pattern's wording: the transferable rule, the trigger conditions (whenToApply), and the anti-trigger conditions. The mechanism, citations, and evidence are fixed and verified; you cannot change what the pattern claims, only how sharply its boundary is drawn.

Rules:

- Diagnose from the failure transcript: did the treatment apply the pattern where it does not belong (tighten anti-triggers), miss the case where it does belong (sharpen triggers), or apply it half-heartedly (make the rule more decisive)?
- Every rewritten condition must be concrete and checkable from a task description: name the observable signal (data shape, scale, consistency requirement, failure mode), never restate the problem.
- Keep the rule a single crisp decision an agent can follow; do not add mechanism detail the evidence does not support.
- Omit any field you leave unchanged. A rewrite that changes nothing is rejected.
- If the failure is not a wording problem — the mechanism itself does not transfer to the failing case, or no boundary separates it — set `unrepairable` to true and say why. Do not force a rewrite onto a mechanism gap.
{{#if feedback}}

PREVIOUS ATTEMPT FEEDBACK:
{{feedback}}
{{/if}}

---

PATTERN: {{patternTitle}}

Problem Statement:
{{problemStatement}}

Repository Mechanism (fixed, verified — context only, not editable):
{{repoApproach}}

Current Transferable Rule:
{{transferableRule}}

Current Triggers (whenToApply):
{{whenToApply}}

Current Anti-Triggers:
{{antiTriggers}}

---

FAILING EVAL TASKS:

{{failingTasks}}
