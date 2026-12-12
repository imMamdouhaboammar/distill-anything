<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg">
    <img alt="distill-anything" src="assets/banner-light.svg" width="840">
  </picture>
</p>

<p align="center">
  Analyze any git repository or set of architectural findings and compile the transferable,<br>
  non-obvious engineering patterns into a token-capped Agent Skill with verbatim source citations.
</p>

<!-- Replace OWNER/REPO if the GitHub slug changes -->
<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/imMamdouhaboammar/distill-anything?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.2-f9f1e1?style=flat-square&logo=bun" alt="Bun Runtime">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/default%20provider-Codex%20CLI-000000?style=flat-square" alt="Codex CLI Default">
  <a href="https://github.com/imMamdouhaboammar/distill-anything/actions"><img src="https://img.shields.io/github/actions/workflow/status/imMamdouhaboammar/distill-anything/ci.yml?style=flat-square&label=tests" alt="Tests"></a>
</p>

<p align="center">
  <a href="#use-cases">Use Cases</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#how-the-5-stage-pipeline-works">How It Works</a> ·
  <a href="#workflow-b-turn-conversation-findings-into-a-verified-skill">From Findings</a> ·
  <a href="#cli-reference">CLI Reference</a> ·
  <a href="#architecture">Architecture</a>
</p>

---

## Immediate Visual Proof

```text
$ distill-anything https://github.com/example/ring-buffer --name ring-buffer

[distill-anything] Using Codex CLI (1.0.7) · model=gpt-5.4 · reasoning=medium
[distill-anything] Ingesting https://github.com/example/ring-buffer...
[distill-anything] Extracting deterministic signals (AST + Git + Tests)...
[distill-anything] Mining patterns with codex:gpt-5.4...
[distill-anything] Running Novelty Gate across 6 patterns (min-novelty=4)...

  Skill compiled -> .claude/skills/ring-buffer/

  ring-buffer/
  ├── SKILL.md                     # <= 1,200 tokens
  ├── distill-report.json          # provenance, costs, dropped patterns
  └── references/
      └── patterns/
          ├── 01-lock-free-spsc.md  # <= 900 tokens each
          ├── 02-cache-line-pad.md
          └── 03-batch-drain.md

  Patterns kept: 3 | Dropped: 3 (2 grounder, 1 novelty < 4)
  Total cost: $0.42
```

> [!NOTE]
> `distill-anything` runs through your local **Codex CLI** (`codex`) exclusively. On first run without a saved config, it launches interactive model and reasoning setup (`distill-anything config`). Override per run with `--model codex:<model>` and `--reasoning <effort>`.

---

## Why Distill Anything

| Dimension | Distill Anything | Library/CLI Skill Generators | Repo Packers (Repomix) | In-Repo Wikis (DeepWiki) |
| :--- | :--- | :--- | :--- | :--- |
| **Primary Output** | Token-capped Agent Skill (`SKILL.md` + pattern files + audit report) | Flat `SKILL.md` or rules file | Single packed context file | Hosted documentation pages |
| **Deterministic AST/Git Filtering** | Yes. Fan-in graph + git diff keyword scoring, zero LLM calls in Stages 1-2 | Partial or none | File concatenation only | No |
| **Verbatim Disk Grounding** | Sliding-window grounder verifies every citation against actual file lines | No verification | N/A (raw dump) | No verification |
| **Blind Novelty Gate** | Blind baseline + head-to-head judge; drops patterns scoring below threshold | No | No | No |
| **Anti-Trigger Restraint** | Every pattern requires concrete anti-triggers; A/B eval penalizes cargo-culting | Rarely present | N/A | No |
| **Context Window Cap** | Hard caps: `SKILL.md` <= 1,200 tokens, each pattern <= 900 tokens | Uncapped or manually trimmed | Uncapped | Uncapped |

---

## Use Cases

### Stop Paying the Context Tax on Raw Codebases

