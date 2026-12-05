import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { EMBEDDED_PROMPTS } from "./embedded-assets";

function resolvePromptPath(filename: string): string | null {
  const candidates = [
    resolve(import.meta.dir, "../../prompts", filename),
    resolve(dirname(process.execPath), "prompts", filename),
    resolve(process.cwd(), "prompts", filename),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function loadPromptTemplate(filename: string): string {
  const path = resolvePromptPath(filename);
  if (path) return readFileSync(path, "utf8");
  // Standalone binaries carry the templates embedded (see embedded-assets.ts).
  const embedded = EMBEDDED_PROMPTS[filename];
  if (embedded !== undefined) return embedded;
  throw new Error(`Prompt template not found: ${filename}`);
}

/**
 * Simple template renderer supporting `{{key}}` and `{{#if key}}...{{/if}}` blocks.
 */
export function renderTemplate(template: string, vars: Record<string, string | undefined>): string {
  let out = template.replace(/\{\{#if (\w+)\}\}([\s\S]*?)\{\{\/if\}\}/g, (_m, key: string, body: string) => {
    const val = vars[key];
    return val && val.trim().length > 0 ? body : "";
  });

  out = out.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => vars[key] ?? "");
  return out;
}
