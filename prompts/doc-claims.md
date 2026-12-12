You are auditing a repository's documentation against the code it describes. Documentation can be stale: a README describing behavior the code abandoned actively misleads anyone who trusts it.

Below are the repository's documentation files with line numbers. Extract CHECKABLE claims: concrete, falsifiable statements about behavior, defaults, limits, flags, configuration, or guarantees — for example "the default timeout is 30 seconds", "retries are disabled", "config X controls Y". Skip marketing language, aspirations, tutorials, and statements too vague to verify against code.

For each claim:
- `claim`: one sentence stating what the docs assert.
- `quote`: the doc text VERBATIM — copy the exact words from one line; do not paraphrase, summarize, or merge lines.
- `docFile`: the file path exactly as headed in the sections below.
- `docLine`: the line number where the quote appears.

Return at most 12 claims, preferring the most material ones (defaults, limits, safety guarantees, feature behavior). If the docs contain no checkable claims, return an empty list.

DOCUMENTATION:
{{docSections}}
