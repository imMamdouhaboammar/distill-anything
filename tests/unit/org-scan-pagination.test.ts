import { afterEach, describe, expect, test } from "bun:test";
import {
  fetchOrgRepos,
  formatOrgScanTable,
  scanOrganization,
  type OrgScanOptions,
} from "../../src/stages/org-scan/scanner";
import { OrgScanReportSchema } from "../../src/schemas/org-scan";

function repoJson(name: string, language: string): Record<string, unknown> {
  return {
    name,
    full_name: `acme/${name}`,
    html_url: `https://github.com/acme/${name}`,
    clone_url: `https://github.com/acme/${name}.git`,
    language,
    stargazers_count: 10,
    fork: false,
    archived: false,
    size: 100,
  };
}

function fullPage(language: string, prefix: string): Record<string, unknown>[] {
  return Array.from({ length: 100 }, (_, i) => repoJson(`${prefix}-${i}`, language));
}

const originalFetch = globalThis.fetch;

function stubFetch(pages: Map<number, Record<string, unknown>[]>): { requested: number[] } {
  const requested: number[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    requested.push(page);
    const items = pages.get(page) ?? [];
    const headers = new Headers();
    if (pages.has(page + 1)) headers.set("link", `<https://api.github.com/orgs/acme/repos?page=${page + 1}>; rel="next"`);
    return new Response(JSON.stringify(items), { status: 200, headers });
  }) as typeof fetch;
  return { requested };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const baseOptions: OrgScanOptions = {
  org: "acme",
  limit: 10,
  lang: "TypeScript",
  minStars: 0,
  includeForks: true,
  includeArchived: true,
  concurrency: 1,
};

describe("scan-org pagination discovery status", () => {
  test("marks discovery partial when the page ceiling is hit before the limit is met", async () => {
    // Five full pages of non-matching repos; a sixth page holds matches that must never be fetched.
    const pages = new Map<number, Record<string, unknown>[]>([
      [1, fullPage("Rust", "p1")],
      [2, fullPage("Rust", "p2")],
      [3, fullPage("Rust", "p3")],
      [4, fullPage("Rust", "p4")],
      [5, fullPage("Rust", "p5")],
      [6, fullPage("TypeScript", "p6")],
    ]);
    const { requested } = stubFetch(pages);

    const { candidates, discovery } = await fetchOrgRepos("acme", baseOptions, null);

    expect(requested).toEqual([1, 2, 3, 4, 5]);
    expect(candidates).toHaveLength(0);
    expect(discovery.complete).toBe(false);
    expect(discovery.terminationReason).toBe("page_ceiling");
    expect(discovery.hasNextPage).toBe(true);
    expect(discovery.pagesFetched).toBe(5);
  });

  test("marks discovery exhausted when the API returns a short final page", async () => {
    const pages = new Map<number, Record<string, unknown>[]>([
      [1, fullPage("Rust", "p1")],
      [2, Array.from({ length: 37 }, (_, i) => repoJson(`p2-${i}`, "Rust"))],
    ]);
    const { requested } = stubFetch(pages);

    const { candidates, discovery } = await fetchOrgRepos("acme", baseOptions, null);

    expect(requested).toEqual([1, 2]);
    expect(candidates).toHaveLength(0);
    expect(discovery.complete).toBe(true);
    expect(discovery.terminationReason).toBe("exhausted");
    expect(discovery.hasNextPage).toBe(false);
    expect(discovery.pagesFetched).toBe(2);
  });

  test("treats a full final page without a next link as exhausted", async () => {
    const { requested } = stubFetch(new Map(
      Array.from({ length: 5 }, (_, i) => [i + 1, fullPage("Rust", `p${i + 1}`)] as const),
    ));
    const { discovery } = await fetchOrgRepos("acme", baseOptions, null);
    expect(requested).toEqual([1, 2, 3, 4, 5]);
    expect(discovery).toEqual({ complete: true, terminationReason: "exhausted", pagesFetched: 5, hasNextPage: false });
  });

  test("marks discovery limit_reached when enough matching repos are found", async () => {
    const pages = new Map<number, Record<string, unknown>[]>([[1, fullPage("TypeScript", "p1")], [2, fullPage("Rust", "p2")]]);
    const { requested } = stubFetch(pages);

    const { candidates, discovery } = await fetchOrgRepos("acme", baseOptions, null);

    expect(requested).toEqual([1]);
    expect(candidates).toHaveLength(10);
    expect(discovery.complete).toBe(true);
    expect(discovery.terminationReason).toBe("limit_reached");
    expect(discovery.hasNextPage).toBe(true);
    expect(discovery.pagesFetched).toBe(1);
  });

  test("report and human output expose incomplete discovery with an explanatory warning", async () => {
    const pages = new Map<number, Record<string, unknown>[]>([
      [1, fullPage("Rust", "p1")],
      [2, fullPage("Rust", "p2")],
      [3, fullPage("Rust", "p3")],
      [4, fullPage("Rust", "p4")],
      [5, fullPage("Rust", "p5")],
      [6, fullPage("TypeScript", "p6")],
    ]);
    stubFetch(pages);

    const warnings: string[] = [];
    const report = await scanOrganization({
      ...baseOptions,
      onWarn: (msg) => warnings.push(msg),
    });

    expect(report.discovery.complete).toBe(false);
    expect(report.discovery.terminationReason).toBe("page_ceiling");
    expect(OrgScanReportSchema.safeParse(report).success).toBe(true);
    expect(warnings.some((w) => /incomplete/i.test(w))).toBe(true);
    expect(formatOrgScanTable(report)).toMatch(/incomplete/i);
  });
});
