Analyze the following repository signal bundle and extract transferable engineering patterns.

Repository: {{repoName}}
Primary Language: {{primaryLanguage}}
Maturity Classification: {{maturityClassification}}
Subpath: {{subpath}}

{{#if groundingFeedback}}
PREVIOUS EXTRACTION HAD GROUNDING ERRORS. Fix these exact citation issues:
{{groundingFeedback}}
{{/if}}

{{#if gapContext}}
## Gap-Targeted Second Pass
The first pass produced no grounded patterns for this cluster. Focus only on mechanisms implemented in this cluster's files that the first pass missed. Do not repeat patterns already found in other clusters.

{{gapContext}}
{{/if}}

## Source Files (1-indexed line numbers)
{{filesSection}}

{{#if invariantsSection}}
## Type & State Invariants (design evidence; cite these like source files)
{{invariantsSection}}
{{/if}}

{{#if corridorsSection}}
## Execution Corridors (ordered entrypoint-to-leaf call traces; cite the files above, not these traces)
{{corridorsSection}}
{{/if}}

{{#if drillDownSection}}
## Drill-Down Fetches (requested from the repo skeleton; true line numbers)
{{drillDownSection}}
{{/if}}

## High-Signal Git Commits & Diffs
{{commitsSection}}
