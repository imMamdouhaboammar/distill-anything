import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import fg from "fast-glob";
import ignore from "ignore";
import { listWorktreeChanges, withoutGeneratedOutput } from "../core/git-worktree";
import { isRemoteSource, repositorySourceKey } from "../core/repo-identity";
import type { MaturityClassification, RepoProfile } from "../schemas/repo-profile";

export interface DiscoveredFile {
  relPath: string;
  absPath: string;
  language: string;
  isTest: boolean;
  loc: number;
  content: string;
}

export interface IngestResult {
  repoRoot: string;
  analysisRoot: string;
  profile: RepoProfile;
  files: DiscoveredFile[];
  isGitRepo: boolean;
  /** Effective metadata history depth after deepening (remote clones only). */
  gitHistoryDepth?: number | undefined;
  cleanup: () => void;
}

/** Bound for metadata-only history deepening after a shallow clone. */
export const METADATA_DEPTH_BOUND = 5000;

/**
 * Deepens a shallow clone's commit metadata (subjects, trees, touched
 * paths) up to `bound` commits while keeping blob fetching lazy via the
 * clone's blob:none filter. Non-shallow repos are left untouched. Fetch
 * failures degrade to the current depth instead of failing ingest.
 */
export async function deepenGitHistory(
  repoRoot: string,
  bound: number,
): Promise<{ depth: number; deepened: boolean }> {
  const countCommits = async (): Promise<number> => {
    const res = await runGitAsync(["rev-list", "--count", "HEAD"], repoRoot);
    const parsed = Number.parseInt(res.stdout, 10);
    return res.ok && Number.isFinite(parsed) ? parsed : 0;
  };

  const shallow = await runGitAsync(["rev-parse", "--is-shallow-repository"], repoRoot);
  if (!shallow.ok || shallow.stdout !== "true") {
    return { depth: await countCommits(), deepened: false };
  }

  const current = await countCommits();
  if (current >= bound) {
    return { depth: current, deepened: false };
  }

  const remotes = await runGitAsync(["remote"], repoRoot);
  const remote = remotes.ok ? remotes.stdout.split("\n").map((r) => r.trim()).filter(Boolean)[0] : undefined;
  if (!remote) {
    return { depth: current, deepened: false };
  }

  const fetched = await runGitAsync(
    ["fetch", `--deepen=${bound - current}`, "--filter=blob:none", "--no-tags", remote],
    repoRoot,
  );
  if (!fetched.ok) {
    console.warn(`[ingest] history deepening failed, continuing at depth ${current}: ${fetched.stderr}`);
    return { depth: current, deepened: false };
  }

  return { depth: Math.min(bound, await countCommits()), deepened: true };
}

const IGNORED_DIRS = [
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  "__pycache__",
  ".venv",
  "vendor",
  "third_party",
];

const IGNORED_FILES = new Set([
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
]);

const BINARY_OR_BUNDLE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".wasm",
  ".pdf",
  ".onnx",
  ".safetensors",
  ".bin",
  ".map",
  ".zip",
  ".tar",
  ".gz",
]);

const MAX_FILE_BYTES = 250 * 1024;
const MAX_FILE_LINES = 3000;

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".h": "cpp",
  ".c": "cpp",
  ".cu": "cuda",
  ".cuh": "cuda",
  ".md": "markdown",
};

export function toKebabSlug(raw: string): string {
  const cleaned = raw
    .replace(/\.git$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "distilled-repo";
}

const DOCUMENTATION_EXTS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".rst",
  ".txt",
  ".adoc",
  ".asciidoc",
  ".org",
  ".tex",
]);

const DOCUMENTATION_BASENAMES = new Set([
  "readme",
  "license",
  "licence",
  "changelog",
  "contributing",
  "authors",
  "notice",
  "copying",
  "code_of_conduct",
]);

