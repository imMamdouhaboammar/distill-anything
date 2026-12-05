/**
 * Extracts the body of a `## <heading>` section from Markdown, stopping at the
 * next `## ` heading or the absolute end of input. Returns "" when absent.
 */
export function extractMarkdownSection(md: string, heading: string): string {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // (?![\s\S]) is the absolute end-of-input anchor; \Z is a literal "Z" in JS regex.
  const re = new RegExp(`^## ${escaped}\\s*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m");
  return md.match(re)?.[1]?.trim() ?? "";
}
