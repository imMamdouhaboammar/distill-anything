// Static assets bundled into the executable at build time.
//
// `bun build --compile` embeds `type: "text"` / `type: "file"` imports in
// the standalone binary, so a downloaded release works outside a source
// checkout. Filesystem locations (checkout, install dir, cwd) are still
// preferred at runtime; these embedded copies are the fallback that makes
// the standalone distribution self-contained (issue #60).

import findingsStructurer from "../../prompts/findings-structurer.md" with { type: "text" };
import incrementalUpdater from "../../prompts/incremental-updater.md" with { type: "text" };
import mergeSynthesizer from "../../prompts/merge-synthesizer.md" with { type: "text" };
import mergeTensions from "../../prompts/merge-tensions.md" with { type: "text" };
import minerSystem from "../../prompts/miner-system.md" with { type: "text" };
import minerTestsSystem from "../../prompts/miner-tests-system.md" with { type: "text" };
import minerTestsUser from "../../prompts/miner-tests-user.md" with { type: "text" };
import minerUser from "../../prompts/miner-user.md" with { type: "text" };
import minerDrilldownSystem from "../../prompts/miner-drilldown-system.md" with { type: "text" };
import minerDrilldownUser from "../../prompts/miner-drilldown-user.md" with { type: "text" };
import noveltyBaseline from "../../prompts/novelty-baseline.md" with { type: "text" };
import noveltyAdversary from "../../prompts/novelty-adversary.md" with { type: "text" };
import noveltyJudgeStandard from "../../prompts/novelty-judge-standard.md" with { type: "text" };
import noveltyJudge from "../../prompts/novelty-judge.md" with { type: "text" };
import breakageProver from "../../prompts/breakage-prover.md" with { type: "text" };
import noveltyHint from "../../prompts/novelty-hint.md" with { type: "text" };
import noveltyHintJudge from "../../prompts/novelty-hint-judge.md" with { type: "text" };
import evalRepair from "../../prompts/eval-repair.md" with { type: "text" };
import semanticGrounderSystem from "../../prompts/semantic-grounder-system.md" with { type: "text" };
import semanticGrounderUser from "../../prompts/semantic-grounder-user.md" with { type: "text" };
import docClaims from "../../prompts/doc-claims.md" with { type: "text" };
import docConflict from "../../prompts/doc-conflict.md" with { type: "text" };

import cppGrammar from "../../grammars/tree-sitter-cpp.wasm" with { type: "file" };
import goGrammar from "../../grammars/tree-sitter-go.wasm" with { type: "file" };
import javascriptGrammar from "../../grammars/tree-sitter-javascript.wasm" with { type: "file" };
import pythonGrammar from "../../grammars/tree-sitter-python.wasm" with { type: "file" };
import rustGrammar from "../../grammars/tree-sitter-rust.wasm" with { type: "file" };
import tsxGrammar from "../../grammars/tree-sitter-tsx.wasm" with { type: "file" };
import typescriptGrammar from "../../grammars/tree-sitter-typescript.wasm" with { type: "file" };

/** Prompt template contents keyed by file name in `prompts/`. */
export const EMBEDDED_PROMPTS: Record<string, string> = {
  "findings-structurer.md": findingsStructurer,
  "incremental-updater.md": incrementalUpdater,
  "merge-synthesizer.md": mergeSynthesizer,
  "merge-tensions.md": mergeTensions,
  "miner-system.md": minerSystem,
  "miner-tests-system.md": minerTestsSystem,
  "miner-tests-user.md": minerTestsUser,
  "miner-user.md": minerUser,
  "miner-drilldown-system.md": minerDrilldownSystem,
  "miner-drilldown-user.md": minerDrilldownUser,
  "novelty-baseline.md": noveltyBaseline,
  "novelty-adversary.md": noveltyAdversary,
  "novelty-judge-standard.md": noveltyJudgeStandard,
  "novelty-judge.md": noveltyJudge,
  "breakage-prover.md": breakageProver,
  "novelty-hint.md": noveltyHint,
  "novelty-hint-judge.md": noveltyHintJudge,
  "eval-repair.md": evalRepair,
  "semantic-grounder-system.md": semanticGrounderSystem,
  "semantic-grounder-user.md": semanticGrounderUser,
  "doc-claims.md": docClaims,
  "doc-conflict.md": docConflict,
};

/** Grammar file paths keyed by file name in `grammars/` (a `$bunfs` path
 * inside compiled binaries, the real source path otherwise). */
export const EMBEDDED_GRAMMARS: Record<string, string> = {
  "tree-sitter-cpp.wasm": cppGrammar,
  "tree-sitter-go.wasm": goGrammar,
  "tree-sitter-javascript.wasm": javascriptGrammar,
  "tree-sitter-python.wasm": pythonGrammar,
  "tree-sitter-rust.wasm": rustGrammar,
  "tree-sitter-tsx.wasm": tsxGrammar,
  "tree-sitter-typescript.wasm": typescriptGrammar,
};
