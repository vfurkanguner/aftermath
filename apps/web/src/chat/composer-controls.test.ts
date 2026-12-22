import { CLAUDE_MODELS, type AgentInfo } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { groupModels, modelChipLabel, modelLabelOf, shownEffort } from "./composer-controls";

const claude: AgentInfo = { id: "claude", label: "Claude", models: CLAUDE_MODELS, scripted: false };

describe("the agent and model pill's menu", () => {
  it("lists the pinned models, then those that follow the newest version", () => {
    const { pinned, latest } = groupModels(CLAUDE_MODELS);
    expect(pinned.map((m) => m.label)).toEqual(["Default", "Fable 5.2", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]);
    expect(latest.map((m) => m.label)).toEqual(["Opus (latest)", "Sonnet (latest)", "Haiku (latest)"]);
  });

  it("labels a model by the agent's list, and an id it no longer lists by the id", () => {
    expect(modelLabelOf(claude, "claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabelOf(claude, "claude-old-1")).toBe("claude-old-1");
    expect(modelLabelOf(undefined, "default")).toBe("default");
  });
});

describe("AFT-642: the model chip", () => {
  it("names provider, model and effort for assistive tech", () => {
    expect(modelChipLabel("Claude", "Opus 5.5", "high")).toBe("Model: Claude Opus 5.5, effort High");
    expect(modelChipLabel("Codex", "GPT-5.5", "xhigh")).toBe("Model: Codex GPT-5.5, effort Extra high");
    expect(modelChipLabel("Claude", "Haiku 5.5", null)).toBe("Model: Claude Haiku 5.5");
  });

  it("shows the picked effort when the model takes it, else the model's default, else none", () => {
    const opus = CLAUDE_MODELS.find((m) => m.id === "claude-opus-5-5");
    const haiku = CLAUDE_MODELS.find((m) => m.id === "claude-haiku-5-5");
    expect(shownEffort(opus, "low")).toBe("low");
    expect(shownEffort(opus, undefined)).toBe("high");
    expect(shownEffort(opus, "bogus")).toBe("high");
    expect(shownEffort(haiku, "low")).toBeNull();
  });
});
