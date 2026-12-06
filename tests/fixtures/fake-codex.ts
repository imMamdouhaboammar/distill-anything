import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const input = JSON.parse(await new Response(Bun.stdin.stream()).text()) as {
  mode: "hang" | "success" | "error" | "retry" | "retry-hang";
  marker: string;
};
const outputIndex = process.argv.indexOf("-o");
const outputPath = process.argv[outputIndex + 1];
if (outputIndex < 0 || !outputPath) throw new Error("missing output path");

appendFileSync(input.marker, `${JSON.stringify({ pid: process.pid, outputPath, startedAt: Date.now() })}\n`);
const attempt = readFileSync(input.marker, "utf8").trim().split("\n").length;
if ((input.mode === "retry" || input.mode === "retry-hang") && attempt === 1) {
  process.stderr.write("rate limit\n");
  process.exit(19);
}
if (input.mode === "hang" || input.mode === "retry-hang") {
  process.stdout.write("partial output\n");
  process.stderr.write("partial error\n");
  await new Promise(() => {});
} else if (input.mode === "error") {
  process.stderr.write("fixture failure\n");
  process.exit(19);
} else {
  writeFileSync(outputPath, '{"answer":"ok"}');
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9, output_tokens: 4 } }));
}