/** True for prose/documentation files (README, LICENSE, guides) that cannot serve as implementation evidence. */
export function isDocumentationFilePath(relPath: string): boolean {
  const base = basename(relPath.toLowerCase());
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot) : "";
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return DOCUMENTATION_EXTS.has(ext) || DOCUMENTATION_BASENAMES.has(stem);
}

export function isTestFilePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const base = basename(lower);
  if (
    lower.includes("/tests/") ||
    lower.includes("/__tests__/") ||
    lower.startsWith("__tests__/") ||
    lower.startsWith("tests/") ||
    lower.startsWith("test/") ||
    lower.includes("/test/")
  ) {
    return true;
  }
  return (
    /\.(test|spec)\.[a-z0-9]+$/.test(base) ||
    /_test\.go$/.test(base) ||
    /^test_.*\.py$/.test(base) ||
    /_test\.py$/.test(base) ||
    /_test\.rs$/.test(base)
  );
}

function isGeneratedStub(content: string): boolean {
  const firstFive = content.split("\n", 5).join("\n");
  return (
    firstFive.includes("DO NOT EDIT") ||
    firstFive.includes("@generated") ||
    firstFive.includes("Code generated by")
  );
}

async function runGitAsync(
  args: string[],
  cwd: string,
  onSpawn?: (proc: ReturnType<typeof Bun.spawn>) => void,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" },
  });
  onSpawn?.(proc);
  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return {
    ok: exitCode === 0,
    stdout: stdout.trim(),
    stderr: stderr.trim(),
  };
}

function checkStrictTyping(analysisRoot: string, repoRoot: string, primaryLanguage: string): boolean {
  if (["rust", "go", "cpp", "cuda"].includes(primaryLanguage)) return true;
  for (const dir of [analysisRoot, repoRoot]) {
    const tsconfig = join(dir, "tsconfig.json");
    if (existsSync(tsconfig)) {
      try {
        const raw = readFileSync(tsconfig, "utf8");
        if (/"strict"\s*:\s*true/.test(raw)) return true;
      } catch {
        // ignore unreadable tsconfig
      }
    }
    if (existsSync(join(dir, "mypy.ini")) || existsSync(join(dir, "pyrightconfig.json"))) {
      return true;
    }
  }
  return false;
}

