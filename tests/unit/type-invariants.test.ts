import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingestRepository, type DiscoveredFile } from "../../src/stages/01-ingest";
import { detectTypeInvariants, renderInvariantsSection } from "../../src/stages/02-signals/invariants";
import { buildSignalBundle } from "../../src/stages/02-signals/bundler";
import { groundCandidatePatterns } from "../../src/stages/03-miner/grounder";
import { minePatterns } from "../../src/stages/03-miner/extract";
import { BudgetLedger } from "../../src/core/budget";
import type { CandidatePattern } from "../../src/schemas/pattern";
import { DistillReportSchema } from "../../src/schemas/report";
import type { SignalBundle } from "../../src/schemas/signal-bundle";

function file(relPath: string, language: string, content: string): DiscoveredFile {
  return { relPath, absPath: `/tmp/${relPath}`, language, isTest: false, loc: content.split("\n").length, content };
}

const RUST_STATE_MACHINE = [
  "pub enum ConnState {",
  "    Closed,",
  "    Connecting,",
  "    Open,",
  "}",
  "",
  "pub fn next_state(state: ConnState) -> ConnState {",
  "    match state {",
  "        ConnState::Closed => ConnState::Connecting,",
  "        ConnState::Connecting => ConnState::Open,",
  "        ConnState::Open => ConnState::Closed,",
  "    }",
  "}",
].join("\n");

const RUST_TYPESTATE = [
  "pub struct Connection<State> {",
  "    socket: u32,",
  "    _state: std::marker::PhantomData<State>,",
  "}",
  "",
  "pub struct Open;",
  "pub struct Closed;",
].join("\n");

const RUST_NEWTYPE = [
  "pub struct Port(u16);",
  "",
  "impl Port {",
  "    pub fn new(value: u16) -> Result<Port, String> {",
  "        if value == 0 {",
  '            return Err("port must be nonzero".to_string());',
  "        }",
  "        Ok(Port(value))",
  "    }",
  "}",
].join("\n");

const RUST_SEALED = [
  "pub enum Shape {",
  "    Circle(f64),",
  "    Square(f64),",
  "}",
  "",
  "pub fn area(shape: &Shape) -> f64 {",
  "    match shape {",
  "        Shape::Circle(r) => 3.14 * r * r,",
  "        Shape::Square(s) => s * s,",
  "    }",
  "}",
].join("\n");

const TS_BRANDED = "export type UserId = string & { readonly __brand: unique symbol };";

const TS_SEALED = [
  'export interface Circle { kind: "circle"; radius: number; }',
  'export interface Square { kind: "square"; side: number; }',
  "export type Shape = Circle | Square;",
].join("\n");

const TS_STATE_ENUM = [
  "export enum Status { Idle, Running, Done }",
  "export function advance(s: Status): Status {",
  "  switch (s) {",
  "    case Status.Idle: return Status.Running;",
  "    case Status.Running: return Status.Done;",
  "    default: return Status.Idle;",
  "  }",
  "}",
].join("\n");

const PY_FIXTURE = [
  "from typing import NewType",
  "from enum import Enum",
  "",
  'UserId = NewType("UserId", int)',
  "",
  "class Phase(Enum):",
  "    START = 1",
  "    END = 2",
  "",
  "def advance(phase: Phase) -> Phase:",
  "    match phase:",
  "        case Phase.START:",
  "            return Phase.END",
  "        case _:",
  "            return Phase.START",
].join("\n");

const GO_FIXTURE = [
  "package demo",
  "",
  "type Shape interface {",
  "    sealed()",
  "    Area() float64",
  "}",
  "",
  "type Port int",
  "",
  "func NewPort(v int) (Port, error) {",
  "    if v <= 0 {",
  "        return 0, errBadPort",
  "    }",
  "    return Port(v), nil",
  "}",
].join("\n");

function kindsByName(items: { kind: string; name: string }[]): Map<string, string> {
  return new Map(items.map((i) => [i.name, i.kind]));
}

