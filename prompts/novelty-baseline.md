Language: {{primaryLanguage}}
Engineering Problem: {{problemStatement}}
{{#if operatingConstraints}}
## Operating Constraints
The solution must operate under these constraints:
{{operatingConstraints}}
{{/if}}
{{#if hint}}
## Architectural Hint
Consider this direction: {{hint}}
{{/if}}

## Baseline Standard
Provide the **idiomatic, production-grade solution** that a senior engineer in {{primaryLanguage}} would write from scratch using standard library primitives and well-known language idioms.
- Do NOT write a naive or beginner-level baseline (e.g., do not use a coarse Mutex when standard atomic bit-casting is the known language idiom).
- Include standard edge-case handling expected in production.
- Be specific about data structures, concurrency primitives, and edge cases. Max 300 words.
{{#if framingSimplest}}
## Framing: Simplest First
Write the simplest implementation a competent engineer would ship first: minimal machinery, no speculative hardening, the straightforward approach before optimization. Stay idiomatic, but prefer the plain solution over the clever one.
{{/if}}
{{#if framingHardened}}
## Framing: Production-Hardened
Write the version hardened for production adversity: assume partial failures, contention, and scale. Include the standard defenses a senior engineer adds under those conditions (bounds, retries with backoff, backpressure, graceful degradation) and say which failure each defense covers.
{{/if}}

## Code Sketch
After the explanation, include a fenced code block (```{{primaryLanguage}} ... ```) with a compact code sketch of the core mechanism: the main function or class, with signatures and bodies, focused on the mechanism itself rather than imports or boilerplate. The sketch must be valid {{primaryLanguage}} code that implements the solution you described.