Dumping an entire repository into an AI coding agent wastes tokens and invites cargo-culting. `distill-anything` extracts non-obvious architecture, invariants, and trade-offs into compact, citation-verified Agent Skills (`<= 1,200` tokens for `SKILL.md`, `<= 900` tokens per pattern) that load only when needed.

### What It Delivers Out of the Box

- **Deterministic First, LLM Second:** Stages 1 and 2 run `web-tree-sitter` AST parsing, import-graph centrality scoring, and git-diff mining at **zero LLM cost**, packing only the highest-signal 60k tokens.
- **Zero Hallucinated Citations:** Every extracted pattern is verified against actual file lines on disk (with sliding-window drift correction). Unverifiable claims are automatically dropped.
- **Blind Novelty Gate:** A blind judge solves the problem *without* seeing the repo, then scores the repo's pattern head-to-head. Textbook boilerplate never survives.
- **Built-in Restraint (`Anti-Triggers`):** Every pattern ships with explicit *Skip When* rules and an A/B evaluation harness (`src/eval/runner.ts`) to prevent over-engineering.
- **Codex CLI + Budget Controls:** Runs through your local **Codex CLI** with `--dry-run` cost previews and `--max-budget` admission checks. Actual provider usage may exceed the estimate.
- **Publish, Discuss & MCP Server:** Automatically publish distilled skills to an awesome-skills repository (`publish`), open attributed GitHub Discussions (`discuss`), or expose tools over stdio via `distill-anything-mcp`.

### Real-World Use Cases

- **Extract Patterns from Open-Source Repos**
  Pull production concurrency, memory-layout, or error-handling internals from repos like `tokio` without flooding your agent with 100k+ lines of source.
  ```bash
  distill-anything https://github.com/tokio-rs/tokio --name tokio-internals
  ```

- **Standardize Agents Across Your Monorepo & Team Conventions**
  Point `--subpath` at your core package so every coding agent (Claude Code, Codex, Cursor, Antigravity) follows your exact architectural boundaries and idioms from day one.
  ```bash
  distill-anything ./my-monorepo --subpath packages/core --out .agents/skills
  ```

- **Scout an Entire GitHub Organization for `$0` LLM Cost**
  Triage and rank up to 100 repositories by language, stars, and structural maturity before spending a single token on distillation.
  ```bash
  distill-anything scan-org vercel --lang typescript --min-stars 200
  ```

- **Synthesize One Unified Playbook Across Multiple Repos**
  Distilled three different caching, RPC, or queue implementations? Merge them into a single deduplicated playbook (up to 15 patterns) with cross-repo synthesis.
  ```bash
  distill-anything merge .claude/skills/repo-a .claude/skills/repo-b --name unified-cache
  ```

- **Turn Hard-Won Debugging & Review Sessions into Permanent Skills**
  Capture architectural discoveries from a long debugging transcript or PR review and ground them directly against the codebase—so your agent never repeats the same mistake twice.
  ```bash
  distill-anything from-findings ./notes/postmortem.md --repo . --name prod-invariants
  ```

- **Keep Skills Evergreen as Code Evolves**
  Skip full re-distillation. Use `--update` to incrementally refresh an existing skill from the git delta since its last recorded commit.
  ```bash
  distill-anything ./my-project --update
  ```
  An update must match the source and subpath of the existing skill. If a legacy report stored only a relative path and cannot be matched, run a full distillation into a different output directory or use a new `--name` to keep the old skill untouched. Incremental updates need a clean analysis scope; a full distillation can use a dirty worktree and labels that provenance.

---

## Quick Start