describe("detectTypeInvariants", () => {
  test("detects a Rust state enum with a transition function", async () => {
    const section = await detectTypeInvariants([file("src/conn.rs", "rust", RUST_STATE_MACHINE)]);
    expect(section).toBeDefined();
    const item = section!.items.find((i) => i.name === "ConnState");
    expect(item?.kind).toBe("state_machine");
    expect(item?.file).toBe("src/conn.rs");
    expect(item?.line).toBe(1);
    expect(item?.evidence[0]).toBe("pub enum ConnState {");
    expect(item?.sites.some((s) => s.line === 7)).toBe(true);
  });

  test("detects a Rust typestate phantom parameter", async () => {
    const section = await detectTypeInvariants([file("src/conn.rs", "rust", RUST_TYPESTATE)]);
    const item = section?.items.find((i) => i.name === "Connection");
    expect(item?.kind).toBe("phantom_type");
  });

  test("detects a Rust validated newtype", async () => {
    const section = await detectTypeInvariants([file("src/port.rs", "rust", RUST_NEWTYPE)]);
    const item = section?.items.find((i) => i.name === "Port");
    expect(item?.kind).toBe("validated_newtype");
    expect(item?.sites.some((s) => s.text.includes("pub fn new"))).toBe(true);
  });

  test("detects a Rust sealed enum with exhaustive match", async () => {
    const section = await detectTypeInvariants([file("src/shape.rs", "rust", RUST_SEALED)]);
    const item = section?.items.find((i) => i.name === "Shape");
    expect(item?.kind).toBe("sealed_hierarchy");
  });

  test("detects a TypeScript branded type", async () => {
    const section = await detectTypeInvariants([file("src/ids.ts", "typescript", TS_BRANDED)]);
    const item = section?.items.find((i) => i.name === "UserId");
    expect(item?.kind).toBe("phantom_type");
  });

  test("detects a TypeScript discriminated-union sealed hierarchy", async () => {
    const section = await detectTypeInvariants([file("src/shape.ts", "typescript", TS_SEALED)]);
    const item = section?.items.find((i) => i.name === "Shape");
    expect(item?.kind).toBe("sealed_hierarchy");
  });

  test("detects a TypeScript state enum with a switch transition", async () => {
    const section = await detectTypeInvariants([file("src/status.ts", "typescript", TS_STATE_ENUM)]);
    const item = section?.items.find((i) => i.name === "Status");
    expect(item?.kind).toBe("state_machine");
  });

  test("detects Python NewType and Enum state machine", async () => {
    const section = await detectTypeInvariants([file("src/app.py", "python", PY_FIXTURE)]);
    const kinds = kindsByName(section?.items ?? []);
    expect(kinds.get("UserId")).toBe("phantom_type");
    expect(kinds.get("Phase")).toBe("state_machine");
  });

  test("detects Go sealed interface and validated newtype", async () => {
    const section = await detectTypeInvariants([file("shape.go", "go", GO_FIXTURE)]);
    const kinds = kindsByName(section?.items ?? []);
    expect(kinds.get("Shape")).toBe("sealed_hierarchy");
    expect(kinds.get("Port")).toBe("validated_newtype");
  });

  test("returns undefined when no invariants exist", async () => {
    const plain = "export function add(a: number, b: number): number {\n  return a + b;\n}";
    const section = await detectTypeInvariants([file("src/math.ts", "typescript", plain)]);
    expect(section).toBeUndefined();
  });

  test("caps items at 24 and rendered tokens at 3000", async () => {
    const aliases = Array.from(
      { length: 30 },
      (_, i) => `export type Brand${i} = string & { readonly __brand: unique symbol };`,
    ).join("\n");
    const section = await detectTypeInvariants([file("src/brands.ts", "typescript", aliases)]);
    expect(section).toBeDefined();
    expect(section!.items.length).toBeLessThanOrEqual(24);
    expect(section!.totalTokens).toBeLessThanOrEqual(3000);
    expect(section!.truncated).toBeGreaterThan(0);
  });

  test("renders numbered evidence with file:line anchors", async () => {
    const section = await detectTypeInvariants([file("src/conn.rs", "rust", RUST_STATE_MACHINE)]);
    const rendered = renderInvariantsSection(section!);
    expect(rendered).toContain("state_machine");
    expect(rendered).toContain("ConnState");
    expect(rendered).toContain("src/conn.rs:1");
    expect(rendered).toContain("0001 | pub enum ConnState {");
    expect(rendered).toContain("src/conn.rs:7");
  });
});

