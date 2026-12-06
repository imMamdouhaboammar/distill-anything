import { describe, expect, it } from "bun:test";
import { runWithConcurrency } from "../../src/stages/04-novelty/judge";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (err: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Yields to the macrotask queue so all pending microtasks flush. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("runWithConcurrency failure lifecycle", () => {
  it("stops dequeuing after a worker fails and drains in-flight work before throwing", async () => {
    const started: number[] = [];
    const settled: number[] = [];
    const gates = new Map<number, Deferred<string>>();
    const failure = new Error("worker 0 exploded");

    const worker = (item: number): Promise<string> => {
      started.push(item);
      const gate = deferred<string>();
      gates.set(item, gate);
      return gate.promise.then((value) => {
        settled.push(item);
        return value;
      });
    };

    const run = runWithConcurrency([0, 1, 2, 3, 4, 5], 2, worker);
    let runSettled = false;
    const observed = run.then(
      () => {
        runSettled = true;
        return "resolved" as const;
      },
      (err: unknown) => {
        runSettled = true;
        return err;
      },
    );

    await flush();
    expect(started).toEqual([0, 1]);

    gates.get(0)?.reject(failure);
    await flush();
    // The failure must not surface while a sibling is still in flight.
    expect(runSettled).toBe(false);

    gates.get(1)?.resolve("one");
    const outcome = await observed;

    expect(outcome).toBe(failure);
    // In-flight sibling settled before the error surfaced.
    expect(settled).toEqual([1]);
    // No new (paid) work was scheduled after the failure.
    expect(started).toEqual([0, 1]);
  });

  it("surfaces the first failure when multiple in-flight workers reject", async () => {
    const started: number[] = [];
    const gates = new Map<number, Deferred<string>>();
    const first = new Error("first failure");
    const second = new Error("second failure");

    const worker = (item: number): Promise<string> => {
      started.push(item);
      const gate = deferred<string>();
      gates.set(item, gate);
      return gate.promise;
    };

    const observed = runWithConcurrency([0, 1, 2, 3], 2, worker).then(
      () => "resolved" as const,
      (err: unknown) => err,
    );

    await flush();
    expect(started).toEqual([0, 1]);

    gates.get(0)?.reject(first);
    gates.get(1)?.reject(second);

    const outcome = await observed;
    expect(outcome).toBe(first);
    expect(started).toEqual([0, 1]);
  });

  it("preserves input order on success and runs every item once", async () => {
    const gates = new Map<number, Deferred<string>>();
    const worker = (item: number): Promise<string> => {
      const gate = deferred<string>();
      gates.set(item, gate);
      return gate.promise;
    };

    const run = runWithConcurrency([0, 1, 2, 3], 2, worker);
    await flush();

    // Resolve out of order; later items start as slots free up.
    gates.get(1)?.resolve("one");
    await flush();
    gates.get(0)?.resolve("zero");
    await flush();
    gates.get(3)?.resolve("three");
    await flush();
    gates.get(2)?.resolve("two");

    await expect(run).resolves.toEqual(["zero", "one", "two", "three"]);
  });
});