> [!IMPORTANT]
> **Prerequisites**: [Bun](https://bun.sh) >= 1.2.0, Git, and **Codex CLI** installed and authenticated (`codex login`).

**Install globally via Bun:**

```bash
bun add -g distill-anything
# or run without installing globally:
bunx distill-anything --help
```

**Or install from source:**

```bash
git clone https://github.com/imMamdouhaboammar/distill-anything.git
cd distill-anything
bun install
```

**Configure default model and reasoning (interactive, one-time):**

```bash
bun run distill config
```

This saves your preferences to `~/.config/distill-anything/config.json`. You can override per-run with `--model` and `--reasoning`.

**Inspect before spending tokens (dry run):**

```bash
bun run distill https://github.com/example/some-repo --dry-run
```

The `--dry-run` flag runs only Stages 1 (Ingest) and 2 (Signal Extraction), printing the `SignalBundle` statistics and estimated USD cost without making any LLM calls.

For a full repository distillation, `--deep` raises the signal bundle cap to 240,000 tokens and defaults to 160 files. It cannot be combined with `--update`. The cap is not a provider context limit: leave room for prompt overhead and output, and narrow the input using `--subpath` or `--max-files` when needed. The dry-run pricing preview estimates the first miner call, not retries or later stages.

**Full distillation:**

```bash
bun run distill https://github.com/example/some-repo
```

**Build JS bundles or standalone binary:**

```bash
bun run build
# produces dist/distill-anything.js and dist/mcp-server.js

bun run build:bin
# produces dist/distill-anything
```

---

## Workflow A: Distill Any Repository

```bash
# Remote repository
distill-anything https://github.com/tokio-rs/tokio --name tokio-internals

# Local directory
distill-anything ./my-project --subpath packages/core

# Custom output directory and model
distill-anything ./my-project \
  --out .agents/skills \
  --model codex:gpt-5.4 \
  --judge-model codex:gpt-5.4
```

For monorepos, use `--subpath` to restrict analysis to a specific package. The output lands in `<--out>/<skill-slug>/` (default: `.claude/skills/<skill-slug>/`).

---

## Workflow B: Turn Conversation Findings into a Verified Skill

If you have architectural notes from a code review session, debugging transcript, or design discussion, `from-findings` structures them into a grounded skill:

```bash
distill-anything from-findings ./notes/session-findings.md \
  --repo https://github.com/example/the-repo \
  --name session-patterns \
  --out .claude/skills
```

The `--repo` flag provides the repository for deterministic snippet grounding. Without it, pass `--allow-ungrounded` (output is marked `evidence: ungrounded_notes`).

The default `--min-novelty` for `from-findings` is `3` (versus `4` for full repo distillation), since conversation findings tend to be pre-filtered by the engineer.

**Installing the `distill-anything` skill & plugin bundle:**

```bash
bun run install:skill
bun run install:plugin
```

This symlinks `skills/distill-anything/` into `~/.claude/skills/distill-anything` and `~/.agents/skills/distill-anything`, so agents like Claude Code and Codex automatically route prompts like "turn these findings into a skill" or "distill this repo" through the grounding and novelty pipeline instead of hallucinating a `SKILL.md` from chat memory.

---

## How the 5-Stage Pipeline Works

The default novelty check uses one blind baseline and one judge call per pattern. Opt into `--thorough-novelty` for three baselines, an adversarial pass, and three judge samples (seven logical calls per pattern before retries). Calls remain budget-admitted individually; the first-miner-call dry-run estimate does not include novelty calls.

```mermaid
---
title: distill-anything Pipeline
---
flowchart LR
    A["Stage 1\nIngest &\nRepo Profiler"] --> B["Stage 2\nDeterministic\nSignal Extractor"]
    B --> C["Stage 3\nEvidence-Based\nMiner & Grounder"]
    C --> D["Stage 4\nBlind-Baseline\nNovelty Gate"]
    D --> E["Stage 5\nToken-Capped\nSkill Compiler"]

    B -. "SignalBundle\n(<= 60k tokens)" .-> C
    D -. "VerifiedPattern[]" .-> E
```

**Stage 1: Ingest and Repo Profiler** (`src/stages/01-ingest.ts`).
Clones remote repositories (shallow, `--depth 150`, `--filter=blob:none`), detects languages, computes a deterministic `MaturityProfile` (CI presence, test ratio, experimental markers), and excludes generated/vendored/binary files. Zero LLM calls.

**Stage 2: Deterministic Signal Extractor** (`src/stages/02-signals/`).
Parses source files with `web-tree-sitter` WASM grammars to build an import-graph and compute fan-in centrality scores. Splits a 60,000-token budget across four buckets: core architecture files (30k), high-signal git diffs (15k), edge-case tests (10k), and architectural docs (5k). Unused tokens roll over into the core bucket. Every file is emitted with 1-indexed line numbers so Stage 3 citations can be verified deterministically. Zero LLM calls.

**Stage 3: Evidence-Based Miner and Disk Grounder** (`src/stages/03-miner/`).
Sends the `SignalBundle` to the primary model with strict instructions: extract only concrete patterns with exact file paths and line ranges, tag evidence as `seen_explicit` or `inferred_from_code`, and require at least two anti-triggers per pattern. A deterministic grounder then verifies every citation against disk: it reads the actual lines, computes overlap, and runs a sliding-window search to correct off-by-N drift. Patterns that lose all valid citations are dropped; if more than 50% fail grounding, Stage 3 retries once and exits with code `5` on repeated failure.

**Stage 4: Blind-Baseline Novelty Gate** (`src/stages/04-novelty/`).
For each grounded pattern, the judge model receives only the problem statement and language (no repo name, no snippets) and writes a blind baseline solution. A second judge call compares the baseline against the candidate on a 1-5 rubric. Patterns scoring below `--min-novelty` (default: `4` for repos, `3` for findings), with transferability below 3, or with weak anti-triggers are dropped. Runs in parallel with concurrency limit 4.

**Stage 5: Token-Capped Skill Compiler** (`src/stages/05-compiler/`).
Renders `SKILL.md` (hard cap: 1,200 tokens) with a progressive-disclosure decision table (trigger and anti-trigger columns), individual `references/patterns/*.md` files (hard cap: 900 tokens each), and `distill-report.json` with full provenance, cost breakdown, and dropped-pattern audit log. Zero LLM calls.

---

<details>
<summary><strong>Inspect a sample generated SKILL.md and pattern file</strong></summary>

**SKILL.md** (progressive-disclosure decision table):

```markdown
---
name: ring-buffer
description: Engineering playbook distilled from ring-buffer (rust, production).
  Use when designing or reviewing lock-free queues, cache-line alignment,
  or batch-drain strategies where sub-microsecond latency is required.
---

# ring-buffer Engineering Playbook

- **Source**: `https://github.com/example/ring-buffer` @ `a1b2c3d`
- **Maturity**: `production`
- **Operating Context**: Lock-free SPSC queue, cache-line padding, batch drain

## Pattern Decision Table
Load a pattern file ONLY when the trigger condition matches AND no anti-trigger applies.

| Pattern | Category | Load When (Trigger) | Skip When (Anti-Trigger) | Reference |
| :--- | :--- | :--- | :--- | :--- |
| Lock-Free SPSC Ring | `concurrency` | Designing single-producer single-consumer queue with <= 1us latency | Multi-producer or unbounded queue acceptable | [01-lock-free-spsc.md](references/patterns/01-lock-free-spsc.md) |
| Cache-Line Padding | `memory_layout` | Shared-memory struct with producer/consumer on separate cores | Single-threaded or L1-resident working set | [02-cache-line-pad.md](references/patterns/02-cache-line-pad.md) |
| Batch Drain Strategy | `throughput` | Consumer processes items in bursts under backpressure | Latency-critical single-item processing required | [03-batch-drain.md](references/patterns/03-batch-drain.md) |

## Quick Transferable Rules
- **Lock-Free SPSC Ring**: Use atomic load/store with Acquire/Release ordering on head/tail indices; avoid CAS loops for single-producer.
- **Cache-Line Padding**: Pad head and tail indices to separate 64-byte cache lines to eliminate false sharing.
- **Batch Drain Strategy**: Snapshot the tail index once, then drain all items up to the snapshot without re-reading the atomic.
```

**references/patterns/01-lock-free-spsc.md** (verbatim-cited pattern):

```markdown
# Lock-Free SPSC Ring

- **Category**: `concurrency`
- **Maturity**: `production_proven`
- **Evidence**: `seen_explicit`
- **Novelty Audit**: `5/5` (Transferability: `4/5`)

## Problem
Standard `Mutex<VecDeque>` queues add 200-800ns of contention overhead per enqueue/dequeue
under sustained throughput on multi-core systems.

## Default Approach (And Why It Breaks)
Wrapping a VecDeque in a Mutex serializes all access. Under high throughput,
lock contention dominates and tail latency spikes above 10us at p99.

## Repository Pattern
Fixed-capacity ring buffer with separate atomic head (consumer) and tail (producer) indices.
Producer writes data then publishes tail with Release store. Consumer reads head,
loads tail with Acquire, and drains without any CAS or lock.

## Verified Source Evidence
**`src/ring.rs` (Lines 42-58)** · Commit `a1b2c3d`
` ` `rust
pub fn push(&self, item: T) -> Result<(), T> {
    let tail = self.tail.load(Ordering::Relaxed);
    let next = (tail + 1) % self.capacity;
    if next == self.head.load(Ordering::Acquire) {
        return Err(item); // full
    }
    unsafe { self.buffer.add(tail).write(item) };
    self.tail.store(next, Ordering::Release);
    Ok(())
}
` ` `

## Trade-Offs
* Fixed capacity requires pre-allocation; cannot grow dynamically.
* Only correct for exactly one producer and one consumer thread.

## When to Apply
* Single-producer, single-consumer queue with sub-microsecond latency target.
* Bounded memory footprint is acceptable or required.

## Anti-Triggers (Do NOT Apply When)
* Multiple producers or consumers exist (use MPMC queue instead).
* Unbounded growth is required (use a lock-free linked list or channel).
```

</details>

---

## CLI Reference

<details>
<summary><strong>Subcommands, flags, environment variables, and exit codes</strong></summary>

### Subcommands

| Command | Description |
| :--- | :--- |
| `distill-anything <source>` | Distill a local path or Git URL into an Agent Skill (add `--update` for incremental delta updates). |
| `distill-anything scan-org <org>` | Triage and rank repositories in a GitHub organization with zero LLM cost. |
| `distill-anything merge <skill-dirs...>` | Synthesize 2+ distilled skills (or a parent dir) into one unified cross-repo playbook. |
| `distill-anything publish <skill-dir>` | Publish a compiled skill directory to an awesome-distilled-skills repository. |
| `distill-anything discuss <skill-dir>` | Open a GitHub Discussion with a distilled playbook (mentioning repo owners). |
| `distill-anything from-findings <findings-file>` | Structure existing findings (Markdown, text, or JSON) into a verified skill. |
| `distill-anything config` | Interactively configure default Codex CLI model and reasoning effort. |
| `distill-anything-mcp` | Start the MCP stdio server exposing distill tools to AI agents. |

### Flags: `distill-anything <source>`

| Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `--out <dir>` | string | `./.claude/skills` | Output directory. |
| `--name <slug>` | string | Auto-derived | Override skill folder name (kebab-case). |
| `--subpath <path>` | string | `.` | Restrict to a monorepo package. |
| `--model <id>` | string | `codex:<saved>` | Primary Codex model for Stage 3 mining. |
| `--judge-model <id>` | string | `codex:<saved>` | Codex model for Stage 4 novelty judging. |
| `--reasoning <effort>` | enum | Saved config | Override reasoning: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. |
| `--judge-reasoning <effort>` | enum | Saved config | Override judge reasoning effort. |
| `--reconfigure` | flag | `false` | Re-run interactive Codex setup before executing. |
| `--max-budget <usd>` | number | `10.00` | Hard USD cap. Aborts gracefully on breach (exit 3). |
| `--max-files <n>` | number | `40` | Maximum source files in SignalBundle. |
| `--max-commits <n>` | number | `25` | Maximum high-signal git diffs in SignalBundle. |
| `--git-depth <n>` | number | `150` | Shallow clone depth for remote repos. |
| `--min-novelty <1-5>` | number | `3` | Minimum novelty score to keep a pattern. |
| `--skip-novelty` | flag | `false` | Bypass Stage 4 (marks output unverified). |
| `--dry-run` | flag | `false` | Run Stages 1 and 2 only; print stats and cost estimate. |
| `--update` | flag | `false` | Incrementally update an existing skill from git delta since `lastCommitSha`. |
| `--no-git` | flag | `false` | Skip git history mining. |
| `--publish` | flag | `true` | Publish compiled skill to the configured awesome repo (`--no-publish` to skip). |
| `--publish-repo <repo>` | string | None | Override awesome repository (`owner/repo` or Git URL). |
| `--discuss` | flag | `false` | Open a new GitHub Discussion with the distilled playbook. |
| `--discuss-target <target>` | enum | `auto` | Discussion target repo (`auto`, `source`, or `awesome`). |
| `--json` | flag | `false` | Emit machine-readable report to stdout. |

### Flags: `distill-anything scan-org <org>`

| Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `--limit <n>` | number | `20` | Max recently pushed repos to inspect (max `100`). |
| `--lang <language>` | string | None | Filter by primary language (`python`, `rust`, `typescript`, `cuda`, `c++`). |
| `--min-stars <n>` | number | `50` | Skip repos with fewer than N stars. |
| `--max-size-mb <n>` | number | `150` | Skip repos larger than N MB before cloning. |
| `--include-forks` | flag | `false` | Include forked repositories. |
| `--include-archived` | flag | `false` | Include archived repositories. |
| `--concurrency <n>` | number | `3` | Max parallel shallow clones. |
| `--out <file>` | string | None | Save ranked `OrgScanReport` JSON to file. |
| `--json` | flag | `false` | Emit machine-readable JSON to stdout. |

### Flags: `distill-anything merge <skill-dirs...>`

| Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `--name <slug>` | string | **Required** | Output unified skill slug (kebab-case). |
| `--out <dir>` | string | `./.claude/skills` | Output directory. |
| `--max-patterns <n>` | number | `12` | Max patterns in unified playbook (hard max `15`). |
| `--model <id>` | string | `codex:<saved>` | Model for cross-repo synthesis. |
| `--reasoning <effort>` | enum | Saved config | Override reasoning effort. |
| `--max-budget <usd>` | number | `2.00` | Hard USD cap. |
| `--json` | flag | `false` | Emit machine-readable report to stdout. |

### Flags: `distill-anything from-findings <findings-file>`

| Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `--repo <source>` | string | None | Repository for deterministic snippet grounding. |
| `--allow-ungrounded` | flag | `false` | Allow skipping disk grounding (marks output `ungrounded_notes`). |
| `--min-novelty <1-5>` | number | `3` | Minimum novelty score (lower default for pre-filtered findings). |

All shared flags (`--out`, `--name`, `--subpath`, `--model`, `--judge-model`, `--reasoning`, `--judge-reasoning`, `--reconfigure`, `--max-budget`, `--git-depth`, `--skip-novelty`, `--no-git`, `--json`) also apply.

### Flags: `distill-anything config`

| Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `--json` | flag | `false` | Emit saved configuration as JSON to stdout. |

### Environment Variables

| Variable | Description |
| :--- | :--- |
| `DISTILL_CODEX_PATH` | Override path to the `codex` binary. |
| `DISTILL_CODEX_TIMEOUT_MS` | Overall Codex deadline per call, including retries (default: 900,000 ms). |
| `DISTILL_CONFIG_PATH` | Override config file path (default: `~/.config/distill-anything/config.json`). |
| `DISTILL_MODEL` | Default model for non-interactive (non-TTY) environments. |
| `DISTILL_REASONING` | Default reasoning effort for non-interactive environments. |
| `DISTILL_PRICING_JSON` | JSON override for per-model token pricing (merged with built-in defaults). |

### Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Skill compiled and verified. |
| `1` | General runtime or I/O error. |
| `2` | Invalid CLI arguments or missing API key / Codex CLI. |
| `3` | Budget cap (`--max-budget`) reached before completion. |
| `4` | Zero patterns survived the Novelty Gate. |
| `5` | Grounding failure (LLM repeatedly produced unverifiable file paths or line ranges). |

</details>

---

## GitHub Action

The repository root ships a composite action (`action.yml`) that runs distill in CI and can keep a committed skill current automatically. It installs Bun and the Muse, runs the CLI, uploads `distill-report.json` plus the skill directory as artifacts, and optionally opens a PR with the refreshed skill.

### Inputs

| Input | Default | Purpose |
| :--- | :--- | :--- |
| `target` | `.` | Local path (relative to the workspace) or Git URL to distill. |
| `output-dir` | `.claude/skills` | Directory where `<skill-slug>/` is written. |
| `name` | | Override the skill folder name. |
| `subpath` | | Restrict analysis to a monorepo package. |
| `mode` | `fresh` | `fresh` full distill, or `update` incremental refresh from git deltas. |
| `deep` / `clustered` / `thorough-novelty` | `false` | Depth flags (deep/clustered are incompatible with `mode: update`). |
| `max-budget` | | Hard USD cap (CLI default when empty). |
| `model` / `judge-model` | | Codex model passthrough. |
| `reasoning` / `judge-reasoning` | | Thinking-effort passthrough. |
| `min-novelty` | | Minimum novelty score 1–5 (CLI default 3). |
| `publish` / `publish-repo` | `false` | Publish to an awesome-distilled-skills repository. |
| `extra-args` | | Extra CLI flags, whitespace-separated. |
| `fail-on-zero-patterns` | `false` | Fail the step when zero patterns survive (otherwise succeeds with `patterns-kept: 0`). |
| `open-pr` | `false` | Commit the skill and open/update a PR in the calling repository. |
| `github-token` | `${{ github.token }}` | Token for the PR step. |
| `openai-api-key` | | Authenticates the Muse non-interactively. |
| `install-codex` | `true` | Set `false` when the runner already provides an authenticated `codex`. |

### Outputs

| Output | Meaning |
| :--- | :--- |
| `patterns-kept` / `patterns-dropped` | Verification outcome counts from `distill-report.json`. |
| `skill-path` / `report-path` | Paths of the compiled skill and its report. |
| `changed` | `true` when at least one pattern was kept. |
| `summary` | One-line human summary (also written to the step summary). |

### Example: weekly skill refresh with PR

```yaml
name: Refresh agent skill
on:
  schedule:
    - cron: "0 6 * * 1"
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

jobs:
  distill:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # update mode needs history since the skill's lastCommitSha
      - uses: imMamdouhaboammar/distill-anything@main
        with:
          mode: update
          open-pr: true
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
```

### Example: distill a dependency on PRs

```yaml
name: Distill dependency
on:
  pull_request:
    paths: ["package.json", "bun.lock"]

jobs:
  distill:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - id: distill
        uses: imMamdouhaboammar/distill-anything@main
        with:
          target: https://github.com/example/engine
          deep: true
          thorough-novelty: true
          max-budget: "25"
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
      - if: steps.distill.outputs.changed == 'true'
        run: echo "${{ steps.distill.outputs.summary }}"
```

### Smoke test

A minimal self-test (drop into `.github/workflows/action-smoke.yml` in a fork or test repository) runs the action against the checked-out repository itself with a tiny budget and asserts the report artifact exists:

```yaml
name: Action smoke test
on: workflow_dispatch

jobs:
  smoke:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - id: distill
        uses: imMamdouhaboammar/distill-anything@main
        with:
          max-budget: "2"
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
      - run: test -f "${{ steps.distill.outputs.report-path }}"
```

Notes: `open-pr` needs `contents: write` and `pull-requests: write` permissions. Cache `~/.codex` with `actions/cache` if you want to skip Codex re-authentication between runs.

---

## Architecture

```text
distill-anything/
├── agents/                            # Subagent definitions (grounding-auditor, skill-distiller)
├── bin/
│   ├── distill-anything.ts            # CLI entrypoint (shebang: #!/usr/bin/env bun)
│   └── mcp-server.ts                  # MCP stdio server entrypoint
├── grammars/                          # Bundled tree-sitter WASM grammars
├── hooks/                             # PreToolUse / PostToolUse lifecycle hooks
├── prompts/                           # Externalized prompt templates
├── rules/                             # Plugin rules (AGENTS.md)
├── skills/                            # Companion skills (distill-anything, merge, scan-org, verify)
├── src/
│   ├── cli/                           # Commander flag definitions, reporter, interactive setup
│   ├── core/                          # Budget, Codex discovery, config, attribution, tokens
│   ├── mcp/                           # MCP server & skill directory verifier
│   ├── schemas/                       # Zod schemas for all pipeline data
│   ├── stages/
│   │   ├── 01-ingest.ts               # Clone, profile, noise exclusion
│   │   ├── 02-signals/                # AST graph, git miner, test hunter, bundler
│   │   ├── 03-miner/                  # LLM extraction + deterministic grounder
│   │   ├── 04-novelty/                # Blind baseline + head-to-head judge
│   │   ├── 05-compiler/               # Render SKILL.md + pattern files
│   │   ├── 06-merge/                  # Cross-repo skill synthesis
│   │   ├── org-scan/                  # GitHub org-scale radar
│   │   ├── publish/                   # Awesome-repo publishing & GitHub Discussions
│   │   └── update/                    # Incremental git-delta updates
│   └── eval/                          # A/B evaluation harness
├── plugin.json                        # Plugin manifest
├── mcp_config.json                    # MCP server config
└── hooks.json                         # Hook bindings
```

---

## Verification and Testing

```bash
# Type-check
bun run typecheck

# Run unit tests
bun test

# Compile standalone binary
bun run build:bin
```

The A/B evaluation harness (`src/eval/runner.ts`) runs Control (no skill) versus Treatment (skill injected) trials against positive and negative (anti-trigger) tasks. A skill passes ship criteria when Treatment beats Control on >= 2/3 positive tasks and passes all negative anti-trigger tasks with zero cargo-culting.

---

## Contributing

1. Fork the repository and create a feature branch.
2. Run `bun run typecheck && bun test` before submitting.
3. Follow the existing code style (strict TypeScript, Zod schemas for all data boundaries).
4. Open a pull request with a clear description of what changed and why.

---

## License

[MIT](LICENSE)

### Outbound screening

Local compilation is not publication approval. Before an automatic or explicit
publish, the CLI screens the complete captured skill files and report; discussion
submission and prefilled browser opening also screen the actual discussion text.
An incomplete, oversized, unavailable, or flagged screen blocks that outward action
and leaves the local artifact available for review. Screening does not grant tools
or certify that content is safe, and a stored report never replaces a fresh screen.
Explicit publish and discuss use the configured Codex judge (or the Codex default
when unconfigured). A discussion dry run remains local and does not open a URL.

`--thorough-novelty --constraint-probe` is an opt-in recall experiment
on a full distillation. Its extra calls use miner-reported operating constraints
and a small hint. Those results are model judgments, not proof of reproduction.
All retained tiers keep canonical pattern files and complete anti-triggers.
AST shape similarity is measured separately where inexpensive; it is advice to
the novelty judge, never a reason to discard a pattern by itself.
