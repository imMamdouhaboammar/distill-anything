import { afterEach, describe, expect, test } from "bun:test";
import { scanOrganization, type OrgScanOptions } from "../../src/stages/org-scan/scanner";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function baseOptions(overrides: Partial<OrgScanOptions>): OrgScanOptions {
  return {
    org: "some-org",
    limit: 5,
    minStars: 0,
    includeForks: false,
    includeArchived: false,
    concurrency: 1,
    ...overrides,
  };
}

/** A fetch whose promise only settles when the caller's AbortSignal fires. */
function stalledFetch(onSignal: (signal: AbortSignal | undefined) => void): typeof fetch {
  return ((_input: unknown, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    onSignal(signal);
    return new Promise((_resolve, reject) => {
      if (!signal) return; // No deadline supplied: the request hangs forever.
      if (signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  }) as unknown as typeof fetch;
}

describe("scan-org repository discovery deadline", () => {
  test("successful empty discovery still completes normally", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const report = await scanOrganization(baseOptions({ requestTimeoutMs: 1_000 }));
    expect(report.totalCandidatesFound).toBe(0);
    expect(report.repos).toEqual([]);
  });

  test("rate-limit diagnostics remain intact", async () => {
    globalThis.fetch = (async () =>
      new Response("forbidden", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0" },
      })) as unknown as typeof fetch;

    await expect(scanOrganization(baseOptions({ requestTimeoutMs: 1_000 }))).rejects.toThrow(
      /rate limit or permission error \(403, remaining=0\)/,
    );
  });

  test("aborts a stalled repository-list request within the configured deadline", async () => {
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = stalledFetch((signal) => {
      seenSignal = signal;
    });

    const started = Date.now();
    await expect(scanOrganization(baseOptions({ requestTimeoutMs: 50 }))).rejects.toThrow(
      /timed out/i,
    );
    const elapsed = Date.now() - started;

    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("bounds a stalled response body read by the same deadline", async () => {
    globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
      const signal = init?.signal ?? undefined;
      const response = {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => "",
        json: () =>
          new Promise((_resolve, reject) => {
            if (!signal) return; // Body never arrives and nothing can cancel the read.
            if (signal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      };
      return Promise.resolve(response as unknown as Response);
    }) as unknown as typeof fetch;

    const started = Date.now();
    await expect(scanOrganization(baseOptions({ requestTimeoutMs: 50 }))).rejects.toThrow(
      /timed out/i,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
