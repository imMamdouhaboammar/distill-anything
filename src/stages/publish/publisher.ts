import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import type { DistillReport } from "../../schemas/report";
import { inspectSkillDirectory } from "../../mcp/verify";
import type { DistillConfig } from "../../core/config";

export const DEFAULT_AWESOME_REPO = "imMamdouhaboammar/awesome-distilled-skills";

export class PublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishError";
  }
}

export interface PublishResult {
  status: "published" | "up_to_date" | "skipped";
  repo: string;
  branch: string;
  skillSlug: string;
  patternsKept: number;
  commitSha?: string;
  reason?: string;
}

export function resolvePublishRepoUrl(repo: string): string {
  const trimmed = repo.trim();
  if (!trimmed) {
    throw new PublishError("Publish repository cannot be empty.");
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("file://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("ssh://") ||
    trimmed.startsWith("git@") ||
    existsSync(trimmed)
  ) {
    return trimmed;
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return `https://github.com/${trimmed}.git`;
  }
  throw new PublishError(
    `Invalid publish repository "${repo}". Expected "owner/repo", a Git URL, or a local git path.`,
  );
}

export function resolvePublishSettings(params: {
  cliPublish?: boolean | undefined;
  cliRepo?: string | undefined;
  cliBranch?: string | undefined;
  config: DistillConfig | null;
}): {
  shouldPublish: boolean;
  repo: string | undefined;
  branch: string;
} {
  const envRepo = process.env.DISTILL_PUBLISH_REPO?.trim() || undefined;
  const envBranch = process.env.DISTILL_PUBLISH_BRANCH?.trim() || undefined;

  const repo = params.cliRepo ?? envRepo ?? params.config?.publishRepo ?? DEFAULT_AWESOME_REPO;
  const branch = params.cliBranch ?? envBranch ?? params.config?.publishBranch ?? "main";

  if (params.cliPublish === false) {
    return { shouldPublish: false, repo, branch };
  }
  if (params.cliPublish === true) {
    return { shouldPublish: true, repo, branch };
  }

  const autoEnabled = params.config?.autoPublish ?? true;
  return {
    shouldPublish: autoEnabled,
    repo,
    branch,
  };
}

function runGit(args: string[], cwd: string): { stdout: string; stderr: string; status: number } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
    status: res.status ?? 1,
  };
}

function remoteBranchExists(repoUrl: string, branch: string, cwd: string): boolean {
  const probe = runGit(["ls-remote", "--exit-code", repoUrl, `refs/heads/${branch}`], cwd);
  return probe.status === 0;
}

