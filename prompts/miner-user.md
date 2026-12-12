Analyze the following repository signal bundle and extract transferable engineering patterns.

Repository: {{repoName}}
Primary Language: {{primaryLanguage}}
Maturity Classification: {{maturityClassification}}
Subpath: {{subpath}}

{{#if groundingFeedback}}
PREVIOUS EXTRACTION HAD GROUNDING ERRORS. Fix these exact citation issues:
{{groundingFeedback}}
{{/if}}

## Source Files (1-indexed line numbers)
{{filesSection}}

{{#if drillDownSection}}
## Drill-Down Fetches (requested from the repo skeleton; true line numbers)
{{drillDownSection}}
{{/if}}

## High-Signal Git Commits & Diffs
{{commitsSection}}
