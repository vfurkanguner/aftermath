import { DEFAULT_MODEL_ID, newChatMode } from "@aftermath/contracts";
import { useCallback } from "react";
import { useAppSettings } from "@/data/accounts";
import { newChatAgentOf, startThread, useAgents, useNewChatAgent } from "@/data/store";
import { openThread } from "@/dock/dock-store";

/**
 * The Git page's "Let Claude …" buttons: a new thread in the project's checkout, with Claude (or
 * the owner's own default agent when Claude is not set up), opened at once. Null when no agent is
 * there to ask. Resolves whether the thread started; a failure says why itself.
 */
export const useAskClaude = (projectId: string): ((text: string) => Promise<boolean>) | null => {
  const agents = useAgents();
  const mode = newChatMode(useAppSettings()?.sandbox);
  const preferred = useNewChatAgent();
  const agent = agents.find((a) => a.id === "claude") ?? newChatAgentOf(agents, preferred);
  const ask = useCallback(
    async (text: string) => {
      if (agent === undefined) return false;
      const r = await startThread({ projectId, agent: agent.id, model: agent.models[0]?.id ?? DEFAULT_MODEL_ID, permissionMode: mode, text });
      if (r.status !== "created") return false;
      openThread(r.threadId, r.projectId);
      return true;
    },
    [agent, mode, projectId],
  );
  return agent === undefined ? null : ask;
};
