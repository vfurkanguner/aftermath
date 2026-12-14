import { CLAUDE_MODELS, type AgentInfo } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { groupModels, modelLabelOf } from "./composer-controls";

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
