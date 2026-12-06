import { afterEach, describe, expect, it } from "bun:test";
import {
  getModelEffortSupport,
  parseEffortForModel,
  resolveDefaultEffortForModel,
  resolveNonTtyDefaults,
} from "../../src/cli/setup";
import type { CodexModelInfo } from "../../src/core/codex-discovery";

// Discovery metadata for a model that supports only medium and high.
const limitedModel: CodexModelInfo = {
  slug: "limited-model",
  displayName: "Limited",
  priority: 1,
  supportedReasoningLevels: ["medium", "high"],
};

// Model whose discovery metadata carries no capability information.
const unknownModel: CodexModelInfo = {
  slug: "unknown-model",
  displayName: "Unknown",
  priority: 2,
  supportedReasoningLevels: [],
};

const ENV_KEYS = ["DISTILL_MODEL", "DISTILL_REASONING"] as const;
const savedEnv = new Map<string, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("getModelEffortSupport", () => {
  it("reports known capabilities filtered to the global effort order", () => {
    const support = getModelEffortSupport("limited-model", [limitedModel]);
    expect(support.known).toBe(true);
    expect(support.efforts).toEqual(["medium", "high"]);
  });

  it("distinguishes unknown capability metadata from known support", () => {
    const missing = getModelEffortSupport("not-discovered", [limitedModel]);
    expect(missing.known).toBe(false);
    expect(missing.efforts).toContain("low");

    const empty = getModelEffortSupport("unknown-model", [unknownModel]);
    expect(empty.known).toBe(false);
    expect(empty.efforts).toContain("low");
  });
});

describe("parseEffortForModel", () => {
  it("accepts a text effort the model supports", () => {
    expect(parseEffortForModel("high", "limited-model", [limitedModel])).toBe("high");
  });

  it("rejects a globally valid effort the selected model excludes", () => {
    expect(parseEffortForModel("low", "limited-model", [limitedModel])).toBeUndefined();
    expect(parseEffortForModel("ultra", "limited-model", [limitedModel])).toBeUndefined();
  });

  it("rejects text that is not a valid effort at all", () => {
    expect(parseEffortForModel("bogus", "limited-model", [limitedModel])).toBeUndefined();
  });

  it("accepts any valid effort when capabilities are unknown", () => {
    expect(parseEffortForModel("low", "unknown-model", [unknownModel])).toBe("low");
    expect(parseEffortForModel("low", "not-discovered", [limitedModel])).toBe("low");
  });
});

describe("resolveDefaultEffortForModel", () => {
  it("keeps the preferred effort when the model supports it", () => {
    expect(resolveDefaultEffortForModel("high", "limited-model", [limitedModel])).toBe("high");
  });

  it("falls back to a supported effort when the preferred one is excluded", () => {
    const resolved = resolveDefaultEffortForModel("low", "limited-model", [limitedModel]);
    expect(limitedModel.supportedReasoningLevels).toContain(resolved);
  });

  it("keeps the preferred effort when capabilities are unknown", () => {
    expect(resolveDefaultEffortForModel("low", "unknown-model", [unknownModel])).toBe("low");
  });
});

describe("resolveNonTtyDefaults with discovered capabilities", () => {
  it("honors discovered support for the judge default", () => {
    const defaults = resolveNonTtyDefaults({
      flagshipModel: "limited-model",
      availableModels: [limitedModel],
    });
    expect(defaults.model).toBe("limited-model");
    expect(limitedModel.supportedReasoningLevels).toContain(defaults.reasoningEffort);
    expect(limitedModel.supportedReasoningLevels).toContain(defaults.judgeReasoningEffort);
  });

  it("does not save an unsupported env-provided effort", () => {
    process.env.DISTILL_REASONING = "low";
    const defaults = resolveNonTtyDefaults({
      flagshipModel: "limited-model",
      availableModels: [limitedModel],
    });
    expect(limitedModel.supportedReasoningLevels).toContain(defaults.reasoningEffort);
  });

  it("keeps the env-provided effort when the model supports it", () => {
    process.env.DISTILL_REASONING = "high";
    const defaults = resolveNonTtyDefaults({
      flagshipModel: "limited-model",
      availableModels: [limitedModel],
    });
    expect(defaults.reasoningEffort).toBe("high");
  });
});
