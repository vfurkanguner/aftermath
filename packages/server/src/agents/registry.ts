import { makeClaudeAdapter, replaySdkFrames } from "@aftermath/agent-claude";
import { makeScriptedAdapter } from "@aftermath/agent-scripted";
import type { AgentAdapter, AgentId, AgentInfo } from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { agentChildHooks } from "./agent-pids.js";

/** The one seam that maps an agent id to its adapter (phase 7 adds Codex here). */
export class AgentRegistry extends Context.Service<
  AgentRegistry,
  {
    readonly get: (id: AgentId) => AgentAdapter;
    readonly list: () => ReadonlyArray<AgentInfo>;
  }
>()("aftermath/AgentRegistry") {}

/** Scripted (fixture replay) when `scriptedAgentDir` is set, the Agent SDK otherwise. */
export const agentRegistryLayer = (scriptedAgentDir: string | undefined) =>
  Layer.effect(
    AgentRegistry,
    Effect.sync(() => {
      const claude =
        scriptedAgentDir === undefined
          ? // Every `claude` child goes into `<dataDir>/agent-pids` (opened and swept at boot).
            makeClaudeAdapter(agentChildHooks)
          : // E2E only: `sdkFrames` fixtures replay raw SDK messages through the Claude mapping.
            makeScriptedAdapter(scriptedAgentDir, { sdkReplay: replaySdkFrames });
      console.error(`[server] agent claude: ${scriptedAgentDir === undefined ? "sdk" : "scripted"}`);
      const adapters: Record<AgentId, AgentAdapter> = { claude };
      return AgentRegistry.of({
        get: (id) => adapters[id],
        list: () => Object.values(adapters).map((adapter) => adapter.info),
      });
    }),
  );
