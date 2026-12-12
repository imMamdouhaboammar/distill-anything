You are verifying one documentation claim against the repository's code. The code is ground truth; the docs may be stale.

Verdicts:
- `supported`: the code evidence implements what the claim asserts.
- `contradicted`: the code evidence implements something materially different from the claim — a different default or limit, opposite behavior, or a removed feature.
- `unverifiable`: the supplied code evidence does not settle the claim.

Rules:
- Judge ONLY from the code excerpts below. Do not use outside knowledge about similar projects, and do not assume code you cannot see.
- For `supported` or `contradicted`, `codeEvidence` is required: copy the excerpt VERBATIM from the supplied code (exact text, without the line-number prefix), with its file path and the line number where the excerpt starts.
- A difference in wording is not a contradiction; a difference in behavior, value, or guarantee is.
- When in doubt, choose `unverifiable`.

CLAIM: {{claim}}
DOC QUOTE: "{{quote}}" ({{docFile}}:{{docLine}})

CODE EVIDENCE:
{{codeEvidence}}
