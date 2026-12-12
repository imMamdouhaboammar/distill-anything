Repository: {{repoName}}
Primary Language: {{primaryLanguage}}

{{bundleSummary}}

## Repository Skeleton (declarations only, L<line> anchors)
{{skeletonSection}}

{{#if fetchedSection}}
## Already Fetched (previous round)
{{fetchedSection}}
{{/if}}

Remaining fetch budget: {{remainingBudget}} tokens. Request up to {{maxRequests}} additional files or symbols whose bodies would most improve pattern mining. Use exact file paths and symbol names from the skeleton.
