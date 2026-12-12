import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { z } from "zod";

const MAX_BYTES = 1_000_000;
const slug = z.string().max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const fields = z.object({
  skill: slug,
  revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  pattern: slug,
  outcome: z.enum(["applied", "ignored"]),
}).strict();
const record = fields.extend({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict();

function telemetryPath(profileHome: string): string {
  return join(profileHome, ".distill-telemetry", "outcomes.jsonl");
}

function checkPrivateDirectory(path: string): void {
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 ||
      (process.getuid !== undefined && info.uid !== process.getuid())) {
    throw new Error("Telemetry directory must be owner-only and not a link.");
  }
}

function openPrivate(path: string, create: boolean): number {
  const flags = create ? constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY : constants.O_RDONLY;
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const info = fstatSync(fd);
  if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
      (process.getuid !== undefined && info.uid !== process.getuid())) {
    closeSync(fd);
    throw new Error("Telemetry file must be a private regular file.");
  }
  return fd;
}

export function recordLocalOutcome(input: unknown, profileHome = homedir()): void {
  const validated = fields.parse(input);
  const path = telemetryPath(profileHome);
  try { mkdirSync(dirname(path), { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  checkPrivateDirectory(dirname(path));
  const payload = JSON.stringify({ ...validated, day: new Date().toISOString().slice(0, 10) }) + "\n";
  const fd = openPrivate(path, true);
  try {
    if (fstatSync(fd).size + Buffer.byteLength(payload) > MAX_BYTES) {
      throw new Error("Telemetry limit reached; archive or remove the local log before recording more.");
    }
    writeSync(fd, payload);
  } finally { closeSync(fd); }
}

export function summarizeLocalOutcomes(profileHome = homedir()) {
  const path = telemetryPath(profileHome);
  let fd: number;
  try {
    checkPrivateDirectory(dirname(path));
    fd = openPrivate(path, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { aggregate: [], skipped: 0 };
    throw error;
  }
  try {
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size > MAX_BYTES) throw new Error("Telemetry log exceeds its read limit.");
    const entries = new Map<string, { skill: string; revision: string; pattern: string; applied: number; ignored: number }>();
    let skipped = 0;
    for (const line of buffer.subarray(0, size).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const { skill, revision, pattern, outcome } = record.parse(JSON.parse(line));
        const key = [skill, revision, pattern].join("/");
        const value = entries.get(key) ?? { skill, revision, pattern, applied: 0, ignored: 0 };
        value[outcome]++;
        entries.set(key, value);
      } catch { skipped++; }
    }
    return { aggregate: [...entries.values()].sort((a,b) =>
      (a.skill + a.revision + a.pattern).localeCompare(b.skill + b.revision + b.pattern)), skipped };
  } finally { closeSync(fd); }
}

/** Explicit local operator command. Nothing records during compilation, publication, or MCP calls. */
export function runLocalTelemetry(args: string[]): number {
  const [command, skill, revision, pattern, outcome] = args;
  if (command === "record" && args.length === 5) {
    recordLocalOutcome({ skill, revision, pattern, outcome });
    console.log("Recorded one local outcome.");
  } else if (command === "stats" && args.length === 1) {
    console.log(JSON.stringify({
      ...summarizeLocalOutcomes(),
      caveat: "Manual outcomes are not exposure, impact, or evidence to change novelty thresholds.",
    }, null, 2));
  } else if (command === undefined || command === "--help") {
    console.log("Usage: distill-anything telemetry stats | telemetry record <skill> <commit-sha> <pattern> <applied|ignored>");
  } else { throw new Error("Invalid telemetry arguments; see telemetry --help."); }
  return 0;
}