describe("bundle invariants section", () => {
  let repoDir: string;

  beforeAll(() => {
    repoDir = mkdtempSync(join(tmpdir(), "distill-invariants-"));
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src/conn.rs"), `${RUST_STATE_MACHINE}\n`);
    writeFileSync(join(repoDir, "src/math.rs"), "pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n");
  });

  afterAll(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  test("buildSignalBundle attaches invariants within the token budget", async () => {
    const ingest = await ingestRepository({ source: repoDir, subpath: ".", gitDepth: 50, noGit: true });
    try {
      const bundle = await buildSignalBundle({ ingest, maxFiles: 40, maxCommits: 0, gitDepth: 50, includeInvariants: true });
      expect(bundle.invariants).toBeDefined();
      expect(bundle.invariants!.items.some((i) => i.name === "ConnState")).toBe(true);
      expect(bundle.totalTokens).toBeLessThanOrEqual(60_000);
    } finally {
      ingest.cleanup();
    }
  });

  test("a pattern citing a type definition grounds against disk", () => {
    const pattern: CandidatePattern = {
      id: "conn-state-machine",
      title: "Explicit connection state machine with guarded transitions",
      category: "state_management",
      maturityTag: "production_proven",
      evidenceStatus: "inferred_from_code",
      problemStatement:
        "Connection lifecycle code that tracks state with booleans allows illegal combinations such as open-and-closed at once, and every caller must defensively re-check combinations the type system should have excluded.",
      naiveApproach:
        "The standard approach scatters boolean flags and ad-hoc if-chains across callers, so invalid state combinations compile fine and surface as production incidents instead of compile errors.",
      repoApproach:
        "The repository models the lifecycle as a closed enum with three variants and a single transition function that matches exhaustively, so every state change flows through one auditable place and illegal states cannot be represented.",
      tradeOffs: [
        "Adding a new state forces touching every exhaustive match, which is deliberate friction",
        "The enum cannot carry per-state payloads without growing variant data",
      ],
      whenToApply: ["When a resource moves through a small fixed set of lifecycle states"],
      antiTriggers: [
        "When states are open-ended or user-defined at runtime",
        "When transitions are trivially linear with no branching behavior",
      ],
      citations: [
        {
          filePath: "src/conn.rs",
          startLine: 1,
          endLine: 5,
          verbatimSnippet: "pub enum ConnState {\n    Closed,\n    Connecting,\n    Open,\n}",
        },
      ],
      transferableRule:
        "Model finite lifecycles as a closed enum and route every transition through one exhaustive match so illegal states stay unrepresentable.",
    };
    const result = groundCandidatePatterns([pattern], repoDir, { requireSourceCitation: true });
    expect(result.groundingFailures).toBe(0);
    expect(result.groundedPatterns.map((p) => p.id)).toEqual(["conn-state-machine"]);
  });
});

describe("miner prompt invariants block", () => {
  const profile: SignalBundle["profile"] = {
    source: "https://github.com/a/b",
    repoName: "b",
    skillSlug: "b",
    commitSha: null,
    worktreeStatus: "clean",
    worktreeDirty: false,
    dirtyFiles: [],
    subpath: ".",
    analyzedAt: "2026-12-12T00:00:00.000Z",
    primaryLanguage: "rust",
    languages: [{ language: "rust", fileCount: 1, loc: 13, sharePercent: 100 }],
    totalFilesScanned: 1,
    skippedOversizedFiles: [],
    maturity: {
      classification: "production",
      hasCiWorkflows: true,
      hasBenchmarks: false,
      hasStrictTyping: true,
      testToSourceRatio: 0.5,
      experimentalMarkersPerKloc: 0,
    },
  };

  function makeBundle(withInvariants: boolean): SignalBundle {
    const numbered = RUST_STATE_MACHINE.split("\n")
      .map((line, i) => `${String(i + 1).padStart(4, "0")} | ${line}`)
      .join("\n");
    return {
      profile,
      totalTokens: 200,
      files: [
        {
          path: "src/conn.rs",
          bucket: "core_architecture",
          language: "rust",
          score: 10,
          fanIn: 1,
          tokenCount: 100,
          truncated: false,
          numberedContent: numbered,
        },
      ],
      commits: [],
      ...(withInvariants
        ? {
            invariants: {
              items: [
                {
                  kind: "state_machine" as const,
                  name: "ConnState",
                  file: "src/conn.rs",
                  language: "rust",
                  line: 1,
                  evidence: RUST_STATE_MACHINE.split("\n").slice(0, 5),
                  sites: [{ file: "src/conn.rs", line: 7, text: "pub fn next_state(state: ConnState) -> ConnState {" }],
                  usageCount: 4,
                },
              ],
              totalTokens: 60,
              truncated: 0,
            },
          }
        : {}),
    };
  }

  function fakeLlm(prompts: string[]) {
    return (async (params: { stage: string; prompt: string }) => {
      prompts.push(params.prompt);
      return {
        object: {
          repoDomainSummary: "Fixture repository with a connection state machine.",
          operatingConstraints: ["Bounded heap allocation"],
          patterns: [
            {
              id: "conn-state-machine",
              title: "Explicit connection state machine with guarded transitions",
              category: "state_management",
              maturityTag: "production_proven",
              evidenceStatus: "inferred_from_code",
              problemStatement:
                "Connection lifecycle code that tracks state with booleans allows illegal combinations such as open-and-closed at once, and every caller must defensively re-check combinations the type system should have excluded.",
              naiveApproach:
                "The standard approach scatters boolean flags and ad-hoc if-chains across callers, so invalid state combinations compile fine and surface as production incidents instead of compile errors.",
              repoApproach:
                "The repository models the lifecycle as a closed enum with three variants and a single transition function that matches exhaustively, so every state change flows through one auditable place and illegal states cannot be represented.",
              tradeOffs: [
                "Adding a new state forces touching every exhaustive match, which is deliberate friction",
                "The enum cannot carry per-state payloads without growing variant data",
              ],
              whenToApply: ["When a resource moves through a small fixed set of lifecycle states"],
              antiTriggers: [
                "When states are open-ended or user-defined at runtime",
                "When transitions are trivially linear with no branching behavior",
              ],
              citations: [
                {
                  filePath: "src/conn.rs",
                  startLine: 1,
                  endLine: 5,
                  verbatimSnippet: "pub enum ConnState {\n    Closed,\n    Connecting,\n    Open,\n}",
                },
              ],
              transferableRule:
                "Model finite lifecycles as a closed enum and route every transition through one exhaustive match so illegal states stay unrepresentable.",
            },
          ],
        },
        cost: {
          stage: "miner" as const,
          model: "codex:fake",
          inputTokens: 100,
          outputTokens: 100,
          costUsd: 0.001,
          durationMs: 10,
        },
      };
    }) as never;
  }

  let analysisDir: string;
  beforeAll(() => {
    analysisDir = mkdtempSync(join(tmpdir(), "distill-invariants-mine-"));
    mkdirSync(join(analysisDir, "src"), { recursive: true });
    writeFileSync(join(analysisDir, "src/conn.rs"), `${RUST_STATE_MACHINE}\n`);
  });
  afterAll(() => {
    rmSync(analysisDir, { recursive: true, force: true });
  });

  test("prompt carries the invariants block and result records detection", async () => {
    const prompts: string[] = [];
    const result = await minePatterns({
      bundle: makeBundle(true),
      analysisRoot: analysisDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      skipSemanticGrounding: true,
      llmCall: fakeLlm(prompts),
    });
    expect(prompts[0]).toContain("Type & State Invariants");
    expect(prompts[0]).toContain("ConnState");
    expect(result.invariantsDetected).toEqual({ count: 1, kinds: ["state_machine"] });
  });

  test("prompt omits the block when the bundle has no invariants", async () => {
    const prompts: string[] = [];
    const result = await minePatterns({
      bundle: makeBundle(false),
      analysisRoot: analysisDir,
      modelId: "codex:fake",
      budget: new BudgetLedger(10),
      skipSemanticGrounding: true,
      llmCall: fakeLlm(prompts),
    });
    expect(prompts[0]).not.toContain("Type & State Invariants");
    expect(result.invariantsDetected).toBeUndefined();
  });
});

describe("report invariantsDetected field", () => {
  const baseReport = {
    version: "1.0" as const,
    profile: {
      source: "https://github.com/a/b",
      repoName: "b",
      skillSlug: "b",
      commitSha: null,
      worktreeStatus: "clean" as const,
      worktreeDirty: false,
      dirtyFiles: [],
      subpath: ".",
      analyzedAt: "2026-12-12T00:00:00.000Z",
      primaryLanguage: "rust",
      languages: [{ language: "rust", fileCount: 1, loc: 10, sharePercent: 100 }],
      totalFilesScanned: 1,
      skippedOversizedFiles: [],
      maturity: {
        classification: "production" as const,
        hasCiWorkflows: true,
        hasBenchmarks: false,
        hasStrictTyping: true,
        testToSourceRatio: 0.5,
        experimentalMarkersPerKloc: 0,
      },
    },
    outputPath: "/tmp/out/b",
    totalCandidatesExtracted: 0,
    groundingFailures: 0,
    patternsKept: 0,
    patternsDropped: [],
    costs: [],
    totalCostUsd: 0,
    skillIndexTokens: 0,
  };

  test("accepts reports without invariantsDetected (additive field)", () => {
    expect(DistillReportSchema.safeParse(baseReport).success).toBe(true);
  });

  test("round-trips invariantsDetected and rejects malformed values", () => {
    const parsed = DistillReportSchema.parse({
      ...baseReport,
      invariantsDetected: { count: 3, kinds: ["phantom_type", "state_machine"] },
    });
    expect(parsed.invariantsDetected).toEqual({ count: 3, kinds: ["phantom_type", "state_machine"] });
    expect(
      DistillReportSchema.safeParse({ ...baseReport, invariantsDetected: { count: -1, kinds: [] } }).success,
    ).toBe(false);
  });
});
