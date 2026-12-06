import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, normalize, sep } from "node:path";

export function isRemoteSource(source: string): boolean {
  return /^(https?:\/\/|git@|ssh:\/\/)/.test(source);
}

/** A persisted comparison key. Local absolute paths and remote credentials are not copied into it. */
export function repositorySourceKey(source: string, actualLocalRoot?: string): string | undefined {
  if (isRemoteSource(source)) {
    let canonical = source;
    try {
      const url = new URL(source);
      const repo = /^\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(url.pathname);
      if (url.origin === "https://github.com" && !url.search && !url.hash && repo?.[1] && repo[2]) {
        canonical = `https://github.com/${repo[1]}/${repo[2].replace(/\.git$/, "")}`.toLowerCase();
      }
    } catch {
      // Keep the exact identity for SCP-like Git paths or noncanonical URLs.
    }
    return createHash("sha256").update("remote\0" + canonical).digest("hex");
  }
  // Old relative paths were stored without their original working directory.
  if (!actualLocalRoot && !isAbsolute(source)) return;
  try {
    return createHash("sha256").update("local\0" + realpathSync(actualLocalRoot ?? source)).digest("hex");
  } catch {
    return undefined;
  }
}

export function repositoryScope(scope: string): string | undefined {
  if (isAbsolute(scope)) return;
  const normalized = normalize(scope || ".").split(sep).filter(Boolean).join(sep) || ".";
  if (normalized === ".." || normalized.startsWith(".." + sep)) return;
  return normalized;
}
