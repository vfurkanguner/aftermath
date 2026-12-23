import { type Account, CLAUDE_MODELS, MUSE_MODELS, type AgentInfo } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { agentAvailability, groupModels, modelChipLabel, modelLabelOf, searchModels, shownEffort } from "./composer-controls";

const claude: AgentInfo = { id: "claude", label: "Claude", models: CLAUDE_MODELS, scripted: false };

describe("the agent and model pill's menu", () => {
  it("lists the pinned models, then those that follow the newest version", () => {
    const { pinned, latest } = groupModels(CLAUDE_MODELS);
    expect(pinned.map((m) => m.label)).toEqual(["Default", "Fable 5.2", "Opus 5.6", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]);
    expect(latest.map((m) => m.label)).toEqual(["Opus (latest)", "Sonnet (latest)", "Haiku (latest)"]);
  });

  it("labels a model by the agent's list, and an id it no longer lists by the id", () => {
    expect(modelLabelOf(claude, "claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabelOf(claude, "claude-old-1")).toBe("claude-old-1");
    expect(modelLabelOf(undefined, "default")).toBe("default");
  });
});

describe("AFT-650: the two-step model menu", () => {
  const muse: AgentInfo = { id: "muse", label: "Muse", models: MUSE_MODELS, scripted: false };
  const codex: AgentInfo = { id: "codex", label: "Codex", models: [{ id: "default", label: "Default" }], scripted: false };
  const account = (kind: Account["kind"], status: Account["status"]) => ({ kind, status });

  it("searching lists matching models of every provider, flat, best first", () => {
    const hits = searchModels([claude, codex, muse], "son");
    expect(hits.map((h) => `${h.agent.id}:${h.model.label}`)).toEqual(["claude:Sonnet 5.5", "claude:Sonnet (latest)"]);
    expect(searchModels([claude, codex, muse], "default").map((h) => h.agent.id)).toEqual(["claude", "codex", "muse"]);
    expect(searchModels([claude], "  ")).toEqual([]);
  });

  it("a provider is ready with a working account, signed out without one, not installed when missing", () => {
    expect(agentAvailability(codex, [account("codex", "ok")], [{ id: "codex", found: false, path: null }])).toEqual({ state: "ready" });
    expect(agentAvailability(codex, [account("codex", "unknown")], null)).toEqual({ state: "ready" });
    expect(agentAvailability(codex, [account("codex", "needs-login")], null).state).toBe("signed-out");
    expect(agentAvailability(codex, [account("claude", "ok")], null).state).toBe("signed-out");
    expect(agentAvailability(codex, [account("codex", "unknown")], [{ id: "codex", found: false, path: null }]).state).toBe("not-installed");
    // A scripted (E2E) agent needs no CLI and no login.
    expect(agentAvailability({ ...codex, scripted: true }, [], [{ id: "codex", found: false, path: null }])).toEqual({ state: "ready" });
    // Accounts not loaded yet: nothing is greyed out.
    expect(agentAvailability(codex, null, null)).toEqual({ state: "ready" });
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
