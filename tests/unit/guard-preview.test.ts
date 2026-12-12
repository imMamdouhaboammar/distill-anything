import { expect, test } from "bun:test";
import { previewStructuralGuard } from "../../src/guards/preview";

const fixture = {
  language: "typescript", node: "throw_statement", parent: "statement_block",
  violationExample: "function example() { throw new Error('example'); }",
  acceptedExamples: ["function example() { return 1; }"],
};

test("reports a declarative guard only for an observed difference in supplied samples", async () => {
  const result = await previewStructuralGuard(fixture);
  expect(result).toEqual({ disposition: "sample-supported", query: "(statement_block (throw_statement) @violation)", acceptedSamplesTested: 1 });
  expect((await previewStructuralGuard({ ...fixture, acceptedExamples: [fixture.violationExample] })).disposition)
    .toBe("false-positive-on-sample");
});

test("never treats a missing, invalid or malformed sample as a passed negative review", async () => {
  await expect(previewStructuralGuard({ ...fixture, acceptedExamples: [] })).rejects.toThrow();
  expect((await previewStructuralGuard({ ...fixture, acceptedExamples: ["function("] })).disposition)
    .toBe("insufficient-evidence");
  await expect(previewStructuralGuard({ ...fixture, query: "(throw_statement)" })).rejects.toThrow();
});
