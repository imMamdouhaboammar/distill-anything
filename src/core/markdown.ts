/** Extracts a level-two section without interpreting headings inside fenced code. */
export function extractMarkdownSection(md: string, heading: string): string {
  const body: string[] = [];
  let collecting = false;
  let fence: string | undefined;
  for (const line of md.split(/\r?\n/)) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open?.[1] && (open[1][0] === "~" || !open[2]?.includes("`"))) {
        fence = open[1];
      } else if (line.startsWith("## ")) {
        if (collecting) break;
        collecting = line.trimEnd() === `## ${heading}`;
        continue;
      }
    }
    if (collecting) body.push(line);
  }
  return body.join("\n").trim();
}
