import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfigRecovery } from "../../src/cli/setup";
import { loadConfig, saveConfig, type DistillConfig } from "../../src/core/config";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "distill-config-recovery-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const validConfig: DistillConfig = {
  provider: "codex",
  model: "gpt-5.4",
  reasoningEffort: "high",
  updatedAt: "2026-11-27T00:00:00.000Z",
};

function scriptedAsk(answer: string): { ask: (q: string) => Promise<string>; questions: string[] } {
  const questions: string[] = [];
  return {
    questions,
    ask: (q: string) => {
      questions.push(q);
      return Promise.resolve(answer);
    },
  };
}

function recordingWarn(): { warn: (m: string) => void; messages: string[] } {
  const messages: string[] = [];
  return {
    messages,
    warn: (m: string) => {
      messages.push(m);
    },
  };
}

describe("config command recovery from malformed saved configuration", () => {
  it("proceeds with no existing config when the file is missing, without prompting", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const { ask, questions } = scriptedAsk("y");
    const { warn, messages } = recordingWarn();

    const result = await resolveConfigRecovery({ ask, warn, configPath });

    expect(result).toEqual({ action: "proceed", existing: null });
    expect(questions).toHaveLength(0);
    expect(messages).toHaveLength(0);
  });

  it("loads valid saved preferences without prompting", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    saveConfig(validConfig, configPath);
    const { ask, questions } = scriptedAsk("y");
    const { warn, messages } = recordingWarn();

    const result = await resolveConfigRecovery({ ask, warn, configPath });

    expect(result).toEqual({ action: "proceed", existing: validConfig });
    expect(questions).toHaveLength(0);
    expect(messages).toHaveLength(0);
  });

  it("preserves the original file untouched when repair of malformed JSON is declined", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const malformed = "{ this is not json";
    writeFileSync(configPath, malformed, "utf8");
    const { ask, questions } = scriptedAsk("n");
    const { warn, messages } = recordingWarn();

    const result = await resolveConfigRecovery({ ask, warn, configPath });

    expect(result).toEqual({ action: "abort" });
    expect(questions).toHaveLength(1);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(configPath);
    expect(readFileSync(configPath, "utf8")).toBe(malformed);
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("treats an empty answer as decline (safe default) and preserves the original", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const malformed = "not json at all";
    writeFileSync(configPath, malformed, "utf8");
    const { ask } = scriptedAsk("");
    const { warn } = recordingWarn();

    const result = await resolveConfigRecovery({ ask, warn, configPath });

    expect(result).toEqual({ action: "abort" });
    expect(readFileSync(configPath, "utf8")).toBe(malformed);
    expect(existsSync(`${configPath}.bak`)).toBe(false);
  });

  it("backs up malformed JSON and proceeds fresh when repair is confirmed", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const malformed = "{ broken";
    writeFileSync(configPath, malformed, "utf8");
    const { ask } = scriptedAsk("y");
    const { warn, messages } = recordingWarn();

    const result = await resolveConfigRecovery({ ask, warn, configPath });

    expect(messages).toHaveLength(1);
    expect(result.action).toBe("proceed");
    if (result.action !== "proceed") throw new Error("expected proceed");
    expect(result.existing).toBeNull();
    expect(result.backupPath).toBe(`${configPath}.bak`);
    // Original preserved in the backup; config path cleared for the fresh write.
    expect(readFileSync(`${configPath}.bak`, "utf8")).toBe(malformed);
    expect(existsSync(configPath)).toBe(false);

    // A new validated config is written only after the confirmed repair.
    saveConfig(validConfig, configPath);
    expect(loadConfig(configPath)).toEqual(validConfig);
  });

  it("prompts for repair on schema-invalid config and backs it up on confirmation", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const schemaInvalid = JSON.stringify({
      provider: "codex",
      model: "gpt-5.4",
      reasoningEffort: "turbo",
      updatedAt: "2026-11-27T00:00:00.000Z",
    });
    writeFileSync(configPath, schemaInvalid, "utf8");
    const { ask, questions } = scriptedAsk("yes");
    const { warn, messages } = recordingWarn();

    const result = await resolveConfigRecovery({ ask, warn, configPath });

    expect(questions).toHaveLength(1);
    expect(messages).toHaveLength(1);
    expect(result.action).toBe("proceed");
    if (result.action !== "proceed") throw new Error("expected proceed");
    expect(result.existing).toBeNull();
    expect(readFileSync(`${configPath}.bak`, "utf8")).toBe(schemaInvalid);
  });

  it("preserves a schema-invalid config when repair is declined", async () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    const schemaInvalid = JSON.stringify({ provider: "other", model: "x" });
    writeFileSync(configPath, schemaInvalid, "utf8");
    const { ask } = scriptedAsk("n");
    const { warn } = recordingWarn();

    const result = await resolveConfigRecovery({ ask, warn, configPath });

    expect(result).toEqual({ action: "abort" });
    expect(readFileSync(configPath, "utf8")).toBe(schemaInvalid);
    expect(existsSync(`${configPath}.bak`)).toBe(false);
  });
});
