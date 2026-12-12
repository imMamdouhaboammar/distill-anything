import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordLocalOutcome, summarizeLocalOutcomes } from "../../src/telemetry/local";

const sample = { skill: "queue", revision: "a".repeat(40), pattern: "bounded-queue", outcome: "applied" };

test("private manual telemetry separates revisions and rejects extra context", () => {
  const home = mkdtempSync(join(tmpdir(), "distill-local-outcomes-"));
  try {
    recordLocalOutcome(sample, home);
    recordLocalOutcome({ ...sample, revision: "b".repeat(40), outcome: "ignored" }, home);
    expect(summarizeLocalOutcomes(home).aggregate.map((value) => [value.applied, value.ignored])).toEqual([[1,0],[0,1]]);
    expect(statSync(join(home, ".distill-telemetry/outcomes.jsonl")).mode & 0o777).toBe(0o600);
    expect(() => recordLocalOutcome({ ...sample, context: "not stored" }, home)).toThrow();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("telemetry declines a linked file and rejects oversize input before aggregation", () => {
  const home = mkdtempSync(join(tmpdir(), "distill-local-outcomes-"));
  try {
    const dir = join(home, ".distill-telemetry");
    const file = join(dir, "outcomes.jsonl");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(home, "ordinary.txt"), "plain data");
    symlinkSync(join(home, "ordinary.txt"), file);
    expect(() => recordLocalOutcome(sample, home)).toThrow();
    expect(() => summarizeLocalOutcomes(home)).toThrow();
    rmSync(file);
    writeFileSync(file, " ".repeat(1_000_001), { mode: 0o600 });
    expect(() => summarizeLocalOutcomes(home)).toThrow("read limit");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