export async function ingestRepository(options: {
  source: string;
  subpath: string;
  gitDepth: number;
  noGit: boolean;
  nameOverride?: string | undefined;
  outputRoot?: string | undefined;
}): Promise<IngestResult> {
  let repoRoot: string;
  let tempDir: string | null = null;
  let activeCloneProc: ReturnType<typeof Bun.spawn> | null = null;
  let gitHistoryDepth: number | undefined;

  const cleanupTemp = () => {
    if (activeCloneProc) {
      try {
        activeCloneProc.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
      activeCloneProc = null;
    }
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  };

  const onSignal = (sig: NodeJS.Signals) => {
    cleanupTemp();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };

  if (isRemoteSource(options.source)) {
    tempDir = mkdtempSync(join(tmpdir(), "distill-anything-"));
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    const clone = await runGitAsync(
      ["clone", "--depth", String(options.gitDepth), "--filter=blob:none", "--no-tags", options.source, tempDir],
      tmpdir(),
      (proc) => {
        activeCloneProc = proc;
      },
    );
    activeCloneProc = null;
    if (!clone.ok) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      cleanupTemp();
      throw new Error(`Failed to clone repository "${options.source}": ${clone.stderr}`);
    }
    repoRoot = tempDir;

    // Deepen commit metadata (blob:none keeps blobs lazy) so git mining
    // sees architectural history beyond the shallow window.
    const deepened = await deepenGitHistory(
      repoRoot,
      Math.max(options.gitDepth, METADATA_DEPTH_BOUND),
    );
    gitHistoryDepth = deepened.depth;
  } else {
    repoRoot = resolve(options.source);
    if (!existsSync(repoRoot) || !statSync(repoRoot).isDirectory()) {
      throw new Error(`Source directory does not exist: ${repoRoot}`);
    }
  }

  const cleanup = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanupTemp();
  };

  try {
    const analysisRoot = resolve(repoRoot, options.subpath);
    const normalizedRoot = repoRoot.endsWith(sep) ? repoRoot : `${repoRoot}${sep}`;
    if (analysisRoot !== repoRoot && !analysisRoot.startsWith(normalizedRoot)) {
      throw new Error(`Invalid --subpath "${options.subpath}": escapes repository root.`);
    }
    if (!existsSync(analysisRoot) || !statSync(analysisRoot).isDirectory()) {
      throw new Error(`Subpath does not exist inside repository: ${options.subpath}`);
    }

    const physicalRepo = realpathSync(repoRoot);
    const physicalAnalysis = realpathSync(analysisRoot);
    const physicalRepoPrefix = physicalRepo.endsWith(sep) ? physicalRepo : physicalRepo + sep;
    if (physicalAnalysis !== physicalRepo && !physicalAnalysis.startsWith(physicalRepoPrefix)) {
      throw new Error("The analysis subpath resolves outside the repository.");
    }
    const isGitRepo = !options.noGit && existsSync(join(repoRoot, ".git"));
    let commitSha: string | null = null;
    if (isGitRepo) {
      const head = await runGitAsync(["rev-parse", "HEAD"], repoRoot);
      if (head.ok && head.stdout) {
        commitSha = head.stdout;
      }
    }

    const ig = ignore();
    ig.add(IGNORED_DIRS.map((d) => `${d}/`));
    for (const ignoreFile of [join(repoRoot, ".gitignore"), join(analysisRoot, ".gitignore"), join(analysisRoot, ".distillignore")]) {
      if (existsSync(ignoreFile)) {
        ig.add(readFileSync(ignoreFile, "utf8"));
      }
    }

    const candidatePaths = await fg(["**/*"], {
      cwd: analysisRoot,
      onlyFiles: true,
      dot: true,
      followSymbolicLinks: false,
      ignore: IGNORED_DIRS.map((d) => `**/${d}/**`),
    });

    const files: DiscoveredFile[] = [];
    const skippedOversizedFiles: string[] = [];
    const langCounts = new Map<string, { fileCount: number; loc: number }>();
    let totalMarkers = 0;
    let totalCodeLoc = 0;
    let testFileCount = 0;
    let sourceFileCount = 0;
    let hasBenchmarks = false;
    let hasNotebooksOrExperiments = false;

    for (const relPath of candidatePaths) {
      if (ig.ignores(relPath)) continue;
      const base = basename(relPath);
      if (IGNORED_FILES.has(base)) continue;
      if (base.endsWith(".min.js") || base.endsWith(".bundle.js")) continue;

      const ext = extname(base).toLowerCase();
      if (BINARY_OR_BUNDLE_EXTS.has(ext)) continue;

      if (
        /(^|\/)(bench|benches|benchmarks)\//.test(relPath) ||
        /\.bench\.[a-z0-9]+$/.test(base)
      ) {
        hasBenchmarks = true;
      }
      if (/(^|\/)(notebooks|paper|experiments)\//.test(relPath) || ext === ".ipynb") {
        hasNotebooksOrExperiments = true;
      }

      const language = EXT_TO_LANG[ext];
      if (!language) continue;

      const absPath = join(analysisRoot, relPath);
      const stat = statSync(absPath);
      if (stat.size > MAX_FILE_BYTES) {
        skippedOversizedFiles.push(relPath);
        continue;
      }

      const content = readFileSync(absPath, "utf8");
      if (content.includes("\u0000")) continue;

      const lines = content.split("\n");
      if (lines.length > MAX_FILE_LINES) {
        skippedOversizedFiles.push(relPath);
        continue;
      }
      if (language !== "markdown" && isGeneratedStub(content)) continue;

      const isTest = language !== "markdown" && isTestFilePath(relPath);
      const loc = lines.length;

      files.push({ relPath, absPath, language, isTest, loc, content });

      if (language !== "markdown") {
        const entry = langCounts.get(language) ?? { fileCount: 0, loc: 0 };
        entry.fileCount += 1;
        entry.loc += loc;
        langCounts.set(language, entry);

        totalCodeLoc += loc;
        if (isTest) testFileCount += 1;
        else sourceFileCount += 1;

        const markerMatches = content.match(/\b(TODO|FIXME|HACK|XXX)\b/g);
        if (markerMatches) totalMarkers += markerMatches.length;
      }
    }

    const languages = Array.from(langCounts.entries())
      .map(([language, stats]) => ({
        language,
        fileCount: stats.fileCount,
        loc: stats.loc,
        sharePercent: totalCodeLoc > 0 ? Number(((stats.loc / totalCodeLoc) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.loc - a.loc);

    if (languages.length === 0) {
      languages.push({ language: "unknown", fileCount: files.length, loc: 0, sharePercent: 100 });
    }

    const primaryLanguage = languages[0]?.language ?? "unknown";
    const hasCiWorkflows =
      existsSync(join(repoRoot, ".github/workflows")) ||
      existsSync(join(repoRoot, ".gitlab-ci.yml")) ||
      existsSync(join(repoRoot, "Makefile"));
    const hasStrictTyping = checkStrictTyping(analysisRoot, repoRoot, primaryLanguage);
    const testToSourceRatio =
      sourceFileCount > 0 ? Number((testFileCount / sourceFileCount).toFixed(2)) : 0;
    const experimentalMarkersPerKloc =
      totalCodeLoc > 0 ? Number(((totalMarkers / totalCodeLoc) * 1000).toFixed(2)) : 0;

    let classification: MaturityClassification = "hybrid";
    if (hasCiWorkflows && testFileCount > 0 && experimentalMarkersPerKloc < 8 && !hasNotebooksOrExperiments) {
      classification = "production";
    } else if (hasNotebooksOrExperiments || (!hasCiWorkflows && testFileCount === 0)) {
      classification = "research_prototype";
    }

    const derivedName = isRemoteSource(options.source)
      ? basename(options.source).replace(/\.git$/, "")
      : basename(repoRoot);
    const skillSlug = options.nameOverride ?? toKebabSlug(derivedName);

    const sourceKey = repositorySourceKey(options.source, repoRoot);
    const changes = isGitRepo ? withoutGeneratedOutput(
      listWorktreeChanges(repoRoot, analysisRoot), analysisRoot,
      options.outputRoot ? resolve(options.outputRoot, skillSlug) : undefined,
    ) : undefined;
    const collectedPaths = new Set(files.map((file) => file.relPath));
    const dirtyFiles = changes?.filter((path) => collectedPaths.has(path));
    const profile: RepoProfile = {
      source: options.source,
      ...(sourceKey ? { sourceKey } : {}),
      repoName: derivedName,
      skillSlug,
      commitSha,
      worktreeStatus: changes === undefined ? "unknown" : changes.length > 0 ? "dirty" : "clean",
      ...(changes === undefined ? {} : { worktreeDirty: changes.length > 0, dirtyFiles: dirtyFiles ?? [] }),
      subpath: relative(repoRoot, analysisRoot) || ".",
      analyzedAt: new Date().toISOString(),
      primaryLanguage,
      languages,
      totalFilesScanned: files.length,
      skippedOversizedFiles,
      maturity: {
        classification,
        hasCiWorkflows,
        hasBenchmarks,
        hasStrictTyping,
        testToSourceRatio,
        experimentalMarkersPerKloc,
      },
    };

    return {
      repoRoot,
      analysisRoot,
      profile,
      files,
      isGitRepo,
      ...(gitHistoryDepth !== undefined ? { gitHistoryDepth } : {}),
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
