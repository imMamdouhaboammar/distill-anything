import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");

interface JsonRpcErrorBody {
  code: number;
  message: string;
}

interface JsonRpcReply {
  jsonrpc: string;
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorBody;
}

async function runServer(lines: string[]): Promise<JsonRpcReply[]> {
  const proc = Bun.spawn(["bun", "run", "bin/mcp-server.ts"], {
    cwd: REPO_ROOT,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(`${lines.join("\n")}\n`);
  await proc.stdin.end();
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  return stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as JsonRpcReply);
}

describe("MCP stdio JSON-RPC error classification", () => {
  test("malformed JSON yields -32700 Parse error with null id", async () => {
    const replies = await runServer(["{not json"]);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.id).toBeNull();
    expect(replies[0]?.error?.code).toBe(-32700);
  }, 30000);

  test("valid JSON with invalid request shape yields -32600 Invalid Request", async () => {
    const replies = await runServer(["{}"]);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.id).toBeNull();
    expect(replies[0]?.error?.code).toBe(-32600);
  }, 30000);

  test("invalid request echoes a determinable id with -32600", async () => {
    const replies = await runServer(['{"jsonrpc":"2.0","id":3}']);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.id).toBe(3);
    expect(replies[0]?.error?.code).toBe(-32600);
  }, 30000);

  test("valid ping preserves its response", async () => {
    const replies = await runServer(['{"jsonrpc":"2.0","id":7,"method":"ping"}']);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.id).toBe(7);
    expect(replies[0]?.error).toBeUndefined();
    expect(replies[0]?.result).toEqual({});
  }, 30000);
});