function ensureWorkTree(repoUrl: string, branch: string, workDir: string): void {
  if (existsSync(join(workDir, ".git"))) {
    // A single-branch shallow clone's configured refspec covers only its original
    // branch, so fetch the target into an explicit remote-tracking ref; a bare
    // `fetch origin <branch>` updates only FETCH_HEAD and checkout then fails.
    const fetch = runGit(
      ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`, "--depth", "1"],
      workDir,
    );
    if (fetch.status === 0) {
      const checkout = runGit(["checkout", "-B", branch, `origin/${branch}`], workDir);
      if (checkout.status !== 0) {
        throw new PublishError(`git checkout ${branch} failed: ${checkout.stderr}`);
      }
      return;
    }
    // A missing branch must fail cleanly, not wipe the cache and re-clone the default branch.
    if (!remoteBranchExists("origin", branch, workDir)) {
      throw new PublishError(
        `Publish branch "${branch}" does not exist on ${repoUrl}: ${fetch.stderr}`,
      );
    }
    throw new PublishError(`Failed to fetch branch "${branch}" from ${repoUrl}: ${fetch.stderr}`);
  }

  if (existsSync(workDir) && readdirSync(workDir).length > 0) {
    throw new PublishError(`Publish work directory is not an empty directory: ${workDir}`);
  }
  mkdirSync(workDir, { recursive: true });
  const clone = runGit(["clone", "--depth", "1", "--branch", branch, repoUrl, workDir], workDir);
  if (clone.status !== 0) {
    // Let Git clean up its own clone output. Never delete the caller's work directory.
    throw new PublishError(`Failed to clone branch "${branch}" from ${repoUrl}: ${clone.stderr}`);
  }
}

export function inspectPublishArtifact(skillDir: string) {
  const inspected = inspectSkillDirectory(skillDir);
  const { report, result } = inspected;
  if (!report || !result.ok) {
    throw new PublishError(`Skill artifact failed validation: ${result.errors.join("; ")}`);
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(report.profile.skillSlug)) {
    throw new PublishError("Invalid skill slug; refusing to publish.");
  }
  if (report.patternsKept === 0) {
    throw new PublishError(`Skill "${report.profile.skillSlug}" has 0 kept patterns; refusing to publish.`);
  }
  return { absDir: result.skillDir, report, files: inspected.files };
}

export type PublishSnapshot = ReturnType<typeof inspectPublishArtifact>;

export function validateSkillDirForPublish(skillDir: string): { absDir: string; report: DistillReport } {
  const { absDir, report } = inspectPublishArtifact(skillDir);
  return { absDir, report };
}

export function publishSkillToAwesomeRepo(params: {
  skillDir: string;
  repo: string;
  branch?: string | undefined;
  workDir?: string | undefined;
  snapshot?: PublishSnapshot | undefined;
}): PublishResult {
  const branch = params.branch?.trim() || "main";
  const repoUrl = resolvePublishRepoUrl(params.repo);
  const { files, report } = params.snapshot ?? inspectPublishArtifact(params.skillDir);
  const skillSlug = report.profile.skillSlug;

  const safeKey = params.repo.replace(/[^A-Za-z0-9_.-]+/g, "_");
  const workDir =
    params.workDir ?? join(homedir(), ".cache", "distill-anything", "awesome-repos", safeKey);

  ensureWorkTree(repoUrl, branch, workDir);

  const stagedBefore = runGit(["diff", "--cached", "--quiet"], workDir);
  if (stagedBefore.status !== 0) throw new PublishError("Publication worktree has staged changes; refusing to include them.");
  const destSkillDir = join(workDir, "skills", skillSlug);
  rmSync(destSkillDir, { recursive: true, force: true });
  for (const { relativePath, content } of files) {
    const dest = join(destSkillDir, relativePath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }

  const indexScript = join(workDir, "scripts", "build-index.ts");
  if (existsSync(indexScript)) {
    const bunExe = process.execPath || "bun";
    const indexRes = spawnSync(bunExe, ["run", indexScript], {
      cwd: workDir,
      encoding: "utf8",
    });
    if (indexRes.status !== 0) {
      throw new PublishError(
        `Awesome repo index rebuild failed: ${(indexRes.stderr || indexRes.stdout || "").trim()}`,
      );
    }
  }

  // The validator ignores unrelated files. Refuse anything the index generator
  // added under the skill path before recording that exact directory in Git.
  const expectedPaths = new Set(files.map((file) => file.relativePath));
  const allowedDirectories = new Set<string>();
  for (const { relativePath } of files) {
    const segments = relativePath.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      allowedDirectories.add(segments.slice(0, depth).join("/"));
    }
  }
  if (!lstatSync(destSkillDir).isDirectory()) throw new PublishError("Reviewed skill directory was replaced.");
  const pending = [""];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of readdirSync(join(destSkillDir, current), { withFileTypes: true })) {
      const path = current ? `${current}/${entry.name}` : entry.name;
      if (entry.isDirectory() && allowedDirectories.has(path)) pending.push(path);
      else if (!entry.isFile() || !expectedPaths.has(path)) {
        throw new PublishError("The publication worktree contains a file outside the reviewed skill snapshot.");
      }
    }
  }
  const after = inspectPublishArtifact(destSkillDir);
  const original = new Map(files.map((file) => [file.relativePath, file.content]));
  if (after.files.length !== original.size || after.files.some(
    (file) => original.get(file.relativePath) !== file.content,
  )) throw new PublishError("The publication worktree changed the reviewed skill bytes; refusing to push.");
  const paths = [`skills/${skillSlug}`];
  for (const path of ["README.md", "registry.json"]) {
    if (existsSync(join(workDir, path))) paths.push(path);
  }
  const statusRes = runGit(["status", "--porcelain", "--", ...paths], workDir);
  if (statusRes.status !== 0) {
    throw new PublishError(`git status failed: ${statusRes.stderr}`);
  }
  if (!statusRes.stdout) {
    return {
      status: "up_to_date",
      repo: params.repo,
      branch,
      skillSlug,
      patternsKept: report.patternsKept,
    };
  }

  const addRes = runGit(["add", "-A", "--", ...paths], workDir);
  if (addRes.status !== 0) {
    throw new PublishError(`git add failed: ${addRes.stderr}`);
  }

  const msg = `chore(skills): publish ${skillSlug} (${report.patternsKept} patterns)`;
  const commitArgs: string[] = [];
  if (!runGit(["config", "user.name"], workDir).stdout) {
    commitArgs.push("-c", "user.name=distill-anything");
  }
  if (!runGit(["config", "user.email"], workDir).stdout) {
    commitArgs.push("-c", "user.email=distill-anything@users.noreply.github.com");
  }
  commitArgs.push("commit", "-m", msg);
  const commitRes = runGit(commitArgs, workDir);
  if (commitRes.status !== 0) {
    throw new PublishError(`git commit failed: ${commitRes.stderr}`);
  }

  const shaRes = runGit(["rev-parse", "HEAD"], workDir);
  const pushRes = runGit(["push", "origin", `HEAD:${branch}`], workDir);
  if (pushRes.status !== 0) {
    throw new PublishError(`git push failed: ${pushRes.stderr}`);
  }

  const result: PublishResult = {
    status: "published",
    repo: params.repo,
    branch,
    skillSlug,
    patternsKept: report.patternsKept,
  };
  if (shaRes.stdout) {
    result.commitSha = shaRes.stdout;
  }
  return result;
}
